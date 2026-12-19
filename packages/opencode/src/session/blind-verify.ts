import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { MessageID } from "./schema"

// 12-19: 2 -> 4. On a 330-trial run 32 trials on tasks the model could solve ended at the cap while the
// verifier was still finding defects, and half of them failed. A round costs about five minutes at the median
// (four for the verifier, one for the fix).
export const MAX_VERIFY_ROUNDS = 4
// 12-19: the solver is asked to prove what the verifier could not check at most this many times a turn. On the
// same run over a third of all rounds asked for proof of things no file can show, and used up the rounds.
export const MAX_PROVE_ROUNDS = 1
export const VERIFY_AGENT_NAME = "verify"
// 12-17: 25 -> 40. The verifier now fills a requirement ledger with one executed check per requirement, and
// the near misses it waved through on ab20 (95 of 97, 59 of 60 hidden checks) needed probes it had no room for.
export const VERIFY_MAX_STEPS = 40

const EDIT_TOOLS = new Set(["edit", "write", "apply_patch"])
const SNAPSHOT_TIMEOUT_MS = 5_000
const MAX_REQUEST_CHARS = 16_000
const MAX_SNAPSHOT_CHARS = 4_000
const MAX_FINDINGS_CHARS = 8_000
const MAX_TOP_LEVEL_ENTRIES = 40
const MAX_TOUCHED_FILES = 40
const MAX_INVENTORY_ENTRIES = 50_000
const MAX_INVENTORY_DEPTH = 10
const MAX_VERIFY_MEDIA_ATTACHMENTS = 8
const MAX_VERIFY_MEDIA_BYTES = 24 * 1024 * 1024
const MAX_LEDGER_ROWS = 60
const MAX_PRE_TURN_CHANGES = 40
const MAX_LEDGER_CELL_CHARS = 300
const MAX_MODIFIED_WALK_ENTRIES = 20_000
const MAX_MODIFIED_WALK_DEPTH = 8
const MODIFIED_WALK_SKIP = new Set([".git", "node_modules"])

export type VerifyMediaAttachment = {
  type: "file"
  mime: string
  url: string
  filename?: string
}

export type WorkspaceInventory = {
  complete: boolean
  entries: Set<string>
  gitUntracked?: Set<string>
}

export type VerifyVerdict = "pass" | "fail" | "inconclusive"

export type VerifyLedgerStatus = "verified" | "defect" | "unverified"

export type VerifyLedgerRow = {
  id: string
  requirement: string
  evidence: string
  status: VerifyLedgerStatus
}

export type VerifyLedger = {
  rows: VerifyLedgerRow[]
  verified: number
  defects: number
  unverified: number
}

export type ParsedVerifyResult = {
  verdict: VerifyVerdict
  findings: string
  raw: string
  ledger: VerifyLedger
}

// What the loop does with a verifier reply. "prove" sends the requirements the verifier could not confirm back
// to the solver; "inconclusive" ends the turn as before (no verdict and nothing in the ledger to act on).
export type VerifyOutcome = "pass" | "fail" | "prove" | "inconclusive"

// What the loop does next: send the defects back ("fix"), ask the solver for proof ("prove"), or end the turn.
export type VerifyAction = "fix" | "prove" | "finish"

/**
 * 12-19: a defect always goes back to the solver while rounds remain. Proof is asked for MAX_PROVE_ROUNDS
 * times; after that, a reply whose only open rows are ones the verifier could not check ends the turn, so
 * what cannot be confirmed from the workspace never takes a round away from a defect.
 */
export function nextVerifyAction(input: { outcome: VerifyOutcome; proveRoundsUsed: number }): VerifyAction {
  if (input.outcome === "fail") return "fix"
  if (input.outcome === "prove" && input.proveRoundsUsed < MAX_PROVE_ROUNDS) return "prove"
  return "finish"
}

