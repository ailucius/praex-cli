import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  appendRun,
  IN_PROGRESS_GIT_FILES,
  readRuns,
  SchedulePaths,
  type RunRecord,
  type RunSource,
} from "../schedule/store"
import { realSpawnRun, TIME_LIMIT_MS, type SpawnResult, type SpawnRun } from "../schedule/runner"
import { evaluatePulseBudget } from "./budget"
import {
  defaultPulseConfig,
  loadPulseConfig,
  PulseError,
  PulsePaths,
  recordApproval,
  savePulseConfig,
  TRIGGER_ID_RE,
  type PulseBudgetPolicy,
  type PulseConfig,
  type PulseMiniScope,
  type PulseTrigger,
} from "./store"

export const PATTERN_MAX_LENGTH = 200
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024
const MAX_LINE_SCAN_CHARS = 4096
const FALLBACK_AUTHOR = ["-c", "user.name=Praex", "-c", "user.email=noreply@praex.ai"]

export type TriggerExec = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string },
) => { code: number; stdout: string; stderr: string }

export const realTriggerExec: TriggerExec = (cmd, args, opts) => {
  try {
    const r = Bun.spawnSync([cmd, ...args], {
      cwd: opts?.cwd,
      env: process.env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    })
    return {
      code: r.exitCode ?? 1,
      stdout: r.stdout.toString(),
      stderr: r.stderr.toString(),
    }
  } catch (err) {
    return {
      code: 127,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    }
  }
}

export type ContainedFileResult =
  | { ok: true; path: string }
  | { ok: false; error: string }

/**
 * Resolves `filePath` relative to `dir` and verifies strict containment inside `realpathSync(dir)`.
 * Blocks `..` traversal, absolute escapes, null bytes, and symlink escapes.
 */
export function resolveContainedFile(dir: string, filePath: string): ContainedFileResult {
  if (!dir || !filePath) {
    return { ok: false, error: "Both directory and filePath are required." }
  }
  if (filePath.includes("\0") || dir.includes("\0")) {
    return { ok: false, error: "Null byte in path is not allowed." }
  }
  let rootReal: string
  try {
    rootReal = fs.realpathSync(dir)
  } catch {
    return { ok: false, error: `Workspace directory not found: ${dir}` }
  }

  const candidate = path.resolve(rootReal, filePath)
  const lexicalRel = path.relative(rootReal, candidate)
  if (!lexicalRel || lexicalRel === "." || lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
    return { ok: false, error: `Path "${filePath}" escapes workspace directory "${dir}".` }
  }

  // Check realpath of target if it exists, or nearest existing ancestor to catch symlinked parent dirs.
  let probe = candidate
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  try {
    const probeReal = fs.realpathSync(probe)
    const realRel = path.relative(rootReal, probeReal)
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      return { ok: false, error: `Symlink path "${filePath}" escapes workspace directory "${dir}".` }
    }
    if (fs.existsSync(candidate)) {
      const targetReal = fs.realpathSync(candidate)
      const targetRel = path.relative(rootReal, targetReal)
      if (!targetRel || targetRel === "." || targetRel.startsWith("..") || path.isAbsolute(targetRel)) {
        return { ok: false, error: `Symlink target for "${filePath}" escapes workspace directory "${dir}".` }
      }
      return { ok: true, path: targetReal }
    }
  } catch {
    return { ok: false, error: `Could not resolve real path for "${filePath}".` }
  }

  return { ok: true, path: candidate }
}

/**
 * Checks whether a regex source string is bounded and free of common catastrophic backtracking constructs.
 */
