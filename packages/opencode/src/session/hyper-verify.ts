import { spawn, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { captureWorkspaceSnapshot, listChangedFilesSince, type WorkspaceSnapshot } from "./branch-backtrack"

/**
 * Hyper-Verify Parallel Worktree + PatchFusion Consensus ("Deep Solve").
 *
 * Spawns N isolated linked git worktrees from the current repo state (preserving
 * dirty WIP in each candidate sandbox without modifying the user's working tree),
 * runs parallel candidate solves (default: plain unmodified prompt, 3 branches,
 * no critic), optionally runs a deterministic repository verification command
 * (--verify-cmd or opt-in autoVerify) and/or an opt-in blind adversarial critic,
 * selects the winning patch via Stage-1 PatchFusion diff-atom consensus
 * (+1.7 points over one try on unused tries, 3x compute), applies it atomically
 * via `git apply --check` (or writes a recovery patch on conflict), and cleans up
 * temporary worktrees.
 *
 * Opt-in only (--hyper-verify), default off.
 */

export const MIN_BRANCHES = 1
export const MAX_BRANCHES = 6
export const DEFAULT_BRANCHES = 3

export interface BranchStrategy {
  readonly id: string
  readonly name: string
  readonly guidance: string
}

export const PLAIN_STRATEGY: BranchStrategy = {
  id: "plain",
  name: "Plain",
  guidance: "",
}

export const DEFAULT_STRATEGIES: readonly BranchStrategy[] = [
  {
    id: "targeted-minimal",
    name: "Targeted Minimal",
    guidance:
      "Locate the exact root cause and apply the smallest surgical fix. Do not refactor unrelated code or modify existing tests unless explicitly asked.",
  },
  {
    id: "invariant-first",
    name: "Invariant-First",
    guidance:
      "Audit every cross-module invariant, caller contract, and spec edge case before editing. Ensure caches, wrappers, and boundary paths enforce the invariant consistently.",
  },
  {
    id: "adversarial-repro",
    name: "Adversarial Repro",
    guidance:
      "Reproduce the failure and boundary edge cases first with an inline check, implement the fix, verify both standard and adversarial inputs pass, and leave no temporary files behind.",
  },
]

export type CriticVerdict = "PASS" | "WARN" | "FAIL" | "ERROR"

export interface CriticEvaluation {
  readonly verdict: CriticVerdict
  readonly findings: readonly string[]
  readonly adversarialCommand?: string
  readonly adversarialExitCode?: number
  readonly adversarialOutput?: string
}

export interface CandidateDiff {
  readonly patch: string
  readonly filesChanged: readonly string[]
  readonly testFilesChanged: readonly string[]
  readonly linesAdded: number
  readonly linesRemoved: number
}

export interface CandidateResult {
  readonly branchIndex: number
  readonly strategy: BranchStrategy
  readonly model?: string
  readonly worktreeDir: string
  readonly solverExitCode: number
  readonly solverError?: string
  readonly diff: CandidateDiff
  readonly verifyCommand?: string
  readonly verifyExitCode: number | null
  readonly verifyOutput: string
  readonly verifyPassed: boolean
  readonly critic?: CriticEvaluation
  readonly consensusScore?: number
  readonly durationMs: number
}

export interface CandidateWorktree {
  readonly rootDir: string
  readonly worktreeDir: string
  readonly label: string
  readonly baseline: WorkspaceSnapshot
}

export interface ApplyOutcome {
  readonly applied: boolean
  readonly dryRun: boolean
  readonly recoveryPatchPath?: string
  readonly error?: string
}

export interface HyperVerifyReport {
  readonly repoDir: string
  readonly task: string
  readonly candidates: readonly CandidateResult[]
  readonly winner: CandidateResult | null
  readonly applyOutcome: ApplyOutcome
  readonly totalDurationMs: number
}

export interface SolveBranchInput {
  readonly branchIndex: number
  readonly strategy: BranchStrategy
  readonly model?: string
  readonly worktreeDir: string
  readonly prompt: string
}

export interface SolveBranchOutput {
  readonly exitCode: number
  readonly error?: string
}

export interface BlindCriticInput {
  readonly task: string
  readonly diff: string
  readonly filesChanged: readonly string[]
  readonly verifyCommand?: string
  readonly verifyExitCode: number | null
  readonly verifyOutputTail: string
}

export interface HyperVerifyOptions {
  readonly repoDir: string
  readonly task: string
  readonly branches?: number
  readonly strategies?: readonly BranchStrategy[]
  readonly primaryModel?: string
  readonly escalateModel?: string
  readonly verifyCommand?: string
  readonly verifyTimeoutMs?: number
  readonly allowTestEdits?: boolean
  readonly dryRun?: boolean
  /** Run pure unmodified user task prompts across branches without injecting strategy rules (default true). */
  readonly plainPrompt?: boolean
  /** Auto-detect a deterministic repository test command when verifyCommand is omitted (default false). */
  readonly autoVerify?: boolean
  /** Rank surviving candidates by PatchFusion diff-atom consensus before size tiebreakers (default true). */
  readonly usePatchFusion?: boolean
  /** Explicitly opt in to running LLM-emitted ADVERSARIAL_CMD shell checks (default false for safety). */
  readonly executeAdversarialCommand?: boolean
  readonly solveBranch: (input: SolveBranchInput) => Promise<SolveBranchOutput>
  readonly runCritic?: (input: BlindCriticInput, worktreeDir: string) => Promise<CriticEvaluation>
}

function runGit(
  cwd: string,
  args: string[],
  opts?: { input?: string; env?: Record<string, string> },
): { ok: boolean; stdout: string; stderr: string; status: number } {
  const res = spawnSync("git", args, {
    cwd,
    input: opts?.input,
    env: opts?.env ? { ...process.env, ...opts.env } : process.env,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
  return {
    ok: res.status === 0 && !res.error,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? String(res.error) : ""),
    status: res.status ?? 1,
  }
}

function splitNull(raw: string): string[] {
  return raw ? raw.split("\0").filter((x) => x.length > 0) : []
}

export function isTestFilePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").toLowerCase()
  const base = path.posix.basename(norm)
  return (
    norm.startsWith("test/") ||
    norm.startsWith("tests/") ||
    norm.startsWith("__tests__/") ||
    norm.startsWith("spec/") ||
    norm.startsWith("specs/") ||
    norm.startsWith("e2e/") ||
    norm.includes("/test/") ||
    norm.includes("/tests/") ||
    norm.includes("/__tests__/") ||
    norm.includes("/spec/") ||
    norm.includes("/specs/") ||
    norm.includes("/e2e/") ||
    base.startsWith("test_") ||
    /\.(test|spec)\.[a-z0-9]+$/.test(base) ||
    /_(test|spec)\.[a-z0-9]+$/.test(base) ||
    /(test|tests)\.(java|kt|cs|scala)$/.test(base)
  )
}

export function clampBranchCount(n: number | undefined): number {
  if (typeof n !== "number" || !Number.isFinite(n)) return DEFAULT_BRANCHES
  return Math.max(MIN_BRANCHES, Math.min(MAX_BRANCHES, Math.floor(n)))
}

export function buildBranchPrompt(task: string, strategy: BranchStrategy): string {
  if (!strategy.guidance.trim()) return task.trim()
  return [
    task.trim(),
    "",
    `[Hyper-Verify Strategy: ${strategy.name}]`,
    strategy.guidance,
  ].join("\n")
}

/**
 * Detect a standard deterministic test command for common repository layouts when
 * `--verify-cmd` is not explicitly provided and auto-verification is opted in.
 */
export function detectRepoVerifyCommand(repoDir: string): string | undefined {
  const root = path.resolve(repoDir)
  const has = (rel: string) => fs.existsSync(path.join(root, rel))
  if (has("go.mod")) return "go test ./..."
  if (has("Cargo.toml")) return "cargo test"
  if (has("pyproject.toml") || has("pytest.ini") || has("setup.cfg") || has("tox.ini")) {
    return "pytest -q"
  }
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
        scripts?: Record<string, string>
      }
      const testScript = pkg?.scripts?.test?.trim()
      if (testScript && !testScript.includes("no test specified")) {
        return has("bun.lock") || has("bun.lockb") ? "bun test" : "npm test"
      }
    } catch {}
  }
  return undefined
}