/**
 * 12-17: the verifier ran on the solver's own model, so it shared the solver's blind spots: on ab20 it said
 * FAIL on 6 of 39 finished trials while about 23 were wrong at first finish. `agent.verify.model` in the
 * config now names the model that judges the work. Without it, or when it names the solver's own model,
 * the solver's model is used as before. `override` tells the loop it has the solver's model to fall back to.
 */
export function resolveVerifyModel<P extends string, M extends string>(input: {
  agentModel?: { providerID: P; modelID: M }
  agentVariant?: string
  solverModel: { providerID: P; modelID: M; variant?: string }
}): { providerID: P; modelID: M; variant: string | undefined; override: boolean } {
  const own = input.agentModel
  if (own && (own.providerID !== input.solverModel.providerID || own.modelID !== input.solverModel.modelID)) {
    // A variant belongs to a model: the solver's does not carry over to another one.
    return { providerID: own.providerID, modelID: own.modelID, variant: input.agentVariant, override: true }
  }
  return {
    providerID: input.solverModel.providerID,
    modelID: input.solverModel.modelID,
    variant: input.agentVariant ?? input.solverModel.variant,
    override: false,
  }
}

export type WorkspaceSnapshot = {
  isGitRepo: boolean
  gitStatus: string
  gitDiffStat: string
  topLevelEntries: string[]
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
}

/**
 * Extract only the user's original request from the active turn, excluding all
 * synthetic nudges and all assistant reasoning, tool outputs, and summaries.
 */
export function extractOriginalRequest(messages: readonly SessionV1.WithParts[], realUserID: MessageID): string {
  const userMsg = messages.find((m) => m.info.id === realUserID && m.info.role === "user")
  if (!userMsg) return ""
  const chunks: string[] = []
  for (const part of userMsg.parts) {
    if (part.type === "text" && !part.synthetic) {
      const text = part.text.trim()
      if (text) chunks.push(text)
    } else if (part.type === "file" && part.filename) {
      chunks.push(`[Attached file: ${part.filename} (${part.mime})]`)
    }
  }
  return truncateText(chunks.join("\n\n").trim(), MAX_REQUEST_CHARS)
}

/**
 * Extract visual and PDF file attachments from the user's original message so
 * the fresh-context blind verifier can inspect diagrams, drawings, and specs
 * directly instead of guessing from filenames alone.
 */
export function extractOriginalAttachments(
  messages: readonly SessionV1.WithParts[],
  realUserID: MessageID,
): VerifyMediaAttachment[] {
  const userMsg = messages.find((m) => m.info.id === realUserID && m.info.role === "user")
  if (!userMsg) return []
  const attachments: VerifyMediaAttachment[] = []
  let totalBytes = 0
  for (const part of userMsg.parts) {
    if (part.type !== "file") continue
    if (!part.mime.startsWith("image/") && part.mime !== "application/pdf") continue
    if (!part.url) continue
    const size = part.url.length
    if (attachments.length >= MAX_VERIFY_MEDIA_ATTACHMENTS) break
    if (totalBytes + size > MAX_VERIFY_MEDIA_BYTES) continue
    totalBytes += size
    attachments.push({
      type: "file",
      mime: part.mime,
      url: part.url,
      ...(part.filename ? { filename: part.filename } : {}),
    })
  }
  return attachments
}

/**
 * Collect only the file paths touched by completed file-editing tool calls in
 * the active turn (never any solver reasoning or commentary).
 */
