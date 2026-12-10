import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { appendRun, type RunRecord, type Schedule } from "./store"

export type SpawnRun = (opts: {
  bin: string
  args: string[]
  cwd: string
  env: Record<string, string>
  timeoutMs: number
  onLine: (line: string) => void
}) => Promise<{ code: number | null; timedOut: boolean }>

export type RunDeps = {
  now(): number
  spawnRun: SpawnRun
  notify(title: string, body: string): void
  trusted(dir: string): boolean
  isAlive(pid: number): boolean
  paths: { runs: string; locks: string; worktrees: string }
}

export const TIME_LIMIT_MS = 60 * 60 * 1000

const FALLBACK_AUTHOR = ["-c", "user.name=Praex", "-c", "user.email=noreply@praex.ai"]

export function runArgs(s: Schedule, worktree: string, trusted: boolean): string[] {
  const args = ["run", "--dir", worktree, "--format", "json", "--title", `Scheduled: ${s.name}`]
  if (s.model) args.push("--model", s.model)
  if (trusted) args.push("--trust-workspace")
  if (s.prompt.startsWith("/")) {
    const [cmd, ...rest] = s.prompt.slice(1).split(/\s+/).filter(Boolean)
    args.push("--command", cmd ?? "", ...rest)
  } else {
    args.push(s.prompt)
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
      body = `Failed: ${rec.reason ?? "unknown error"}`
      break
    case "timeout":
      body = "Timed out after 60 min"
      break
    default:
      body = "Skipped: previous run still going"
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
    const rl = createInterface({ input: child.stdout! })
    rl.on("line", opts.onLine)
    child.stderr!.on("data", (d) => process.stderr.write(d))
    const rlClosed = new Promise<void>((r) => rl.once("close", () => r()))
    const exitP = new Promise<void>((r) => {
      child.once("error", () => {
        exited = true
        r()
      })
      child.once("exit", (code) => {
        exited = true
        exitCode = code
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
      await Promise.race([rlClosed, sleep(1000)])
      rl.close()
      resolve({ code: timedOut ? null : exitCode, timedOut })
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
  }
  const finish = () => {
    rec.ended = deps.now()
    try {
      appendRun(rec, deps.paths.runs)
    } catch {}
    if (!s.quiet) {
      const n = noticeText(rec)
      try {
        deps.notify(n.title, n.body)
      } catch {}
    }
    return rec
  }

  const lock = path.join(deps.paths.locks, `${s.name}.lock`)
  let tookLock = false
  // 10 Dec: any error ends as a failed run with a history line and a notice, never silently.
  try {
    fs.mkdirSync(deps.paths.locks, { recursive: true })
    let live = false
    try {
      const held = JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: number }
      live = typeof held.pid === "number" && deps.isAlive(held.pid)
    } catch {
      // missing or unreadable lock: take it
    }
    if (live) {
      rec.result = "skipped"
      rec.reason = "previous run still going"
      return finish()
    }
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, started }))
    tookLock = true

    const wt = path.join(deps.paths.worktrees, s.name)
    let runBranch = ""
    try {
      if (!fs.existsSync(s.dir)) throw new Fail(`folder not found: ${s.dir}`)
      if (!git(s.dir, ["rev-parse", "--git-dir"]).ok) throw new Fail(`not a git repository: ${s.dir}`)
      if (!git(s.dir, ["rev-parse", "--verify", "--quiet", `${s.branch}^{commit}`]).ok) throw new Fail(`branch not found: ${s.branch}`)
      if (!fs.existsSync(path.join(wt, ".git"))) {
        fs.mkdirSync(deps.paths.worktrees, { recursive: true })
        git(s.dir, ["worktree", "prune"])
        const add = git(s.dir, ["worktree", "add", "--detach", wt, s.branch])
        if (!add.ok) throw new Fail(firstLine(add.err))
      }
      // Never -x: ignored files (node_modules and so on) survive between runs.
      const clean = git(wt, ["clean", "-fd"])
      if (!clean.ok) throw new Fail(firstLine(clean.err))
      runBranch = `praex/schedule/${s.name}/${stamp(started)}`
      const co = git(wt, ["checkout", "-f", "-B", runBranch, s.branch])
      if (!co.ok) throw new Fail(firstLine(co.err))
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
    }

    let outcome: { code: number | null; timedOut: boolean }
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
      git(wt, ["add", "-A"])
      if (!git(wt, ["diff", "--cached", "--quiet"]).ok) {
        const subject = (s.prompt.split("\n")[0] ?? "").trim().slice(0, 72)
        const has = git(wt, ["config", "user.email"]).out !== ""
        const c = git(wt, ["commit", "-q", "--no-verify", "-m", `praex schedule ${s.name}: ${subject}`], has ? [] : FALLBACK_AUTHOR)
        if (!c.ok) throw new Fail(firstLine(c.err))
      }
      const diff = git(wt, ["diff", "--name-only", `${s.branch}...HEAD`])
      rec.filesChanged = diff.out ? diff.out.split("\n").filter(Boolean).length : 0
      const commits = git(wt, ["rev-list", "--count", `${s.branch}..HEAD`]).out
      if (commits === "0") {
        // A checked out branch cannot be deleted: detach first.
        git(wt, ["checkout", "--detach"])
        git(wt, ["branch", "-D", runBranch])
      } else {
        rec.branch = runBranch
      }
    } catch (err) {
      if (!(err instanceof Fail)) throw err
      rec.result = "failed"
      rec.reason = err.message
      return finish()
    }

    if (outcome.timedOut) rec.result = "timeout"
    else if (outcome.code !== 0) {
      rec.result = "failed"
      rec.reason ??= `praex exited with code ${outcome.code}`
    } else rec.result = rec.branch ? "ok" : "no-changes"
    return finish()
  } catch (err) {
    rec.result = "failed"
    rec.reason = firstLine(String((err as Error)?.message ?? err))
    return finish()
  } finally {
    if (tookLock) fs.rmSync(lock, { force: true })
  }
}