/**
 * Extract normalized added/removed edit atoms `(filePath, sign + normalizedLine)` from
 * a unified git diff for PatchFusion Stage-1 cross-candidate consensus (arXiv:2607.01597).
 */
export function extractUnifiedDiffAtoms(patch: string): Set<string> {
  const atoms = new Set<string>()
  let currentFile = ""
  let deletedFallback = ""
  // Inside a hunk "--- x" is a removed line that starts with "-- " (a comment in SQL, Lua or Haskell), not a file header.
  let inHunk = false
  const lines = patch.split(/\r?\n/)
  for (const [i, raw] of lines.entries()) {
    if (raw.startsWith("diff --git ")) {
      currentFile = ""
      deletedFallback = ""
      inHunk = false
      continue
    }
    if (raw.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ") && lines[i + 2]?.startsWith("@@ ")) inHunk = false
    if (!inHunk && raw.startsWith("--- ")) {
      const p = raw.slice(4).trim()
      deletedFallback = p.startsWith("a/") ? p.slice(2) : p
      continue
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      const p = raw.slice(4).trim()
      if (p === "/dev/null") {
        currentFile = deletedFallback
      } else {
        currentFile = p.startsWith("b/") ? p.slice(2) : p
      }
      continue
    }
    if (raw.startsWith("@@")) {
      inHunk = true
      continue
    }
    if (raw.startsWith("\\ No newline")) continue
    if (raw.startsWith("+") || raw.startsWith("-")) {
      const norm = raw.slice(1).trim().replace(/\s+/g, " ")
      if (norm.length > 0) {
        atoms.add(`${currentFile}\0${raw[0]}${norm}`)
      }
    }
  }
  return atoms
}

function setJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  const [small, big] = a.size <= b.size ? [a, b] : [b, a]
  for (const item of small) {
    if (big.has(item)) inter++
  }
  const union = a.size + b.size - inter
  return union > 0 ? inter / union : 1
}