export function collectTouchedFiles(messages: readonly SessionV1.WithParts[], realUserID: MessageID): string[] {
  const files = new Set<string>()
  for (const msg of messages) {
    if (msg.info.role !== "assistant") continue
    if (msg.info.id <= realUserID) continue
    for (const part of msg.parts) {
      if (part.type !== "tool") continue
      if (!EDIT_TOOLS.has(part.tool)) continue
      if (part.state.status !== "completed") continue
      const input = part.state.input as Record<string, unknown> | undefined
      if (!input) continue
      const direct = input.filePath ?? input.file_path ?? input.path
      if (typeof direct === "string" && direct.trim().length > 0) {
        files.add(direct.trim())
      }
      if (part.tool === "apply_patch" && typeof input.patchText === "string") {
        for (const match of input.patchText.matchAll(/^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+)$/gm)) {
          const filePath = match[1]?.trim()
          if (filePath) files.add(filePath)
        }
      }
    }
  }
  return Array.from(files).sort().slice(0, MAX_TOUCHED_FILES)
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout: SNAPSHOT_TIMEOUT_MS,
    maxBuffer: 256 * 1024,
  })
  if (res.error || res.status !== 0) {
    return { ok: false, stdout: "" }
  }
  return { ok: true, stdout: (res.stdout ?? "").trim() }
}

function listGitUntrackedAndIgnored(cwd: string): Set<string> | undefined {
  const probe = runGit(cwd, ["rev-parse", "--is-inside-work-tree"])
  if (!probe.ok || probe.stdout !== "true") return undefined
  const res = spawnSync("git", ["status", "--porcelain", "--ignored", "-z", "--untracked-files=all"], {
    cwd,
    encoding: "utf-8",
    timeout: SNAPSHOT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (res.error || res.status !== 0) return undefined
  const out = new Set<string>()
  for (const record of (res.stdout ?? "").split("\0")) {
    if (record.length < 4) continue
    const code = record.slice(0, 2)
    if (code !== "??" && code !== "!!") continue
    const rel = record.slice(3).replace(/\/+$/, "")
    if (rel && rel !== ".git" && !rel.startsWith(".git/")) out.add(rel)
  }
  return out
}

/**
 * 12-17: the paths that were already modified, staged or untracked when the turn began: the user's own work.
 * The verifier is blind to what the workspace looked like before the turn, so in the release eval it called
 * the user's uncommitted notes a "workspace not clean" defect and the solver reverted them. The loop takes
 * this list before the first step and hands it to the verifier. Undefined outside a git checkout.
 */
export function capturePreTurnChanges(workdir: string): string[] | undefined {
  const probe = runGit(workdir, ["rev-parse", "--is-inside-work-tree"])
  if (!probe.ok || probe.stdout !== "true") return undefined
  const res = spawnSync("git", ["status", "--porcelain", "-z", "--untracked-files=normal"], {
    cwd: workdir,
    encoding: "utf-8",
    timeout: SNAPSHOT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (res.error || res.status !== 0) return undefined
  const paths = new Set<string>()
  const records = (res.stdout ?? "").split("\0")
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    if (record.length < 4) continue
    const rel = record.slice(3).replace(/\/+$/, "")
    if (rel) paths.add(rel)
    // A rename or copy is followed by one more record holding the path it came from.
    if (record[0] === "R" || record[0] === "C") i++
  }
  return Array.from(paths).sort()
}

function walkWorkspace(workdir: string): { complete: boolean; entries: Set<string> } {
  const entries = new Set<string>()
  let complete = true

  const walk = (absDir: string, relPrefix: string, depth: number) => {
    if (!complete || depth > MAX_INVENTORY_DEPTH) {
      if (depth > MAX_INVENTORY_DEPTH) complete = false
      return
    }
    let dirEntries: fs.Dirent[]
    try {
      dirEntries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of dirEntries) {
      if (entry.name === ".git") continue
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entries.size >= MAX_INVENTORY_ENTRIES) {
        complete = false
        return
      }
      entries.add(rel)
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(path.join(absDir, entry.name), rel, depth + 1)
        if (!complete) return
      }
    }
  }

  walk(workdir, "", 0)
  return { complete, entries }
}

/**
 * Snapshot all existing workspace paths before the blind verifier runs so any
 * test caches, build artifacts, or probe files it creates via shell commands
 * can be removed deterministically afterward.
 */
export function captureWorkspaceInventory(workdir: string): WorkspaceInventory {
  const walked = walkWorkspace(workdir)
  if (walked.complete) {
    return { complete: true, entries: walked.entries }
  }
  const gitUntracked = listGitUntrackedAndIgnored(workdir)
  return { complete: false, entries: walked.entries, gitUntracked }
}

function isSafeWorkspaceTarget(workdir: string, rel: string): string | undefined {
  if (!rel || rel === "." || rel === ".git" || rel.startsWith(".git/")) return undefined
  const root = path.resolve(workdir)
  const target = path.resolve(root, rel)
  const check = path.relative(root, target)
  if (!check || check.startsWith("..") || path.isAbsolute(check)) return undefined
  return target
}

/**
 * Remove any files, symlinks, or directories created inside `workdir` after
 * `before` was captured. Fails safe (deletes nothing) if the workspace exceeded
 * the walk cap and git fallback was unavailable.
 */
export function cleanupNewWorkspaceEntries(
  workdir: string,
  before: WorkspaceInventory,
): { removed: string[] } {
  const candidates: string[] = []
  if (before.complete) {
    const after = walkWorkspace(workdir)
    for (const rel of after.entries) {
      if (!before.entries.has(rel)) {
        candidates.push(rel)
      }
    }
  } else if (before.gitUntracked) {
    const afterUntracked = listGitUntrackedAndIgnored(workdir)
    if (afterUntracked) {
      for (const rel of afterUntracked) {
        if (!before.gitUntracked.has(rel)) {
          candidates.push(rel)
        }
      }
    }
  } else {
    return { removed: [] }
  }

  // Delete deepest paths first so files inside new directories go before parent dirs.
  candidates.sort((a, b) => {
    const da = a.split("/").length
    const db = b.split("/").length
    if (da !== db) return db - da
    return b.localeCompare(a)
  })

  const removed: string[] = []
  for (const rel of candidates) {
    const target = isSafeWorkspaceTarget(workdir, rel)
    if (!target) continue
    try {
      const stat = fs.lstatSync(target)
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        fs.rmSync(target, { recursive: true, force: true })
      } else {
        fs.rmSync(target, { force: true })
      }
      removed.push(rel)
    } catch {
      // Already removed (for example by a parent removal) or inaccessible.
    }
  }
  return { removed }
}

