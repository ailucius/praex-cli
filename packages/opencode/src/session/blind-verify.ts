import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { MessageID } from "./schema"

export const MAX_VERIFY_ROUNDS = 2
export const VERIFY_AGENT_NAME = "verify"
export const VERIFY_MAX_STEPS = 25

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

export type ParsedVerifyResult = {
  verdict: VerifyVerdict
  findings: string
  raw: string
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

  lines.push(
    "",
    "## Audit Instructions",
    "1. Verify every explicit requirement, quantitative threshold, budget, tolerance, schema, edge case, and clean-workspace constraint against the actual files on disk.",
    "2. Run concrete tests and independent adversarial or boundary checks via bash without modifying workspace files.",
    "3. Clean up any temporary files you created under the temp directory before giving your final reply.",
    "4. End your reply with `VERDICT: PASS` or `VERDICT: FAIL` on its own line.",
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
    return { verdict: "inconclusive", findings: "", raw }
  }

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
    return { verdict: "inconclusive", findings: truncateText(trimmed, MAX_FINDINGS_CHARS), raw }
  }

  return {
    verdict,
    findings: truncateText(trimmed, MAX_FINDINGS_CHARS),
    raw,
  }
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
    "Do not stop to report failure if the root cause can be fixed. Verify every requirement directly before giving your final summary.",
  ].join("\n")
}