/**
 * Compute PatchFusion Stage-1 cross-candidate diff-atom consensus scores across the full
 * edited evidence pool (0.25 * file-set Jaccard + 0.75 * diff-atom Jaccard).
 * Using all edited candidates as the evidence pool preserves cross-trajectory voting even
 * when deterministic verification narrows the surviving pool to 2 candidates.
 */
export function computePatchFusionScores(candidates: readonly CandidateResult[]): Map<number, number> {
  const scores = new Map<number, number>()
  const edited = candidates.filter((c) => c.diff.patch.trim().length > 0)
  for (const c of candidates) {
    scores.set(c.branchIndex, 0)
  }
  if (edited.length === 0) return scores
  if (edited.length === 1) {
    scores.set(edited[0]!.branchIndex, 1)
    return scores
  }

  const fileSets = new Map<number, Set<string>>()
  const atomSets = new Map<number, Set<string>>()
  for (const c of edited) {
    fileSets.set(c.branchIndex, new Set(c.diff.filesChanged))
    atomSets.set(c.branchIndex, extractUnifiedDiffAtoms(c.diff.patch))
  }

  for (const ci of edited) {
    const fi = fileSets.get(ci.branchIndex)!
    const ai = atomSets.get(ci.branchIndex)!
    let sum = 0
    for (const cj of edited) {
      if (cj.branchIndex === ci.branchIndex) continue
      const fj = fileSets.get(cj.branchIndex)!
      const aj = atomSets.get(cj.branchIndex)!
      sum += 0.25 * setJaccard(fi, fj) + 0.75 * setJaccard(ai, aj)
    }
    const avg = sum / (edited.length - 1)
    scores.set(ci.branchIndex, Math.round(avg * 1_000_000) / 1_000_000)
  }
  return scores
}

/**
 * Strictly blind adversarial critic prompt.
 * Receives ONLY the task description, candidate unified diff, touched file list,
 * and deterministic check output. Never includes solver reasoning or transcript.
 */
export function buildBlindCriticPrompt(input: BlindCriticInput): string {
  const verifyLine = input.verifyCommand
    ? `Verify command: ${input.verifyCommand}\nVerify exit code: ${input.verifyExitCode ?? "not-run"}\nVerify output tail:\n${input.verifyOutputTail.slice(-2000) || "(empty)"}`
    : "Verify command: none configured"

  return [
    "You are an independent, blind adversarial code reviewer and test critic.",
    "You have NOT seen the solver's reasoning. Judge ONLY the task specification and the exact diff below.",
    "",
    "Check for:",
    "1. Cross-module invariant breaks (e.g. caches, wrappers, serializers, or callers bypassing a fix).",
    "2. Unhandled boundary/edge cases or parenthetical spec exceptions.",
    "3. Scope creep: unrelated file edits, second-bug tampering, or weakened/modified existing tests.",
    "4. Incomplete error handling or hidden regressions.",
    "",
    "Respond in this exact format:",
    "VERDICT: PASS | WARN | FAIL",
    "FINDINGS:",
    "- <concise finding or 'None'>",
    "ADVERSARIAL_CMD: <optional single read-only shell command to test an edge case, or NONE>",
    "",
    "=== TASK ===",
    input.task.trim(),
    "",
    "=== CHANGED FILES ===",
    input.filesChanged.length > 0 ? input.filesChanged.join("\n") : "(none)",
    "",
    "=== DETERMINISTIC VERIFICATION ===",
    verifyLine,
    "",
    "=== CANDIDATE DIFF ===",
    input.diff.slice(0, 48_000) || "(empty diff)",
  ].join("\n")
}