/**
 * Collect a fast, deterministic workspace snapshot that works in both git repos
 * and non-git directories (such as container `/app` workspaces).
 */
export function collectWorkspaceSnapshot(workdir: string): WorkspaceSnapshot {
  const topLevelEntries: string[] = []
  try {
    const entries = fs
      .readdirSync(workdir, { withFileTypes: true })
      .filter((entry) => entry.name !== ".git" && entry.name !== "node_modules")
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, MAX_TOP_LEVEL_ENTRIES)
    for (const entry of entries) {
      topLevelEntries.push(entry.isDirectory() ? `${entry.name}/` : entry.name)
    }
  } catch {
    // Ignore unreadable directory; verifier can inspect with its own tools.
  }

  const probe = runGit(workdir, ["rev-parse", "--is-inside-work-tree"])
  if (!probe.ok || probe.stdout !== "true") {
    return {
      isGitRepo: false,
      gitStatus: "",
      gitDiffStat: "",
      topLevelEntries,
    }
  }

  const status = runGit(workdir, ["status", "--short", "--untracked-files=normal"])
  const diffStat = runGit(workdir, ["diff", "--stat", "HEAD"])
  return {
    isGitRepo: true,
    gitStatus: truncateText(status.stdout, MAX_SNAPSHOT_CHARS / 2),
    gitDiffStat: truncateText(diffStat.stdout, MAX_SNAPSHOT_CHARS / 2),
    topLevelEntries,
  }
}

