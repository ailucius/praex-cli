import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import {
  activeRunOwners,
  appendRun,
  clearLease,
  IN_PROGRESS_GIT_FILES,
  readLease,
  readRuns,
  scheduleLock,
  writeLease,
  type RunRecord,
  type Schedule,
} from "./store"
import { evaluatePulseBudget } from "../pulse/budget"
import { defaultPulseConfig, loadPulseConfig, PulsePaths } from "../pulse/store"

// 10 Dec: signal, error (the child could not start) and stderrLine (its last non-empty stderr line) are optional, set
// only when there is something to report.
export type SpawnResult = { code: number | null; timedOut: boolean; signal?: string; error?: string; stderrLine?: string }

export type SpawnRun = (opts: {
  bin: string
  args: string[]
  cwd: string
  env: Record<string, string>
  timeoutMs: number
  onLine: (line: string) => void
}) => Promise<SpawnResult>

export type RunDeps = {
  now(): number
  spawnRun: SpawnRun
  notify(title: string, body: string): void
  trusted(dir: string): boolean
  isAlive(pid: number): boolean
  /** The command line of a live process, or undefined where it cannot be read (Windows). */
  cmdline?(pid: number): string | undefined
  paths: { runs: string; locks: string; worktrees: string; pulseConfig?: string }
}

export const TIME_LIMIT_MS = 60 * 60 * 1000

// 10 Dec: where a process's command line cannot be read, a lock older than this is stale even when its pid is alive
// (the pid may have been reused). Where it can, the command line decides instead: the run's own timer does not count
// while the machine sleeps, so a live run can pass this age.
export const STALE_LOCK_MS = TIME_LIMIT_MS + 10 * 60 * 1000
// A run still going after this long is hung: its lock is taken over whatever its command line says.
export const HUNG_LOCK_MS = 24 * 60 * 60 * 1000

/** Whether a command line is `... schedule run <name>`, the process that holds a schedule's lock. */
export function isScheduleRun(cmd: string, name: string) {
  const words = cmd.trim().split(/\s+/)
  for (let i = 0; i + 2 < words.length; i++)
    if (words[i] === "schedule" && words[i + 1] === "run" && words[i + 2] === name) return true
  return false
}

// Reasons: history keeps up to REASON_MAX characters, the desktop notice up to NOTICE_REASON_MAX.
export const REASON_MAX = 1000
const NOTICE_REASON_MAX = 200

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 3).trimEnd() + "..." : s)
const oneLine = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim()

const FALLBACK_AUTHOR = ["-c", "user.name=Praex", "-c", "user.email=noreply@praex.ai"]

export function runArgs(s: Schedule, worktree: string, trusted: boolean): string[] {
  const args = ["run", "--dir", worktree, "--format", "json", "--title", `Scheduled: ${s.name}`]
  if (s.model) args.push("--model", s.model)
  if (trusted) args.push("--trust-workspace")
  if (s.prompt.startsWith("/")) {
    const [cmd, ...rest] = s.prompt.slice(1).split(/\s+/).filter(Boolean)
    args.push("--command", cmd ?? "")
    if (rest.length > 0) args.push("--", ...rest)
  } else {
    args.push("--", s.prompt)
  }
  return args
}

export function noticeText(rec: RunRecord): { title: string; body: string } {
  let body: string
  switch (rec.result) {
    case "ok":
      body = `Done: ${rec.filesChanged} ${rec.filesChanged === 1 ? "file" : "files"} changed on ${rec.branch}`
      break
    case "no-changes":
      body = "No changes"
      break
    case "failed":
      body = `Failed: ${clip(rec.reason ?? "unknown error", NOTICE_REASON_MAX)}`
      break
    case "timeout":
      body = "Timed out after 60 min"
      break
    default:
      body = `Skipped: ${clip(rec.reason ?? "previous run still going", NOTICE_REASON_MAX)}`
  }
  if (rec.refused > 0) body += `, ${rec.refused} ${rec.refused === 1 ? "action" : "actions"} refused`
  return { title: `Praex: ${rec.name}`, body }
}