export function isSafeRegex(source: string): boolean {
  if (!source || source.length > PATTERN_MAX_LENGTH) return false
  // Disallow backreferences and lookarounds.
  if (/\\[1-9]/.test(source)) return false
  if (/\(\?[=!<]/.test(source)) return false

  // Reject huge explicit repetition bounds like {1,100} or {60}.
  for (const m of source.matchAll(/\{(\d+)(?:,(\d*))?\}/g)) {
    const min = Number(m[1])
    const maxStr = m[2]
    if (min > 50) return false
    if (maxStr !== undefined && maxStr !== "" && Number(maxStr) > 50) return false
  }

  // Track group stack to detect nested quantifiers or quantified alternations (e.g. (a+)+, (a|aa)+).
  type GroupInfo = { hasQuantifier: boolean; hasAlternation: boolean }
  const stack: GroupInfo[] = []
  let inCharClass = false
  let prevWasQuantifier = false

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch === "\\") {
      i++
      prevWasQuantifier = false
      continue
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false
      continue
    }
    if (ch === "[") {
      inCharClass = true
      prevWasQuantifier = false
      continue
    }
    if (ch === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false })
      prevWasQuantifier = false
      continue
    }
    if (ch === ")") {
      const group = stack.pop()
      if (!group) return false
      const next = source[i + 1]
      const groupQuantified = next === "+" || next === "*" || next === "{"
      if (groupQuantified && (group.hasQuantifier || group.hasAlternation)) {
        return false
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1]
        if (group.hasQuantifier || groupQuantified) parent.hasQuantifier = true
        if (group.hasAlternation) parent.hasAlternation = true
      }
      prevWasQuantifier = false
      continue
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1].hasAlternation = true
      prevWasQuantifier = false
      continue
    }
    if (ch === "+" || ch === "*" || ch === "{") {
      if (prevWasQuantifier) return false
      if (stack.length > 0) stack[stack.length - 1].hasQuantifier = true
      prevWasQuantifier = true
      continue
    }
    if (ch === "?") {
      // Allow lazy modifier (*?, +?, ??), but do not treat it as an unsafe double quantifier.
      prevWasQuantifier = false
      continue
    }
    prevWasQuantifier = false
  }

  return !inCharClass && stack.length === 0
}

export type PatternMatcherResult =
  | { ok: true; test: (line: string) => boolean; kind: "literal" | "regex" }
  | { ok: false; error: string }

/**
 * Builds a ReDoS-safe line matcher.
 * - Patterns wrapped in /.../ or /.../i (or m) are validated with isSafeRegex and compiled.
 * - All other patterns are matched as O(n) literal substrings.
 */
export function createPatternMatcher(pattern: string): PatternMatcherResult {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { ok: false, error: "Pattern must be a non-empty string." }
  }
  if (pattern.length > PATTERN_MAX_LENGTH) {
    return { ok: false, error: `Pattern exceeds maximum length of ${PATTERN_MAX_LENGTH} characters.` }
  }

  const regexLiteral = pattern.match(/^\/(.+)\/([im]*)$/)
  if (regexLiteral) {
    const source = regexLiteral[1]
    const flags = regexLiteral[2]
    if (!isSafeRegex(source)) {
      return { ok: false, error: "Unsafe or overly complex regex pattern rejected to prevent ReDoS." }
    }
    try {
      const re = new RegExp(source, flags)
      return {
        ok: true,
        kind: "regex",
        test: (line: string) => re.test(line.slice(0, MAX_LINE_SCAN_CHARS)),
      }
    } catch {
      return { ok: false, error: "Invalid regular expression syntax." }
    }
  }

  return {
    ok: true,
    kind: "literal",
    test: (line: string) => line.includes(pattern),
  }
}

export type TriggerEvalDeps = {
  exec?: TriggerExec
  now?: () => number
}

export type TriggerEvalResult = {
  triggered: boolean
  fingerprint?: string
  context?: string
  reason?: string
  error?: string
}