export function buildBlindVerifyPrompt(input: {
  originalRequest: string
  workdir: string
  touchedFiles: readonly string[]
  snapshot: WorkspaceSnapshot
  round: number
  maxRounds: number
  tmpDir?: string
  preTurnChanges?: readonly string[]
}): string {
  const tmpDir = input.tmpDir ?? os.tmpdir()
  const lines: string[] = [
    `Independent verification pass (round ${input.round} of ${input.maxRounds}).`,
    `Workspace directory: ${input.workdir}`,
    `Temporary directory for any read-only probe scripts (clean up before replying): ${tmpDir}`,
    "",
    "## Original Request (verbatim)",
    input.originalRequest || "(Original user text unavailable; inspect the workspace directly.)",
    "",
    "## Workspace State Snapshot",
  ]

  if (input.touchedFiles.length > 0) {
    lines.push("Files edited during this turn:")
    for (const file of input.touchedFiles) {
      lines.push(`- ${file}`)
    }
  }

  if (input.snapshot.isGitRepo) {
    lines.push("Git status:")
    lines.push(input.snapshot.gitStatus || "(clean)")
    if (input.snapshot.gitDiffStat) {
      lines.push("Git diff stat:")
      lines.push(input.snapshot.gitDiffStat)
    }
  } else if (input.snapshot.topLevelEntries.length > 0) {
    lines.push("Top-level workspace entries:")
    lines.push(input.snapshot.topLevelEntries.join(", "))
  }

  const preTurn = input.preTurnChanges ?? []
  if (preTurn.length > 0) {
    lines.push("Already changed before this turn began (the user's own uncommitted work, not part of the deliverable):")
    for (const file of preTurn.slice(0, MAX_PRE_TURN_CHANGES)) {
      lines.push(`- ${file}`)
    }
    if (preTurn.length > MAX_PRE_TURN_CHANGES) {
      lines.push(`- ... and ${preTurn.length - MAX_PRE_TURN_CHANGES} more`)
    }
  }

  lines.push(
    "",
    "## Audit Instructions",
    "1. Verify every explicit requirement, quantitative threshold, budget, tolerance, schema, and edge case of the original request against the actual files on disk. The request defines the requirements: do not add one it does not state. A requirement about how the work itself is carried out, not about what is delivered (the time allowed for doing the task, which sources or help may be used while doing it), cannot be checked from the files: leave it out of the ledger.",
    "2. Run concrete tests and independent adversarial or boundary checks via bash without modifying workspace files.",
    "3. Clean up any temporary files you created under the temp directory before giving your final reply.",
    "4. Uncommitted changes, untracked files, caches and build outputs are a defect only when the original request asks for a clean tree. Files listed above as changed before this turn are the user's own work: never report them as a defect.",
    "5. Report one ledger line per requirement, in exactly this shape:",
    "REQUIREMENTS:",
    "R1 | <requirement> | <command you ran or file:line you read, and what you observed> | VERIFIED",
    "R2 | <requirement> | <what you observed> | DEFECT",
    "R3 | <requirement> | <why you could not check it> | UNVERIFIED",
    "6. End your reply with `VERDICT: PASS` (no DEFECT line) or `VERDICT: FAIL` on its own line.",
  )

  return lines.join("\n")
}

function stripFencedCode(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, "")
}

/**
 * Parse the verifier's final text for an explicit `VERDICT: PASS` or
 * `VERDICT: FAIL` line outside fenced code blocks, taking the last occurrence.
 */