export function parseCriticVerdict(raw: string): CriticEvaluation {
  const verdictMatch = raw.match(/^\s*VERDICT\s*:\s*(PASS|WARN|FAIL)\b/im)
  const verdict: CriticVerdict = verdictMatch ? (verdictMatch[1].toUpperCase() as CriticVerdict) : "WARN"

  const findings: string[] = []
  let inFindings = false
  let adversarialCommand: string | undefined

  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*FINDINGS\s*:/i.test(line)) {
      inFindings = true
      continue
    }
    const cmdMatch = line.match(/^\s*ADVERSARIAL_CMD\s*:\s*(.+)$/i)
    if (cmdMatch) {
      inFindings = false
      const candidate = cmdMatch[1].trim().replace(/^`|`$/g, "")
      if (candidate && candidate.toUpperCase() !== "NONE") {
        adversarialCommand = candidate
      }
      continue
    }
    if (/^\s*VERDICT\s*:/i.test(line)) {
      inFindings = false
      continue
    }
    if (inFindings) {
      const bullet = line.match(/^\s*[-*]\s+(.+)$/)
      if (bullet) {
        const text = bullet[1].trim()
        if (text && text.toLowerCase() !== "none") findings.push(text)
      }
    }
  }

  return { verdict, findings, adversarialCommand }
}

/**
 * Create an isolated detached linked git worktree seeded with any dirty WIP
 * from `repoDir`, without touching `repoDir`'s files or index.
 */
export function createCandidateWorktree(repoDir: string, label: string): CandidateWorktree {
  const top = runGit(path.resolve(repoDir), ["rev-parse", "--show-toplevel"])
  if (!top.ok) {
    throw new Error(`Hyper-Verify requires a git repository: ${repoDir} (${top.stderr.trim()})`)
  }
  const rootDir = top.stdout.trim()
  const head = runGit(rootDir, ["rev-parse", "--verify", "HEAD"])
  if (!head.ok) {
    throw new Error(`Hyper-Verify requires at least one commit (HEAD) in ${rootDir}`)
  }

  const slug = label.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 32)
  const suffix = crypto.randomBytes(5).toString("hex")
  const worktreeDir = path.join(os.tmpdir(), `praex-hv-${slug}-${process.pid}-${suffix}`)

  const add = runGit(rootDir, ["worktree", "add", "--detach", worktreeDir, "HEAD"])
  if (!add.ok) {
    throw new Error(`Failed to create candidate worktree: ${add.stderr.trim()}`)
  }

  // Mirror uncommitted tracked changes from rootDir into the isolated worktree.
  const dirtyPatch = runGit(rootDir, ["diff", "--binary", "HEAD"])
  if (dirtyPatch.ok && dirtyPatch.stdout.trim().length > 0) {
    const apply = runGit(worktreeDir, ["apply", "--whitespace=nowarn"], { input: dirtyPatch.stdout })
    if (!apply.ok) {
      cleanupCandidateWorktree({ rootDir, worktreeDir })
      throw new Error(`Failed to mirror dirty tracked WIP into worktree: ${apply.stderr.trim()}`)
    }
  }

  // Mirror non-ignored untracked files so candidates see user WIP identically.
  const untracked = splitNull(runGit(rootDir, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout)
  for (const rel of untracked) {
    const src = path.join(rootDir, rel)
    const dst = path.join(worktreeDir, rel)
    try {
      const st = fs.lstatSync(src)
      if (!st.isFile()) continue
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(src, dst)
    } catch {}
  }

  const baseline = captureWorkspaceSnapshot({ repoDir: worktreeDir, label: `hv-baseline-${label}` })
  return { rootDir, worktreeDir, label, baseline }
}