function applyDedupeAndCooldown(
  trigger: PulseTrigger,
  fingerprint: string,
  context: string,
  now: number,
): TriggerEvalResult {
  if (trigger.lastFingerprint && trigger.lastFingerprint === fingerprint) {
    return {
      triggered: false,
      fingerprint,
      reason: "Already fired for this fingerprint.",
    }
  }
  const cooldownMs = Math.max(0, trigger.cooldownSec ?? 300) * 1000
  if (trigger.lastFiredAt !== undefined && now - trigger.lastFiredAt < cooldownMs) {
    const waitSec = Math.ceil((cooldownMs - (now - trigger.lastFiredAt)) / 1000)
    return {
      triggered: false,
      fingerprint,
      reason: `Cooldown active (${waitSec}s remaining).`,
    }
  }
  return {
    triggered: true,
    fingerprint,
    context,
  }
}

export function evaluateTrigger(trigger: PulseTrigger, deps: TriggerEvalDeps = {}): TriggerEvalResult {
  if (!trigger.enabled) {
    return { triggered: false, reason: "Trigger is disabled." }
  }
  const exec = deps.exec ?? realTriggerExec
  const now = (deps.now ?? Date.now)()

  if (trigger.type === "git-branch") {
    if (!fs.existsSync(trigger.dir)) {
      return { triggered: false, error: `Directory not found: ${trigger.dir}` }
    }
    const ref = trigger.branch?.trim() || "HEAD"
    const res = exec("git", ["-C", trigger.dir, "rev-parse", "--verify", "--quiet", ref])
    if (res.code !== 0 || !res.stdout.trim()) {
      return {
        triggered: false,
        error: res.stderr.trim() || `Could not resolve git ref "${ref}" in ${trigger.dir}.`,
      }
    }
    const sha = res.stdout.trim()
    const fingerprint = `git:${ref}:${sha}`
    const context = `Git ref "${ref}" in ${trigger.dir} is at commit ${sha}.`
    return applyDedupeAndCooldown(trigger, fingerprint, context, now)
  }

  if (trigger.type === "file-pattern") {
    if (!trigger.filePath || !trigger.pattern) {
      return { triggered: false, error: "file-pattern trigger requires both filePath and pattern." }
    }
    const contained = resolveContainedFile(trigger.dir, trigger.filePath)
    if (!contained.ok) {
      return { triggered: false, error: contained.error }
    }
    let stat: fs.Stats
    try {
      stat = fs.statSync(contained.path)
    } catch {
      return { triggered: false, reason: `File does not exist yet: ${trigger.filePath}` }
    }
    if (!stat.isFile()) {
      return { triggered: false, error: `Target is not a regular file: ${trigger.filePath}` }
    }
    if (stat.size > MAX_SCAN_FILE_BYTES) {
      return { triggered: false, error: `File exceeds ${MAX_SCAN_FILE_BYTES} byte scan limit.` }
    }

    const matcher = createPatternMatcher(trigger.pattern)
    if (!matcher.ok) {
      return { triggered: false, error: matcher.error }
    }

    const content = fs.readFileSync(contained.path, "utf8")
    const lines = content.split(/\r?\n/)
    const matches: string[] = []
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (matcher.test(line)) {
        matches.push(`${i + 1}: ${line.slice(0, 200)}`)
      }
    }
    if (matches.length === 0) {
      return { triggered: false, reason: "No matching lines." }
    }
    const hash = crypto.createHash("sha256").update(matches.join("\n")).digest("hex").slice(0, 16)
    const fingerprint = `file:${hash}`
    const sample = matches.slice(0, 20).join("\n")
    const context = `Matched ${matches.length} line(s) in ${trigger.filePath}:\n${sample}`
    return applyDedupeAndCooldown(trigger, fingerprint, context, now)
  }

  if (trigger.type === "ci-failure") {
    const args = [
      "run",
      "list",
      "--status",
      "failure",
      "--limit",
      "1",
      "--json",
      "databaseId,name,headBranch,url",
    ]
    if (trigger.workflow?.trim()) {
      args.push("--workflow", trigger.workflow.trim())
    }
    const res = exec("gh", args, { cwd: trigger.dir })
    if (res.code !== 0) {
      return {
        triggered: false,
        error: res.stderr.trim() || `gh run list failed with exit code ${res.code}.`,
      }
    }
    let runs: unknown
    try {
      runs = JSON.parse(res.stdout || "[]")
    } catch {
      return { triggered: false, error: "Could not parse JSON output from gh run list." }
    }
    if (!Array.isArray(runs) || runs.length === 0) {
      return { triggered: false, reason: "No failing CI runs." }
    }
    const latest = runs[0] as {
      databaseId?: unknown
      name?: unknown
      headBranch?: unknown
      url?: unknown
    }
    if (latest.databaseId === undefined || latest.databaseId === null) {
      return { triggered: false, error: "gh run list returned a run without databaseId." }
    }
    const id = String(latest.databaseId)
    const wfName = typeof latest.name === "string" ? latest.name : "workflow"
    const headBranch = typeof latest.headBranch === "string" ? latest.headBranch : "unknown"
    const url = typeof latest.url === "string" ? latest.url : ""
    const fingerprint = `ci:${id}`
    const context = `CI failure detected: "${wfName}" on branch ${headBranch} (run ${id})${url ? ` ${url}` : ""}`
    return applyDedupeAndCooldown(trigger, fingerprint, context, now)
  }

  return { triggered: false, error: `Unsupported trigger type: ${String(trigger.type)}` }
}