export function parseVerifyVerdict(raw: string): ParsedVerifyResult {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { verdict: "inconclusive", findings: "", raw, ledger: parseVerifyLedger("") }
  }

  const ledger = parseVerifyLedger(trimmed)
  const cleaned = stripFencedCode(trimmed)
  const regex = /^[ \t]*(?:[*_#>`-][ \t]*)*VERDICT(?:[*_`])*[ \t]*:[ \t]*(?:[*_`])*(PASS|FAIL)\b/i
  let verdict: VerifyVerdict | undefined
  for (const line of cleaned.split(/\r?\n/)) {
    if (/\bPASS\b/i.test(line) && /\bFAIL\b/i.test(line)) continue
    const match = regex.exec(line)
    if (!match) continue
    verdict = match[1]!.toUpperCase() === "PASS" ? "pass" : "fail"
  }

  if (!verdict) {
    return { verdict: "inconclusive", findings: truncateText(trimmed, MAX_FINDINGS_CHARS), raw, ledger }
  }

  return {
    verdict,
    findings: truncateText(trimmed, MAX_FINDINGS_CHARS),
    raw,
    ledger,
  }
}

// "R3 | requirement | evidence | STATUS", with or without a list marker, table pipes, bold or backticks.
const LEDGER_ROW =
  /^\s*(?:[-*]\s+)?\|?\s*[*_`]*(R\d+)[*_`]*\s*\|(.+)\|\s*[*_`]*(VERIFIED|DEFECT|UNVERIFIED)[*_`]*\s*\|?\s*$/i

/**
 * Read the verifier's requirement ledger: one row per requirement of the original request, each with the
 * evidence the verifier produced and a status. Rows are read inside code fences too (the shape is strict, and
 * models often fence a table). A requirement written twice keeps its last row.
 */
export function parseVerifyLedger(raw: string): VerifyLedger {
  const byID = new Map<string, VerifyLedgerRow>()
  for (const line of raw.split(/\r?\n/)) {
    const match = LEDGER_ROW.exec(line)
    if (!match) continue
    const id = match[1]!.toUpperCase()
    if (!byID.has(id) && byID.size >= MAX_LEDGER_ROWS) continue
    const cells = match[2]!.split("|").map((cell) => cell.trim())
    byID.set(id, {
      id,
      requirement: truncateCell(cells[0] ?? ""),
      evidence: truncateCell(cells.slice(1).join(" | ")),
      status: match[3]!.toLowerCase() as VerifyLedgerStatus,
    })
  }
  const rows = Array.from(byID.values())
  return {
    rows,
    verified: rows.filter((row) => row.status === "verified").length,
    defects: rows.filter((row) => row.status === "defect").length,
    unverified: rows.filter((row) => row.status === "unverified").length,
  }
}

function truncateCell(text: string): string {
  return text.length <= MAX_LEDGER_CELL_CHARS ? text : `${text.slice(0, MAX_LEDGER_CELL_CHARS)}...`
}

/**
 * 12-17: a verdict alone let the verifier round up. The ledger decides with it:
 * - a row marked DEFECT is a failure even under `VERDICT: PASS` (the reply contradicts itself, the defect wins);
 * - a PASS with a row it could not check is not a verified pass: the solver is asked to prove those rows;
 * - a reply cut off before its verdict line still counts for what its ledger already shows.
 * A PASS with no ledger at all stands as before, so a verifier model that ignores the format changes nothing.
 */
export function decideVerifyOutcome(parsed: ParsedVerifyResult): VerifyOutcome {
  if (parsed.verdict === "fail" || parsed.ledger.defects > 0) return "fail"
  if (parsed.ledger.unverified > 0) return "prove"
  return parsed.verdict === "pass" ? "pass" : "inconclusive"
}

/** The findings sent to the solver on a failure: the verifier's report, or its DEFECT rows when it said PASS. */
export function verifyFailureFindings(parsed: ParsedVerifyResult): string {
  if (parsed.verdict === "fail") return parsed.findings
  const defects = parsed.ledger.rows.filter((row) => row.status === "defect")
  return [
    "The verifier's requirement ledger lists these defects:",
    ...defects.map((row) => `- ${row.id}: ${row.requirement}${row.evidence ? ` (${row.evidence})` : ""}`),
  ].join("\n")
}

// 12-17: the verifier can be wrong about whose changes it is looking at. Whatever it reports, the solver must
// not "fix" a finding by throwing away work that was there before the turn.
const USER_WORK_GUARD =
  "Changes that were in the workspace before this turn (uncommitted edits, untracked files) are the user's work: never revert, discard or overwrite them, even if a finding above mentions them."

export function formatProveFeedback(input: {
  rows: readonly VerifyLedgerRow[]
  round: number
  maxRounds: number
}): string {
  const open = input.rows.filter((row) => row.status === "unverified")
  return [
    `An independent verification pass (round ${input.round}/${input.maxRounds}) inspected your deliverables on disk and could not confirm the requirements below. It found no defect in them, but nothing proves they hold.`,
    "",
    "## Unconfirmed Requirements",
    ...open.map((row) => `- ${row.id}: ${row.requirement}${row.evidence ? ` (verifier: ${row.evidence})` : ""}`),
    "",
    "## Next Action",
    "For each one, run a concrete check now that would fail if the requirement were not met. Fix what fails and re-run the check.",
    "Leave code that already passes its check unchanged, and leave no temporary files behind.",
    USER_WORK_GUARD,
    // A run that posts, sends or deploys must not do it a second time to prove that it did.
    "Do not repeat an action that has effects outside the workspace (sending, posting, deploying, paying) to check it. If a requirement can only be confirmed that way, say so in your final reply instead.",
    // The reply after this message is the turn's last one: what a caller, a schedule log and a harness read.
    "When you are done, give your final reply again in full, including anything you reported before.",
  ].join("\n")
}

/**
 * 12-17: has anything under `workdir` been written since `sinceMs`? The stall push (nudge.ts) asks this before
 * it tells an agent that it has changed no file, because a file written through the shell leaves no edit tool
 * call behind. `.git` and `node_modules` are not the agent's deliverable. Returns undefined when the tree is
 * too large or too deep to answer within the cap.
 */
export function workspaceModifiedSince(
  workdir: string,
  sinceMs: number,
  opts?: { maxEntries?: number },
): boolean | undefined {
  const maxEntries = opts?.maxEntries ?? MAX_MODIFIED_WALK_ENTRIES
  let seen = 0
  let capped = false

  const walk = (absDir: string, depth: number): boolean => {
    let dirEntries: fs.Dirent[]
    try {
      dirEntries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      return false
    }
    for (const entry of dirEntries) {
      if (MODIFIED_WALK_SKIP.has(entry.name)) continue
      if (seen >= maxEntries) {
        capped = true
        return false
      }
      seen++
      const abs = path.join(absDir, entry.name)
      try {
        if (fs.lstatSync(abs).mtimeMs > sinceMs) return true
      } catch {
        continue
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (depth >= MAX_MODIFIED_WALK_DEPTH) {
          capped = true
          continue
        }
        if (walk(abs, depth + 1)) return true
        if (capped && seen >= maxEntries) return false
      }
    }
    return false
  }

  if (walk(workdir, 0)) return true
  return capped ? undefined : false
}

export function formatVerifyFeedback(input: { findings: string; round: number; maxRounds: number }): string {
  const remaining = Math.max(0, input.maxRounds - input.round)
  const note =
    remaining > 0
      ? "Fix every verified defect with your tools and re-run checks; another independent verification pass will run after you finish."
      : "This is the final verification feedback for this turn. Fix every verified defect with your tools, re-run checks until everything passes, and leave no temporary files behind."

  return [
    `An independent verification pass (round ${input.round}/${input.maxRounds}) inspected your deliverables on disk and reported VERDICT: FAIL.`,
    "",
    "## Verifier Findings",
    input.findings,
    "",
    "## Next Action",
    note,
    USER_WORK_GUARD,
    "Do not stop to report failure if the root cause can be fixed. Verify every requirement directly before giving your final summary.",
  ].join("\n")
}