export function cleanupCandidateWorktree(wt: { rootDir: string; worktreeDir: string }): void {
  const removed = runGit(wt.rootDir, ["worktree", "remove", "--force", wt.worktreeDir])
  if (!removed.ok) {
    try {
      fs.rmSync(wt.worktreeDir, { recursive: true, force: true })
    } catch {}
    runGit(wt.rootDir, ["worktree", "prune"])
  }
}

/**
 * Extract the exact unified patch introduced by the candidate relative to its
 * starting baseline snapshot (including newly created non-ignored files).
 */
export function extractCandidateDiff(wt: CandidateWorktree): CandidateDiff {
  const dir = wt.worktreeDir
  const idxFile = path.join(os.tmpdir(), `praex-hv-diff-${process.pid}-${crypto.randomBytes(5).toString("hex")}.index`)
  try {
    const env = { GIT_INDEX_FILE: idxFile }
    const changedFiles = listChangedFilesSince(wt.baseline)
    const newFiles = splitNull(runGit(dir, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout).filter(
      (rel) => !wt.baseline.untrackedBaseline.has(rel),
    )

    // Stage snapshot baseline into temp index, then add new files as intent-to-add so `git diff` includes them cleanly.
    const rt = runGit(dir, ["read-tree", wt.baseline.treeSha], { env })
    if (!rt.ok) {
      return { patch: "", filesChanged: changedFiles, testFilesChanged: changedFiles.filter(isTestFilePath), linesAdded: 0, linesRemoved: 0 }
    }
    if (newFiles.length > 0) {
      runGit(dir, ["add", "-N", "--", ...newFiles], { env })
    }

    const diffRes = runGit(dir, ["diff", "--binary", "--no-color"], { env })
    const patch = diffRes.ok ? diffRes.stdout : ""

    let linesAdded = 0
    let linesRemoved = 0
    let inHunk = false
    for (const line of patch.split("\n")) {
      if (line.startsWith("diff --git ")) inHunk = false
      else if (line.startsWith("@@")) inHunk = true
      else if (!inHunk) continue
      else if (line.startsWith("+")) linesAdded++
      else if (line.startsWith("-")) linesRemoved++
    }

    const filesChanged = Array.from(new Set([...changedFiles, ...newFiles])).sort()
    const testFilesChanged = filesChanged.filter(isTestFilePath)

    return {
      patch,
      filesChanged,
      testFilesChanged,
      linesAdded,
      linesRemoved,
    }
  } finally {
    try {
      fs.unlinkSync(idxFile)
    } catch {}
  }
}

export function runShellCheckAsync(
  cwd: string,
  command: string,
  timeoutMs = 120_000,
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh"
    const args = process.platform === "win32" ? ["/c", command] : ["-lc", command]
    const child = spawn(shell, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const MAX_CAPTURE = 256 * 1024
    let out = ""
    const append = (chunk: Buffer | string) => {
      out += String(chunk)
      if (out.length > MAX_CAPTURE) out = out.slice(-MAX_CAPTURE)
    }
    child.stdout?.on("data", append)
    child.stderr?.on("data", append)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill("SIGTERM")
      } catch {}
      setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {}
      }, 2_000).unref()
    }, timeoutMs)
    timer.unref()
    child.once("error", (err) => {
      clearTimeout(timer)
      append(`\n${String(err)}`)
      resolve({ exitCode: 1, output: out.trim().slice(-8000) })
    })
    child.once("close", (code) => {
      clearTimeout(timer)
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), output: out.trim().slice(-8000) })
    })
  })
}

export function runShellCheck(
  cwd: string,
  command: string,
  timeoutMs = 120_000,
): { exitCode: number; output: string } {
  const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh"
  const args = process.platform === "win32" ? ["/c", command] : ["-lc", command]
  const res = spawnSync(shell, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  })
  const combined = `${res.stdout ?? ""}${res.stderr ? (res.stdout ? "\n" : "") + res.stderr : ""}`.trim()
  const exitCode = res.error ? 1 : (res.status ?? 1)
  return { exitCode, output: combined.slice(-8000) }
}

function criticRank(critic: CriticEvaluation | undefined): number {
  if (!critic) return 1
  if (critic.verdict === "ERROR" || critic.verdict === "FAIL") return 0
  if (critic.adversarialExitCode !== undefined && critic.adversarialExitCode !== 0) return 0
  if (critic.verdict === "PASS") return 3
  if (critic.verdict === "WARN") return 2
  return 0
}