function killGroup(pgid: number, sig: NodeJS.Signals) {
  try {
    process.kill(-pgid, sig)
  } catch {}
}

function groupAlive(pgid: number) {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

// 10 Dec: praex starts shell commands detached (own session), so a group kill of praex misses them.
// Snapshot praex's descendants and return every distinct process group among them, never ours.
// Test seam: the command used to list processes.
export const procList = { cmd: "ps" }

function treeGroups(root: number): number[] | undefined {
  let r: ReturnType<typeof Bun.spawnSync>
  try {
    r = Bun.spawnSync([procList.cmd, "-A", "-o", "pid=,ppid=,pgid="], { env: process.env as Record<string, string> })
  } catch {
    return undefined
  }
  if (r.exitCode !== 0) return undefined
  const rows = r.stdout!
    .toString()
    .split("\n")
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((c) => c.length === 3 && c.every(Number.isFinite))
  const mine = rows.find((c) => c[0] === process.pid)?.[2]
  const seen = new Set<number>([root])
  const groups = new Set<number>()
  let grew = true
  while (grew) {
    grew = false
    for (const [pid, ppid, pgid] of rows) {
      if (seen.has(pid) || !seen.has(ppid)) continue
      seen.add(pid)
      groups.add(pgid)
      grew = true
    }
  }
  const own = rows.find((c) => c[0] === root)?.[2]
  if (own !== undefined) groups.add(own)
  if (mine !== undefined) groups.delete(mine)
  return [...groups].filter((g) => g > 1)
}

// 10 Dec: the child leads its own process group; on timeout every group in its tree is stopped.
export const realSpawnRun: SpawnRun = (opts) =>
  new Promise((resolve) => {
    const win = process.platform === "win32"
    const child = spawn(opts.bin, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: !win,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let timedOut = false
    let exited = false
    let exitCode: number | null = null
    let exitSignal: string | null = null
    let spawnError: string | undefined
    const rl = createInterface({ input: child.stdout! })
    rl.on("line", opts.onLine)
    // 10 Dec: stderr still goes to ours; its last non-empty line is kept as the reason for a startup failure.
    let errTail = ""
    let lastErr = ""
    child.stderr!.on("data", (d: Buffer) => {
      process.stderr.write(d)
      const lines = (errTail + d.toString()).split(/\r?\n/)
      errTail = (lines.pop() ?? "").slice(-4096)
      for (const l of lines) if (oneLine(l)) lastErr = oneLine(l)
    })
    const rlClosed = new Promise<void>((r) => rl.once("close", () => r()))
    const stderrClosed = new Promise<void>((r) => {
      child.stderr!.once("end", r)
      child.stderr!.once("close", r)
    })
    const exitP = new Promise<void>((r) => {
      child.once("error", (err) => {
        exited = true
        spawnError = err.message
        r()
      })
      child.once("exit", (code, signal) => {
        exited = true
        exitCode = code
        exitSignal = signal
        r()
      })
    })
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

    const stop = async () => {
      const pid = child.pid
      if (pid === undefined) return
      if (win) {
        spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" }).on("error", () => {})
        await exitP
        return
      }
      const groups = (!exited ? treeGroups(pid) : undefined) ?? [pid]
      for (const g of groups) killGroup(g, "SIGTERM")
      // Wait for praex to exit, then up to 5 s in all for the groups to empty; then SIGKILL what is left.
      const deadline = Date.now() + 5000
      let grace: ReturnType<typeof setTimeout> | undefined
      await Promise.race([exitP, new Promise((r) => (grace = setTimeout(r, 5000)))])
      clearTimeout(grace)
      while (Date.now() < deadline && groups.some(groupAlive)) await sleep(100)
      for (const g of groups) killGroup(g, "SIGKILL")
    }

    const timer = setTimeout(() => {
      timedOut = true
      stop().catch(() => {}).then(finish)
    }, opts.timeoutMs)

    let finished = false
    const finish = async () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      // Wait briefly for buffered output; a leftover grandchild may hold the pipe open.
      await Promise.race([Promise.all([rlClosed, stderrClosed]), sleep(1000)])
      rl.close()
      if (oneLine(errTail)) lastErr = oneLine(errTail)
      const res: SpawnResult = { code: timedOut ? null : exitCode, timedOut }
      if (!timedOut && exitSignal) res.signal = exitSignal
      if (spawnError) res.error = spawnError
      if (lastErr) res.stderrLine = lastErr
      resolve(res)
    }
    void exitP.then(() => {
      if (!timedOut) void finish()
    })
  })

function git(cwd: string, args: string[], pre: string[] = []) {
  const r = Bun.spawnSync(["git", ...pre, ...args], { cwd, env: process.env as Record<string, string> })
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() }
}