export type PulseRunRequest = {
  id: string
  name: string
  dir: string
  prompt: string
  scope: PulseMiniScope
  model?: string
  source: Exclude<RunSource, "schedule">
  triggerId?: string
  branch?: string
}

export type PulseRunDeps = {
  now?: () => number
  spawnRun?: SpawnRun
  trusted?: (dir: string) => boolean
  bin?: string
  pathEnv?: string
  runsFile?: string
  worktreesDir?: string
  approvalsFile?: string
  pulseConfigFile?: string
  budget?: PulseBudgetPolicy
  timeoutMs?: number
}

function gitSync(cwd: string, args: string[], pre: string[] = []) {
  const r = Bun.spawnSync(["git", ...pre, ...args], {
    cwd,
    env: process.env as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  })
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() }
}

function firstLine(s: string): string {
  return s.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "git failed"
}

function oneLine(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim()
}

function stamp(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

export function pulseRunArgs(opts: {
  worktree: string
  name: string
  prompt: string
  scope: PulseMiniScope
  model?: string
  trusted: boolean
}): string[] {
  const args = ["run", "--dir", opts.worktree, "--format", "json", "--title", `Pulse: ${opts.name}`]
  if (opts.model) args.push("--model", opts.model)
  if (opts.scope === "read-only") args.push("--agent", "plan")
  if (opts.trusted) args.push("--trust-workspace")
  if (opts.prompt.startsWith("/")) {
    const [cmd, ...rest] = opts.prompt.slice(1).split(/\s+/).filter(Boolean)
    args.push("--command", cmd ?? "")
    if (rest.length > 0) args.push("--", ...rest)
  } else {
    args.push("--", opts.prompt)
  }
  return args
}

export async function executePulseRun(req: PulseRunRequest, deps: PulseRunDeps = {}): Promise<RunRecord> {
  if (!TRIGGER_ID_RE.test(req.id)) {
    throw new PulseError(`Invalid Pulse run id "${req.id}".`)
  }
  const nowFn = deps.now ?? Date.now
  const started = nowFn()
  const runsFile = deps.runsFile ?? SchedulePaths.runs()
  const worktreesDir = deps.worktreesDir ?? PulsePaths.worktrees()
  const approvalsFile = deps.approvalsFile ?? PulsePaths.approvals()
  const timeoutMs = deps.timeoutMs ?? TIME_LIMIT_MS

  let budget = deps.budget
  if (!budget) {
    try {
      budget = loadPulseConfig(deps.pulseConfigFile ?? PulsePaths.config()).budget
    } catch {
      budget = defaultPulseConfig().budget
    }
  }
  const effectiveModel = req.model?.trim() || budget.defaultWatcherModel

  const rec: RunRecord = {
    name: req.name,
    started,
    ended: started,
    result: "ok",
    exitCode: null,
    sessionID: null,
    branch: null,
    filesChanged: 0,
    refused: 0,
    summary: "",
    dir: req.dir,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    costUsd: 0,
    source: req.source,
    ...(req.triggerId ? { triggerId: req.triggerId } : {}),
    scope: req.scope,
  }

  const finish = () => {
    rec.ended = nowFn()
    appendRun(rec, runsFile)
    return rec
  }

  // Enforce Pulse budget policy before creating worktree or spawning.
  let existingRuns: RunRecord[] = []
  try {
    existingRuns = readRuns({ file: runsFile, limit: 1000 })
  } catch {
    existingRuns = []
  }
  const decision = evaluatePulseBudget(existingRuns, budget, effectiveModel, started)
  if (!decision.allowed) {
    rec.result = "skipped"
    rec.reason = decision.reason ?? "Daily budget limit reached."
    return finish()
  }

  if (!fs.existsSync(req.dir)) {
    rec.result = "failed"
    rec.reason = `Folder not found: ${req.dir}`
    return finish()
  }
  if (!gitSync(req.dir, ["rev-parse", "--git-dir"]).ok) {
    rec.result = "failed"
    rec.reason = `Not a git repository: ${req.dir}`
    return finish()
  }
  let baseBranch = req.branch?.trim()
  if (!baseBranch) {
    const head = gitSync(req.dir, ["rev-parse", "--abbrev-ref", "HEAD"])
    baseBranch = head.ok && head.out && head.out !== "HEAD" ? head.out : "HEAD"
  }
  if (!gitSync(req.dir, ["rev-parse", "--verify", "--quiet", `${baseBranch}^{commit}`]).ok) {
    rec.result = "failed"
    rec.reason = `Base branch or commit not found: ${baseBranch}`
    return finish()
  }

  const wt = path.join(worktreesDir, req.id)
  let runBranch = ""
  let startSha = ""
  try {
    if (!fs.existsSync(path.join(wt, ".git"))) {
      fs.mkdirSync(worktreesDir, { recursive: true })
      gitSync(req.dir, ["worktree", "prune"])
      const add = gitSync(req.dir, ["worktree", "add", "--detach", wt, baseBranch])
      if (!add.ok) throw new PulseError(firstLine(add.err))
    }

    const common = gitSync(wt, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    const expected = gitSync(req.dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    const gitDir = gitSync(wt, ["rev-parse", "--absolute-git-dir"])
    if (!common.ok || !expected.ok || !gitDir.ok || fs.realpathSync(common.out) !== fs.realpathSync(expected.out)) {
      throw new PulseError(`Working copy at ${wt} does not match repository ${req.dir}.`)
    }
    fs.rmSync(path.join(gitDir.out, "index.lock"), { force: true })
    const inProgress = IN_PROGRESS_GIT_FILES.find((f) => fs.existsSync(path.join(gitDir.out, f)))
    if (inProgress) {
      throw new PulseError(`Working copy at ${wt} has an in-progress git operation (${inProgress}).`)
    }
    const status = gitSync(wt, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"])
    if (!status.ok || status.out) {
      throw new PulseError(`Working copy at ${wt} has pending changes.`)
    }

    const baseName = `praex/pulse/${req.id}/${stamp(started)}`
    runBranch = baseName
    for (let n = 2; gitSync(wt, ["rev-parse", "--verify", "--quiet", `refs/heads/${runBranch}`]).ok; n++) {
      runBranch = `${baseName}-${n}`
    }
    const co = gitSync(wt, ["checkout", "--no-overwrite-ignore", "-b", runBranch, baseBranch])
    if (!co.ok) throw new PulseError(firstLine(co.err))
    const head = gitSync(wt, ["rev-parse", "HEAD"])
    if (!head.ok || !head.out) throw new PulseError(firstLine(head.err))
    startSha = head.out
  } catch (err) {
    rec.result = "failed"
    rec.reason = err instanceof Error ? err.message : String(err)
    return finish()
  }

  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v
  }
  if (deps.pathEnv) env.PATH = deps.pathEnv
  env.PRAEX_PULSE_SCOPE = req.scope
  env.PRAEX_SESSION_SOURCE = req.scope === "full" ? `pulse:${req.id}` : `schedule:${req.id}`

  let lastText = ""
  let lastError: string | undefined
  const onLine = (line: string) => {
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      return
    }
    if (!ev || typeof ev !== "object") return
    if (rec.sessionID === null && typeof ev.sessionID === "string") rec.sessionID = ev.sessionID
    if (ev.type === "text" && typeof ev.part?.text === "string") lastText = ev.part.text
    if (ev.type === "permission.refused") rec.refused++
    const stepCost =
      typeof ev.part?.cost === "number" && Number.isFinite(ev.part.cost) && ev.part.cost >= 0
        ? ev.part.cost
        : typeof ev.cost === "number" && Number.isFinite(ev.cost) && ev.cost >= 0
          ? ev.cost
          : 0
    if (stepCost > 0) rec.costUsd = Number(((rec.costUsd ?? 0) + stepCost).toFixed(6))
    if (ev.type === "error") {
      const e = ev.error
      const msg = [e?.data?.message, e?.message, e?.name].find((m) => typeof m === "string" && oneLine(m))
      lastError = msg ? oneLine(msg) : "Pulse agent reported an error."
    }
  }

  const spawnFn = deps.spawnRun ?? realSpawnRun
  const bin = deps.bin ?? process.execPath
  const trusted = deps.trusted ? deps.trusted(req.dir) : false

  let outcome: SpawnResult
  try {
    outcome = await spawnFn({
      bin,
      args: pulseRunArgs({
        worktree: wt,
        name: req.name,
        prompt: req.prompt,
        scope: req.scope,
        model: effectiveModel,
        trusted,
      }),
      cwd: wt,
      env,
      timeoutMs,
      onLine,
    })
  } catch (err) {
    outcome = { code: null, timedOut: false }
    rec.reason = firstLine(String((err as Error)?.message ?? err))
  }

  rec.summary = lastText.slice(0, 300)
  rec.exitCode = outcome.code

  try {
    if (req.scope === "read-only") {
      // Read-only scope never commits workspace edits; detach and drop the temp branch.
      const st = gitSync(wt, ["--no-optional-locks", "status", "--porcelain"])
      gitSync(wt, ["update-ref", "--no-deref", "HEAD", startSha])
      if (st.out) {
        gitSync(req.dir, ["worktree", "remove", "--force", wt])
      }
      gitSync(req.dir, ["branch", "-D", runBranch])
    } else {
      const add = gitSync(wt, ["add", "-A"])
      if (!add.ok) throw new PulseError(firstLine(add.err))
      if (!gitSync(wt, ["diff", "--cached", "--quiet"]).ok) {
        const hasEmail = gitSync(wt, ["config", "user.email"]).out !== ""
        const pre = ["-c", "commit.gpgsign=false", ...(hasEmail ? [] : FALLBACK_AUTHOR)]
        const subject = (req.prompt.split("\n")[0] ?? "").trim().slice(0, 72)
        const c = gitSync(wt, ["commit", "-q", "--no-verify", "-m", `praex pulse ${req.id}: ${subject}`], pre)
        if (!c.ok) throw new PulseError(firstLine(c.err))
      }
      const ref = gitSync(wt, ["symbolic-ref", "-q", "HEAD"])
      if (!ref.ok || ref.out !== `refs/heads/${runBranch}`) {
        const moved = gitSync(wt, ["branch", "-f", runBranch, "HEAD"])
        if (!moved.ok) throw new PulseError(firstLine(moved.err))
      }
      const detach = gitSync(wt, ["update-ref", "--no-deref", "HEAD", "HEAD"])
      if (!detach.ok) throw new PulseError(firstLine(detach.err))

      const count = gitSync(wt, ["rev-list", "--count", `${startSha}..${runBranch}`])
      if (!count.ok || !/^\d+$/.test(count.out)) throw new PulseError(firstLine(count.err))
      if (count.out === "0") {
        gitSync(wt, ["branch", "-D", runBranch])
      } else {
        rec.branch = runBranch
        const diff = gitSync(wt, ["diff", "--name-only", startSha, runBranch])
        rec.filesChanged = diff.out ? diff.out.split("\n").filter(Boolean).length : 0
        recordApproval(
          {
            branch: runBranch,
            dir: fs.realpathSync(req.dir),
            status: "pending",
            updatedAt: nowFn(),
          },
          approvalsFile,
        )
      }
    }
  } catch (err) {
    rec.result = "failed"
    rec.reason = err instanceof Error ? err.message : String(err)
    return finish()
  }

  if (outcome.timedOut) {
    rec.result = "timeout"
  } else if (outcome.code !== 0 || lastError) {
    rec.result = "failed"
    rec.reason ??=
      lastError ??
      (outcome.error ? `Could not start praex: ${outcome.error}` : undefined) ??
      outcome.stderrLine ??
      (outcome.code === null && outcome.signal
        ? `praex stopped by signal ${outcome.signal}`
        : `praex exited with code ${outcome.code}`)
  } else {
    rec.result = rec.branch ? "ok" : "no-changes"
  }

  return finish()
}

export type TriggerCheckOutcome = {
  triggerId: string
  name: string
  eval: TriggerEvalResult
  run?: RunRecord
}

export async function checkTriggers(
  opts: {
    configFile?: string
    triggerId?: string
    dryRun?: boolean
    exec?: TriggerExec
    now?: () => number
    runDeps?: PulseRunDeps
    executeRun?: (req: PulseRunRequest, deps?: PulseRunDeps) => Promise<RunRecord>
  } = {},
): Promise<TriggerCheckOutcome[]> {
  const configFile = opts.configFile ?? PulsePaths.config()
  const cfg: PulseConfig = loadPulseConfig(configFile)
  const nowFn = opts.now ?? Date.now
  const execute = opts.executeRun ?? executePulseRun
  const outcomes: TriggerCheckOutcome[] = []
  let configChanged = false

  for (const trigger of cfg.triggers) {
    if (opts.triggerId && trigger.id !== opts.triggerId) continue
    const evalRes = evaluateTrigger(trigger, { exec: opts.exec, now: nowFn })
    if (!evalRes.triggered) {
      outcomes.push({ triggerId: trigger.id, name: trigger.name, eval: evalRes })
      continue
    }
    if (opts.dryRun) {
      outcomes.push({ triggerId: trigger.id, name: trigger.name, eval: evalRes })
      continue
    }

    const fullPrompt = evalRes.context ? `${trigger.prompt}\n\nTrigger context:\n${evalRes.context}` : trigger.prompt
    const run = await execute(
      {
        id: trigger.id,
        name: trigger.name,
        dir: trigger.dir,
        prompt: fullPrompt,
        scope: trigger.scope,
        model: trigger.model,
        source: "trigger",
        triggerId: trigger.id,
        branch: trigger.branch,
      },
      {
        ...opts.runDeps,
        now: nowFn,
        pulseConfigFile: configFile,
        budget: cfg.budget,
      },
    )

    if (run.result !== "skipped") {
      trigger.lastFiredAt = nowFn()
      if (evalRes.fingerprint) trigger.lastFingerprint = evalRes.fingerprint
      configChanged = true
    }
    outcomes.push({ triggerId: trigger.id, name: trigger.name, eval: evalRes, run })
  }

  if (configChanged) {
    savePulseConfig(cfg, configFile)
  }

  return outcomes
}