/**
 * Deterministic verifier-first candidate ranking with PatchFusion diff-atom consensus.
 * Primary key: deterministic verify command passed (and non-empty diff).
 * Secondary key: blind adversarial critic verdict + adversarial test pass.
 * Tertiary key: existing test files left untouched (unless allowTestEdits).
 * Quaternary key (default on): PatchFusion cross-candidate diff-atom consensus score
 *   across the full edited evidence pool (+1.7 points over one try on unused tries, 3x compute).
 * Tie-breaker: minimal changed files -> minimal lines touched -> faster duration.
 */
export function rankHyperVerifyCandidates(
  candidates: readonly CandidateResult[],
  opts?: { allowTestEdits?: boolean; usePatchFusion?: boolean },
): CandidateResult[] {
  const allowTests = opts?.allowTestEdits ?? false
  const usePatchFusion = opts?.usePatchFusion ?? true
  const hasVerifyCmd = candidates.some((c) => Boolean(c.verifyCommand))
  const scores = usePatchFusion ? computePatchFusionScores(candidates) : undefined
  return [...candidates].sort((a, b) => {
    const aHasDiff = a.diff.patch.trim().length > 0 ? 1 : 0
    const bHasDiff = b.diff.patch.trim().length > 0 ? 1 : 0
    if (aHasDiff !== bHasDiff) return bHasDiff - aHasDiff

    const aVerify = a.verifyPassed ? 1 : 0
    const bVerify = b.verifyPassed ? 1 : 0
    if (aVerify !== bVerify) return bVerify - aVerify

    const aCritic = criticRank(a.critic)
    const bCritic = criticRank(b.critic)
    if (aCritic !== bCritic) return bCritic - aCritic

    // When a deterministic verify command ran, guard against test-tampering before consensus.
    // In pure PatchFusion mode (no verify command), rank by consensus first so adding unit tests is not penalized.
    if (!allowTests && hasVerifyCmd) {
      const aCleanTests = a.diff.testFilesChanged.length === 0 ? 1 : 0
      const bCleanTests = b.diff.testFilesChanged.length === 0 ? 1 : 0
      if (aCleanTests !== bCleanTests) return bCleanTests - aCleanTests
    }

    if (scores) {
      const aCons = a.consensusScore ?? scores.get(a.branchIndex) ?? 0
      const bCons = b.consensusScore ?? scores.get(b.branchIndex) ?? 0
      if (Math.abs(aCons - bCons) > 1e-6) {
        return bCons - aCons
      }
    }

    if (!allowTests && !hasVerifyCmd) {
      const aCleanTests = a.diff.testFilesChanged.length === 0 ? 1 : 0
      const bCleanTests = b.diff.testFilesChanged.length === 0 ? 1 : 0
      if (aCleanTests !== bCleanTests) return bCleanTests - aCleanTests
    }

    if (a.diff.filesChanged.length !== b.diff.filesChanged.length) {
      return a.diff.filesChanged.length - b.diff.filesChanged.length
    }
    const aLines = a.diff.linesAdded + a.diff.linesRemoved
    const bLines = b.diff.linesAdded + b.diff.linesRemoved
    if (aLines !== bLines) return aLines - bLines

    return a.durationMs - b.durationMs
  })
}

export function selectHyperVerifyWinner(
  candidates: readonly CandidateResult[],
  opts?: { allowTestEdits?: boolean; requireVerifyPass?: boolean; usePatchFusion?: boolean },
): CandidateResult | null {
  const ranked = rankHyperVerifyCandidates(candidates, opts)
  const best = ranked[0]
  if (!best) return null
  if (best.diff.patch.trim().length === 0) return null
  if (best.solverExitCode !== 0) return null
  if (opts?.requireVerifyPass && !best.verifyPassed) return null
  if (best.critic && (best.critic.verdict === "FAIL" || best.critic.verdict === "ERROR")) return null
  if (best.critic?.adversarialExitCode !== undefined && best.critic.adversarialExitCode !== 0) return null
  return best
}

function saveRecoveryPatch(patch: string, branchIndex: number): string {
  const base = process.env.XDG_CACHE_HOME || path.join(os.tmpdir(), `praex-hyper-verify-${process.getuid?.() ?? "u"}`)
  const dir = path.join(base, "praex-hyper-verify-recovery")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const nonce = crypto.randomBytes(4).toString("hex")
  const file = path.join(dir, `winner-branch-${branchIndex + 1}-${Date.now()}-${nonce}.patch`)
  fs.writeFileSync(file, patch, { encoding: "utf8", mode: 0o600 })
  return file
}