function firstLine(s: string) {
  return s.split("\n").find((l) => l.trim())?.trim() ?? "git failed"
}

function stamp(ms: number) {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

class Fail extends Error {}

export async function runSchedule(s: Schedule, deps: RunDeps, timeoutMs: number = TIME_LIMIT_MS): Promise<RunRecord> {
  const started = deps.now()
  const rec: RunRecord = {
    name: s.name,
    started,
    ended: started,
    result: "ok",
    exitCode: null,
    sessionID: null,
    branch: null,
    filesChanged: 0,
    refused: 0,
    summary: "",
    dir: s.dir,
    ...(s.model ? { model: s.model } : {}),
    costUsd: 0,
    source: "schedule",
    ...(s.scope ? { scope: s.scope } : {}),
  }
  const finish = () => {
    rec.ended = deps.now()
    if (rec.reason !== undefined) rec.reason = clip(rec.reason, REASON_MAX)
    try {
      appendRun(rec, deps.paths.runs)
    } catch (err) {
      const problem = `Could not save run history at ${deps.paths.runs} (${(err as NodeJS.ErrnoException).code ?? "storage error"}).`
      rec.reason = clip(`${problem} ${rec.reason ?? "Run result was " + rec.result}`, REASON_MAX)
      rec.result = "failed"
      console.error(rec.reason)
    }
    if (!s.quiet) {
      const n = noticeText(rec)
      try {
        deps.notify(n.title, n.body)
      } catch {}
    }
    return rec
  }

  const lock = path.join(deps.paths.locks, `${s.name}.lock`)
  const owner = `${process.pid}:${started}:${Math.random().toString(36).slice(2)}`
  let tookLock = false
  // 10 Dec: any error ends as a failed run with a history line and a notice, never silently.
  try {
    // Acquire the SQLite mutex ONLY for the short check-and-claim critical section, then close it
    // immediately so a hung run never blocks SQLite BEGIN IMMEDIATE past HUNG_LOCK_MS (24h).
    const claim = () => {
      const tx = scheduleLock(lock, 5000)
      try {
        let held: { pid?: unknown; started?: unknown; owner?: unknown } | undefined
        try {
          const data = JSON.parse(fs.readFileSync(lock, "utf8"))
          held = data && typeof data === "object" ? data : {}
        } catch (err) {
          // missing: no earlier run; unreadable: an earlier run left it, take it over
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") held = {}
        }
        const lease = tx ? readLease(tx) : undefined
        if (!held && lease) held = lease
        else if (held && lease && held.pid === lease.pid && held.started === lease.started && held.owner === undefined) {
          held = { ...held, owner: lease.owner }
        }

        // If another process (e.g. an older CLI) is holding BEGIN IMMEDIATE, still allow 24h hung takeover.
        if (!tx) {
          const since = typeof held?.started === "number" ? held.started : undefined
          const age = since === undefined ? undefined : started - since
          if (!(age !== undefined && age > HUNG_LOCK_MS)) return "skipped" as const
        }

        if (held) {
          const since = typeof held.started === "number" ? held.started : undefined
          const age = since === undefined ? undefined : started - since
          let going = false
          const heldOwner = typeof held.owner === "string" ? held.owner : undefined
          if (heldOwner && activeRunOwners.has(heldOwner)) {
            going = !(age !== undefined && age > HUNG_LOCK_MS)
          } else {
            // Our own pid or our parent's (an npm shim) in the lock is a reused pid: the run that wrote it is gone.
            const pid =
              typeof held.pid === "number" && held.pid !== process.pid && held.pid !== process.ppid
                ? held.pid
                : undefined
            if (pid !== undefined && deps.isAlive(pid)) {
              // 10 Dec: a live pid is our run only if its command line says so (pids are reused). Without a command line
              // (Windows) an old lock is stale; a live, recent one means a run is going.
              const cmd = deps.cmdline?.(pid)
              going =
                cmd === undefined
                  ? !(age !== undefined && age > STALE_LOCK_MS)
                  : isScheduleRun(cmd, s.name) && !(age !== undefined && age > HUNG_LOCK_MS)
            }
          }
          if (going) return "skipped" as const
          // The run that held it never finished: give it its history line.
          try {
            appendRun(
              {
                name: s.name,
                started: since ?? started,
                ended: since ?? started,
                result: "failed",
                exitCode: null,
                sessionID: null,
                branch: null,
                filesChanged: 0,
                refused: 0,
                summary: "",
                reason: "interrupted",
              },
              deps.paths.runs,
            )
          } catch (err) {
            throw new Fail(`Could not record interrupted run in history at ${deps.paths.runs}. ${firstLine(String(err))}`)
          }
        }
        if (tx) writeLease(tx, { owner, pid: process.pid, started })
        fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, started, owner }))
        activeRunOwners.set(owner, started)
        tookLock = true
        return "claimed" as const
      } finally {
        tx?.close()
      }
    }
    if (claim() === "skipped") {
      rec.result = "skipped"
      rec.reason = "previous run still going"
      return finish()
    }

    // Check Pulse daily budget policy before spawning the child run.
    let pulseBudget = defaultPulseConfig().budget
    try {
      pulseBudget = loadPulseConfig(deps.paths.pulseConfig ?? PulsePaths.config()).budget
    } catch {
      // Fall back to unlimited default if pulse.json is missing or unreadable.
    }
    if (pulseBudget.dailyBudgetUsd !== null || pulseBudget.maxRunsPerDay !== null) {
      let existingRuns: RunRecord[] = []
      try {
        existingRuns = readRuns({ file: deps.paths.runs, limit: 1000 })
      } catch {
        existingRuns = []
      }
      const decision = evaluatePulseBudget(existingRuns, pulseBudget, s.model, started)
      if (!decision.allowed) {
        rec.result = "skipped"
        rec.reason = decision.reason ?? "Daily budget limit reached."
        return finish()
      }
    }

    const wt = path.join(deps.paths.worktrees, s.name)
    let runBranch = ""
    let startSha = ""
    try {
      if (!fs.existsSync(s.dir)) throw new Fail(`folder not found: ${s.dir}`)
      if (!git(s.dir, ["rev-parse", "--git-dir"]).ok) throw new Fail(`not a git repository: ${s.dir}`)
      if (!git(s.dir, ["rev-parse", "--verify", "--quiet", `${s.branch}^{commit}`]).ok) throw new Fail(`branch not found: ${s.branch}`)
      if (!fs.existsSync(path.join(wt, ".git"))) {
        fs.mkdirSync(deps.paths.worktrees, { recursive: true })
        // 12 Dec: prune only drops registrations whose folder is already gone (no data to lose). Without it a deleted
        // working copy stays registered and every later run fails with "missing but already registered worktree".
        git(s.dir, ["worktree", "prune"])
        const add = git(s.dir, ["worktree", "add", "--detach", wt, s.branch])
        if (!add.ok) throw new Fail(firstLine(add.err))
      }
      // A previous save may have failed. Never clean the slot, steal a Git lock or discard edits.
      const common = git(wt, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
      const expected = git(s.dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
      const gitDir = git(wt, ["rev-parse", "--absolute-git-dir"])
      if (!common.ok || !expected.ok || !gitDir.ok || fs.realpathSync(common.out) !== fs.realpathSync(expected.out))
        throw new Fail(`Working copy at ${wt} does not match the scheduled repository. Inspect it before reuse.`)
      if (!fs.lstatSync(wt).isDirectory() || fs.realpathSync(common.out) === fs.realpathSync(gitDir.out))
        throw new Fail(`Expected a linked working copy of the scheduled repository at ${wt}. Check this folder before reuse.`)
      // 12 Dec: a git killed by an earlier run's timeout leaves index.lock behind. The schedule lock is held, so no run of
      // ours uses this copy, and removing the lock file touches no edits: the status check below still stops the run
      // (and keeps the work) if anything is pending.
      fs.rmSync(path.join(gitDir.out, "index.lock"), { force: true })
      const inProgress = IN_PROGRESS_GIT_FILES.find((file) => fs.existsSync(path.join(gitDir.out, file)))
      if (inProgress)
        throw new Fail(`Working copy preserved at ${wt}. Finish or abort the in-progress Git operation (${inProgress}) before retrying.`)
      const status = git(wt, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"])
      if (!status.ok || status.out)
        throw new Fail(`Working copy preserved at ${wt}. ${status.ok ? "Save the pending changes before retrying." : firstLine(status.err)}`)
      const refs = git(wt, ["for-each-ref", "--count=1", "--contains=HEAD", "--format=%(refname)", "refs/heads"])
      if (!refs.ok || !refs.out)
        throw new Fail(`Working copy preserved at ${wt}. Check that HEAD is saved on a local branch before retrying.`)
      // 10 Dec: two runs in the same minute get -2, -3, ... rather than reset the earlier result branch.
      const base = `praex/schedule/${s.name}/${stamp(started)}`
      runBranch = base
      for (let n = 2; git(wt, ["rev-parse", "--verify", "--quiet", `refs/heads/${runBranch}`]).ok; n++) runBranch = `${base}-${n}`
      const co = git(wt, ["checkout", "--no-overwrite-ignore", "-b", runBranch, s.branch])
      if (!co.ok) throw new Fail(firstLine(co.err))
      // Changes are counted against this commit, whatever the agent does to branches.
      const head = git(wt, ["rev-parse", "HEAD"])
      if (!head.ok || !head.out) throw new Fail(firstLine(head.err))
      startSha = head.out
    } catch (err) {
      if (!(err instanceof Fail)) throw err
      rec.result = "failed"
      rec.reason = err.message
      return finish()
    }

    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
    env.PATH = s.path
    env.PRAEX_SESSION_SOURCE = `schedule:${s.name}`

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
      // 10 Dec: the child's own error event (run.ts emits the session or prompt error) is why a run failed.
      if (ev.type === "error") {
        const e = ev.error
        const msg = [e?.data?.message, e?.message, e?.name].find((m) => typeof m === "string" && oneLine(m))
        lastError = msg ? oneLine(msg) : "The scheduled agent reported an error."
      }
    }

    let outcome: SpawnResult
    try {
      outcome = await deps.spawnRun({
        bin: s.bin,
        args: runArgs(s, wt, deps.trusted(s.dir)),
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

    // Keep the work whatever the outcome: failed and timed out runs commit too.
    try {
      // 10 Dec: the save commit belongs on the run branch only. If the agent switched to another branch (its own, or
      // one of the person's that is free to check out here), detach first: the uncommitted work stays as it is and
      // that branch keeps only what the agent itself committed.
      // update-ref, not checkout: it detaches with an unmerged index too and runs no checkout hooks. An unborn branch
      // (orphan) has no commit to detach at: the save commit starts it, and that branch is the agent's own.
      const on = git(wt, ["symbolic-ref", "-q", "HEAD"])
      if (on.ok && on.out !== `refs/heads/${runBranch}` && git(wt, ["rev-parse", "-q", "--verify", "HEAD"]).ok) {
        const off = git(wt, ["update-ref", "--no-deref", "HEAD", "HEAD"])
        if (!off.ok) throw new Fail(`${firstLine(off.err)} (the work is left in ${wt})`)
      }
      // 10 Dec: a failed add (a stale index.lock, an unreadable file) fails the run and leaves the work as it is.
      const add = git(wt, ["add", "-A"])
      if (!add.ok) throw new Fail(`${firstLine(add.err)} (the work is left in ${wt})`)
      if (!git(wt, ["diff", "--cached", "--quiet"]).ok) {
        const has = git(wt, ["config", "user.email"]).out !== ""
        // --no-verify and no signing: a mechanical commit on a private run branch, reviewed before any merge.
        const pre = ["-c", "commit.gpgsign=false", ...(has ? [] : FALLBACK_AUTHOR)]
        const subject = (s.prompt.split("\n")[0] ?? "").trim().slice(0, 72)
        const c = git(wt, ["commit", "-q", "--no-verify", "-m", `praex schedule ${s.name}: ${subject}`], pre)
        if (!c.ok) throw new Fail(firstLine(c.err))
      }
      // 10 Dec: the agent may have left the run branch (its own branch, a detached HEAD, the start branch). The result
      // is where HEAD is, so the run branch is moved there.
      const ref = git(wt, ["symbolic-ref", "-q", "HEAD"])
      if (!ref.ok || ref.out !== `refs/heads/${runBranch}`) {
        const moved = git(wt, ["branch", "-f", runBranch, "HEAD"])
        if (!moved.ok) throw new Fail(firstLine(moved.err))
      }
      // Detached, so the person can switch to the result branch in their own folder (and it can be deleted).
      const detach = git(wt, ["update-ref", "--no-deref", "HEAD", "HEAD"])
      if (!detach.ok) throw new Fail(firstLine(detach.err))
      const count = git(wt, ["rev-list", "--count", `${startSha}..${runBranch}`])
      if (!count.ok || !/^\d+$/.test(count.out)) throw new Fail(firstLine(count.err))
      if (count.out === "0") {
        git(wt, ["branch", "-D", runBranch])
      } else {
        rec.branch = runBranch
        const diff = git(wt, ["diff", "--name-only", startSha, runBranch])
        rec.filesChanged = diff.out ? diff.out.split("\n").filter(Boolean).length : 0
      }
    } catch (err) {
      if (!(err instanceof Fail)) throw err
      rec.result = "failed"
      rec.reason = err.message
      return finish()
    }

    if (outcome.timedOut) rec.result = "timeout"
    else if (outcome.code !== 0 || lastError) {
      rec.result = "failed"
      // 10 Dec: the child's error message, else its last stderr line, else how it ended.
      rec.reason ??=
        lastError ??
        (outcome.error ? `could not start praex: ${outcome.error}` : undefined) ??
        outcome.stderrLine ??
        (outcome.code === null && outcome.signal ? `praex stopped by signal ${outcome.signal}` : `praex exited with code ${outcome.code}`)
    } else rec.result = rec.branch ? "ok" : "no-changes"
    return finish()
  } catch (err) {
    rec.result = "failed"
    rec.reason = firstLine(String((err as Error)?.message ?? err))
    return finish()
  } finally {
    activeRunOwners.delete(owner)
    // 10 Dec: only our own lock: a run that took the lock over meanwhile keeps its lock.
    if (tookLock) {
      try {
        const held = JSON.parse(fs.readFileSync(lock, "utf8"))
        if (held?.pid === process.pid && held?.started === started) fs.rmSync(lock, { force: true })
      } catch {}
      try {
        clearLease(lock, owner)
      } catch {}
    }
  }
}