/**
 * Atomically validate and apply the winning patch to `repoDir`.
 * Uses `git apply --check` first; on conflict or dry-run, saves the patch to a
 * recovery file and never leaves the working tree partially patched.
 */
export function applyWinningPatch(
  repoDir: string,
  winner: CandidateResult | null,
  opts?: { dryRun?: boolean },
): ApplyOutcome {
  const dryRun = opts?.dryRun ?? false
  if (!winner || !winner.diff.patch.trim()) {
    return { applied: false, dryRun, error: "No verified winning patch to apply." }
  }
  if (dryRun) {
    const recoveryPatchPath = saveRecoveryPatch(winner.diff.patch, winner.branchIndex)
    return { applied: false, dryRun: true, recoveryPatchPath }
  }

  const check = runGit(repoDir, ["apply", "--check", "--whitespace=nowarn"], { input: winner.diff.patch })
  if (!check.ok) {
    const recoveryPatchPath = saveRecoveryPatch(winner.diff.patch, winner.branchIndex)
    return {
      applied: false,
      dryRun: false,
      recoveryPatchPath,
      error: `Patch conflict during git apply --check (saved to ${recoveryPatchPath}): ${check.stderr.trim()}`,
    }
  }

  const applied = runGit(repoDir, ["apply", "--whitespace=nowarn"], { input: winner.diff.patch })
  if (!applied.ok) {
    const recoveryPatchPath = saveRecoveryPatch(winner.diff.patch, winner.branchIndex)
    return {
      applied: false,
      dryRun: false,
      recoveryPatchPath,
      error: `Patch apply failed (saved to ${recoveryPatchPath}): ${applied.stderr.trim()}`,
    }
  }

  return { applied: true, dryRun: false }
}

export async function runHyperVerify(options: HyperVerifyOptions): Promise<HyperVerifyReport> {
  const t0 = Date.now()
  const count = clampBranchCount(options.branches)
  const plainPrompt = options.plainPrompt ?? true
  const strategies = plainPrompt
    ? [PLAIN_STRATEGY]
    : options.strategies && options.strategies.length > 0
      ? options.strategies
      : DEFAULT_STRATEGIES
  const effectiveVerifyCommand =
    options.verifyCommand ?? (options.autoVerify ? detectRepoVerifyCommand(options.repoDir) : undefined)

  const branchSpecs = Array.from({ length: count }, (_, idx) => {
    const strategy = strategies[idx % strategies.length]!
    const useEscalation = Boolean(options.escalateModel && count >= 2 && idx === count - 1)
    const model = useEscalation ? options.escalateModel : options.primaryModel
    return { idx, strategy, model }
  })

  const rawResults = await Promise.all(
    branchSpecs.map(async ({ idx, strategy, model }): Promise<CandidateResult> => {
      const start = Date.now()
      const wt = createCandidateWorktree(options.repoDir, `b${idx + 1}-${strategy.id}`)
      try {
        const prompt = buildBranchPrompt(options.task, strategy)
        const solved = await options.solveBranch({
          branchIndex: idx,
          strategy,
          model,
          worktreeDir: wt.worktreeDir,
          prompt,
        })

        const diff = extractCandidateDiff(wt)

        let verifyExitCode: number | null = null
        let verifyOutput = ""
        let verifyPassed = solved.exitCode === 0 && diff.patch.trim().length > 0
        if (effectiveVerifyCommand) {
          const check = await runShellCheckAsync(wt.worktreeDir, effectiveVerifyCommand, options.verifyTimeoutMs)
          verifyExitCode = check.exitCode
          verifyOutput = check.output
          verifyPassed = solved.exitCode === 0 && check.exitCode === 0 && diff.patch.trim().length > 0
        }

        let critic: CriticEvaluation | undefined
        if (options.runCritic && diff.patch.trim().length > 0) {
          const rawCritic = await options.runCritic(
            {
              task: options.task,
              diff: diff.patch,
              filesChanged: diff.filesChanged,
              verifyCommand: effectiveVerifyCommand,
              verifyExitCode,
              verifyOutputTail: verifyOutput.slice(-2000),
            },
            wt.worktreeDir,
          )
          if (rawCritic.adversarialCommand && options.executeAdversarialCommand === true) {
            const adv = await runShellCheckAsync(
              wt.worktreeDir,
              rawCritic.adversarialCommand,
              options.verifyTimeoutMs ?? 60_000,
            )
            critic = {
              ...rawCritic,
              adversarialExitCode: adv.exitCode,
              adversarialOutput: adv.output,
            }
          } else {
            critic = rawCritic
          }
        }

        return {
          branchIndex: idx,
          strategy,
          model,
          worktreeDir: wt.worktreeDir,
          solverExitCode: solved.exitCode,
          solverError: solved.error,
          diff,
          verifyCommand: effectiveVerifyCommand,
          verifyExitCode,
          verifyOutput,
          verifyPassed,
          critic,
          durationMs: Date.now() - start,
        }
      } catch (err) {
        return {
          branchIndex: idx,
          strategy,
          model,
          worktreeDir: wt.worktreeDir,
          solverExitCode: 1,
          solverError: err instanceof Error ? err.message : String(err),
          diff: { patch: "", filesChanged: [], testFilesChanged: [], linesAdded: 0, linesRemoved: 0 },
          verifyCommand: effectiveVerifyCommand,
          verifyExitCode: null,
          verifyOutput: "",
          verifyPassed: false,
          durationMs: Date.now() - start,
        }
      } finally {
        cleanupCandidateWorktree(wt)
      }
    }),
  )

  const consensusScores = computePatchFusionScores(rawResults)
  const results = rawResults.map((c) => ({
    ...c,
    consensusScore: consensusScores.get(c.branchIndex) ?? 0,
  }))

  const winner = selectHyperVerifyWinner(results, {
    allowTestEdits: options.allowTestEdits,
    requireVerifyPass: Boolean(effectiveVerifyCommand),
    usePatchFusion: options.usePatchFusion,
  })

  const applyOutcome = applyWinningPatch(options.repoDir, winner, { dryRun: options.dryRun })

  return {
    repoDir: path.resolve(options.repoDir),
    task: options.task,
    candidates: results,
    winner,
    applyOutcome,
    totalDurationMs: Date.now() - t0,
  }
}

export function formatHyperVerifyReceipt(report: HyperVerifyReport): string {
  const lines: string[] = [
    "=== Praex Hyper-Verify Proof Receipt ===",
    `Branches: ${report.candidates.length} | Total time: ${(report.totalDurationMs / 1000).toFixed(1)}s`,
    "",
  ]
  for (const c of report.candidates) {
    const tag = report.winner && report.winner.branchIndex === c.branchIndex ? "WINNER" : "CANDIDATE"
    const vText = c.verifyCommand
      ? `verify=${c.verifyExitCode === 0 ? "PASS" : `FAIL(${c.verifyExitCode})`}`
      : `solver=${c.solverExitCode === 0 ? "OK" : `ERR(${c.solverExitCode})`}`
    const cText = c.critic
      ? ` | critic=${c.critic.verdict}${c.critic.adversarialExitCode !== undefined ? `(adv=${c.critic.adversarialExitCode})` : ""}`
      : ""
    const modelText = c.model ? ` | model=${c.model}` : ""
    const consText =
      report.candidates.length >= 2 && c.consensusScore !== undefined
        ? ` | consensus=${c.consensusScore.toFixed(2)}`
        : ""
    lines.push(
      `[${tag}] #${c.branchIndex + 1} ${c.strategy.name}${modelText} | ${vText}${cText}${consText} | files=${c.diff.filesChanged.length} (+${c.diff.linesAdded}/-${c.diff.linesRemoved}) | ${(c.durationMs / 1000).toFixed(1)}s`,
    )
    if (c.critic && c.critic.findings.length > 0) {
      lines.push(`   critic findings: ${c.critic.findings.slice(0, 3).join("; ")}`)
    }
    if (c.solverError) {
      lines.push(`   error: ${c.solverError}`)
    }
  }
  lines.push("")
  if (!report.winner) {
    lines.push("Outcome: No candidate passed verification. Working tree left untouched.")
  } else if (report.applyOutcome.dryRun) {
    lines.push(
      `Outcome: Dry-run winner #${report.winner.branchIndex + 1} (${report.winner.strategy.name}). Patch saved to ${report.applyOutcome.recoveryPatchPath}`,
    )
  } else if (report.applyOutcome.applied) {
    lines.push(
      `Outcome: Applied the chosen patch from branch #${report.winner.branchIndex + 1} (${report.winner.strategy.name}) cleanly.`,
    )
  } else {
    lines.push(`Outcome: Winner selected but not applied: ${report.applyOutcome.error}`)
  }
  return lines.join("\n")
}
