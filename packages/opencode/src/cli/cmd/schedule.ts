import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import type { Argv } from "yargs"
import { cmd } from "./cmd"
import { describeWhen, nextRun, parseWhen, ScheduleError } from "../../schedule/grammar"
import {
  activeRunOwners,
  dropSchedule,
  IN_PROGRESS_GIT_FILES,
  loadSchedules,
  NAME_RE,
  readLease,
  readRuns,
  removeGuardDb,
  saveSchedules,
  SchedulePaths,
  scheduleLock,
  slugName,
  XDG_NAMES,
  type RunRecord,
  type Schedule,
} from "../../schedule/store"
import { HUNG_LOCK_MS, isScheduleRun, STALE_LOCK_MS } from "../../schedule/runner"
import { backendFor, realExec, type Backend } from "../../schedule/backend"

// 10 Dec: same compiled-binary check as hands.ts. A scheduler entry must point at a binary that stays put.
const isCompiled = () => Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN")

export type Git = (dir: string, args: string[]) => { code: number; stdout: string }

export const realGit: Git = (dir, args) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
  return { code: r.status ?? 1, stdout: r.stdout ?? "" }
}

const pad = (n: number) => String(n).padStart(2, "0")
const DAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

function clock(d: Date) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function stamp(ms: number) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock(d)}`
}

/** Local time in plain words: "today at 09:00", "tomorrow at 09:00", "Monday 14 Dec at 09:00". */
function plainTime(d: Date, now: Date) {
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((day(d) - day(now)) / 86_400_000)
  if (diff === 0) return `today at ${clock(d)}`
  if (diff === 1) return `tomorrow at ${clock(d)}`
  return `${DAY[d.getDay()]} ${d.getDate()} ${MONTH[d.getMonth()]} at ${clock(d)}`
}

function duration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h${pad(m % 60)}m`
}

/**
 * 10 Dec: the binary a scheduler entry runs. A package manager's link on PATH (Homebrew, nvm, volta, pnpm) survives
 * upgrades while the versioned file it points to does not, so the link is kept when it leads to this very binary.
 */
export function pickBin(execPath: string, which: string | null | undefined, realpath: (p: string) => string = fs.realpathSync): string {
  if (!which) return execPath
  try {
    return realpath(which) === realpath(execPath) ? which : execPath
  } catch {
    return execPath
  }
}

/** The XDG folders to pin in the OS entry: the four store-related ones that are set to an absolute path. */
export function pinnedXdg(env: Record<string, string | undefined>): Schedule["xdg"] {
  const out: NonNullable<Schedule["xdg"]> = {}
  for (const k of XDG_NAMES) {
    const v = env[k]
    if (v && path.isAbsolute(v) && !/[\x00-\x1f]/.test(v)) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

export function addSchedule(
  input: { prompt: string; at: string; dir: string; name?: string; model?: string; quiet?: boolean },
  deps: {
    backend: Backend
    file?: string
    git: Git
    bin: string | undefined
    path: string
    now(): number
    slug?: typeof slugName
    env?: Record<string, string | undefined>
  },
): { schedule: Schedule; lines: string[] } {
  if (!deps.bin) throw new ScheduleError("praex schedule needs the installed praex binary. Install praex, then run this again.")
  const prompt = input.prompt.trim()
  if (!prompt) throw new ScheduleError("Give the prompt to run, for example praex schedule add \"run the tests\" --at \"weekdays 09:00\".")
  if (/^\/ship(\s|$)/.test(prompt))
    throw new ScheduleError("Scheduled runs stay local for now, so /ship cannot run on a schedule yet.")
  const when = parseWhen(input.at)
  const existing = loadSchedules(deps.file)
  const name = input.name ?? (deps.slug ?? slugName)(prompt, existing.map((s) => s.name))
  if (!NAME_RE.test(name))
    throw new ScheduleError("A schedule name uses 1 to 32 characters: lowercase letters, digits and hyphens, starting with a letter or digit.")
  if (existing.some((s) => s.name === name)) throw new ScheduleError(`A schedule named ${name} already exists. Pick another name or remove it first.`)
  const env = deps.env ?? {}
  const xdg = pinnedXdg(env)

  const top = deps.git(input.dir, ["rev-parse", "--show-toplevel"])
  if (top.code !== 0 || !top.stdout.trim())
    throw new ScheduleError("Scheduled runs need a git repository. Run this inside one.")
  if (deps.git(input.dir, ["rev-parse", "--verify", "HEAD"]).code !== 0)
    throw new ScheduleError("This repository has no commits yet. Make a commit first, then add the schedule.")
  const head = deps.git(input.dir, ["rev-parse", "--abbrev-ref", "HEAD"])
  const branch = head.stdout.trim()
  if (head.code !== 0 || !branch || branch === "HEAD")
    throw new ScheduleError("Check out a branch first. Scheduled runs start from a branch, not a detached commit.")

  const schedule: Schedule = {
    name,
    prompt,
    at: input.at,
    dir: top.stdout.trim(),
    branch,
    ...(input.model ? { model: input.model } : {}),
    quiet: !!input.quiet,
    bin: deps.bin,
    path: deps.path,
    created: deps.now(),
    ...(xdg ? { xdg } : {}),
  }
  // 10 Dec: install first. A stale OS entry for this name (schedule gone, entry left) is overwritten by install.
  deps.backend.install(schedule)
  saveSchedules([...existing, schedule], deps.file)

  const now = new Date(deps.now())
  const lines = [
    `Scheduled ${name}: ${describeWhen(when)}.`,
    `Next run: ${plainTime(nextRun(when, now), now)}.`,
    `Each run works in its own copy of the folder. Results go to local branches named praex/schedule/${name}/<date-time>. Nothing is pushed.`,
    `Remove it with: praex schedule remove ${name}`,
  ]
  const hint = deps.backend.hint()
  if (hint) lines.push(hint)
  // 10 Dec: the OS scheduler does not load the shell profile. Names only, never values.
  const keys = Object.keys(env)
    .filter((k) => k.endsWith("_API_KEY") && env[k])
    .sort()
  if (keys.length)
    lines.push(
      `Scheduled runs do not see keys exported in this shell (${keys.join(", ")}). Sign in with praex login or store keys with praex auth login.`,
    )
  return { schedule, lines }
}

export function removeSchedule(
  name: string,
  deps: {
    backend: Backend
    file?: string
    git: Git
    paths?: { worktrees: string; locks: string }
    /** uninstall: entries with an invalid name are skipped (and dropped from the store) instead of refused */
    onInvalid?: (message: string) => void
  },
): string[] {
  const list = loadSchedules(deps.file, { onInvalid: deps.onInvalid })
  const found = list.find((s) => s.name === name)
  if (!found) throw new ScheduleError(`No schedule named ${name}.`)
  const paths = deps.paths ?? { worktrees: SchedulePaths.worktrees(), locks: SchedulePaths.locks() }
  const lines: string[] = []

  const lock = path.join(paths.locks, `${name}.lock`)
  const guard = scheduleLock(lock)
  try {
    if (!guard) throw new ScheduleError(`Schedule ${name} is running. Wait for it to finish before removing it.`)
    let held: { pid?: unknown; started?: unknown; owner?: unknown } | undefined
    try {
      const data = JSON.parse(fs.readFileSync(lock, "utf8"))
      held = data && typeof data === "object" ? data : undefined
    } catch {}
    const lease = readLease(guard)
    if (!held && lease) held = lease
    else if (held && lease && held.pid === lease.pid && held.started === lease.started && held.owner === undefined) {
      held = { ...held, owner: lease.owner }
    }
    if (held) {
      const now = Date.now()
      const since = typeof held.started === "number" ? held.started : undefined
      const age = since === undefined ? undefined : now - since
      let going = false
      const heldOwner = typeof held.owner === "string" ? held.owner : undefined
      if (heldOwner && activeRunOwners.has(heldOwner)) {
        going = !(age !== undefined && age > HUNG_LOCK_MS)
      } else {
        const pid =
          typeof held.pid === "number" && held.pid !== process.pid && held.pid !== process.ppid ? held.pid : undefined
        if (pid !== undefined && isAlive(pid)) {
          const cmd = cmdline(pid)
          going =
            cmd === undefined
              ? !(age !== undefined && age > STALE_LOCK_MS)
              : isScheduleRun(cmd, name) && !(age !== undefined && age > HUNG_LOCK_MS)
        }
      }
      if (going) throw new ScheduleError(`Schedule ${name} is running. Wait for it to finish before removing it.`)
    }
  } finally {
    guard?.close()
  }

  // A failing OS removal throws: the schedule stays so the person can try again.
  deps.backend.remove(name)

  const worktree = path.join(paths.worktrees, name)
  if (fs.existsSync(worktree)) {
    // Clean up only a verified, idle worktree: no pending edits or untracked files, HEAD saved on a branch, no Git
    // operation in progress. Never fall back to deleting the folder. 12 Dec: ignored files (node_modules, build output)
    // do not block removal; they are rebuilt from the project and keeping them filled disks and blocked uninstall.
    const status = deps.git(worktree, ["--no-optional-locks", "status", "--porcelain", "--ignore-submodules=none"])
    const refs = deps.git(worktree, ["for-each-ref", "--count=1", "--contains=HEAD", "--format=%(refname)", "refs/heads"])
    const gitDir = deps.git(worktree, ["rev-parse", "--absolute-git-dir"])
    const safe =
      fs.lstatSync(worktree).isDirectory() &&
      status.code === 0 &&
      !status.stdout &&
      refs.code === 0 &&
      !!refs.stdout.trim() &&
      gitDir.code === 0 &&
      !!gitDir.stdout.trim() &&
      !fs.existsSync(path.join(gitDir.stdout.trim(), "index.lock")) &&
      !IN_PROGRESS_GIT_FILES.some((file) => fs.existsSync(path.join(gitDir.stdout.trim(), file)))
    if (!safe || deps.git(found.dir, ["worktree", "remove", worktree]).code !== 0)
      lines.push(`Working copy kept at ${worktree}. Inspect it for pending changes, ignored files or detached commits.`)
  }
  fs.rmSync(lock, { force: true })
  removeGuardDb(lock)

  // 10 Dec: only this entry goes; an entry uninstall skipped for its invalid name stays in the file as written.
  dropSchedule(name, deps.file)
  lines.unshift(`Removed schedule ${name}.`)
  lines.push("Result branches and run history are kept.")
  return lines
}

export function listLines(
  list: Schedule[],
  runs: RunRecord[],
  exists: (name: string) => boolean,
  now: Date,
  binExists: (file: string) => boolean = fs.existsSync,
): string[] {
  if (list.length === 0) return ['No schedules. Add one with praex schedule add "<prompt>" --at "weekdays 09:00".']
  const lines: string[] = []
  for (const s of list) {
    let next = "unknown"
    let when = s.at
    try {
      const w = parseWhen(s.at)
      when = describeWhen(w)
      next = plainTime(nextRun(w, now), now)
    } catch {}
    const last = runs.find((r) => r.name === s.name)
    lines.push(
      `${s.name}: ${when}`,
      `  folder: ${s.dir}`,
      `  branch: ${s.branch}`,
      `  next run: ${next}`,
      `  last result: ${last ? `${last.result} (${stamp(last.started)})` : "no runs yet"}`,
    )
    if (!exists(s.name)) lines.push("  timer missing: remove it and add it again")
    if (!binExists(s.bin)) lines.push(`  praex binary not found at ${s.bin}: remove it and add it again`)
  }
  return lines
}

export function runsLines(runs: RunRecord[]): string[] {
  if (runs.length === 0) return ["No runs yet."]
  return runs.map((r) =>
    [
      stamp(r.started),
      r.name,
      r.result,
      duration(r.ended - r.started),
      r.branch ?? (r.result === "no-changes" ? "no changes" : "no branch"),
      `refused ${r.refused}`,
      r.sessionID ?? "no session",
      ...(r.reason ? [r.reason] : []),
    ].join("  "),
  )
}

function realBackend() {
  return backendFor({
    platform: process.platform,
    home: os.homedir(),
    exec: realExec,
    uid: process.getuid?.(),
    logs: SchedulePaths.logs(),
    tmp: os.tmpdir(),
  })
}

/** Uninstall: remove every stored schedule's OS entry and working copy. One line per failure, never stops. */
export function removeAllSchedules(
  print: (line: string) => void,
  deps: { backend?: () => Backend; git?: Git; file?: string; paths?: { worktrees: string; locks: string } } = {},
) {
  let list: Schedule[]
  try {
    // 10 Dec: a hand-edited entry with a bad name is reported and skipped, the others are still removed.
    list = loadSchedules(deps.file, { onInvalid: print })
  } catch (err) {
    print(`Could not read the schedules: ${(err as Error).message}`)
    return false
  }
  if (list.length === 0) return true
  let backend: Backend
  try {
    backend = (deps.backend ?? realBackend)()
  } catch (err) {
    print(`Could not remove the scheduled runs: ${(err as Error).message}`)
    return false
  }
  let complete = true
  for (const s of list) {
    try {
      const quiet = () => {}
      for (const line of removeSchedule(s.name, { backend, git: deps.git ?? realGit, file: deps.file, paths: deps.paths, onInvalid: quiet }))
        if (!line.startsWith("Removed schedule") && !line.startsWith("Result branches")) print(line)
    } catch (err) {
      complete = false
      print(`Could not remove the schedule ${s.name}: ${(err as Error).message}`)
    }
  }
  return complete
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

// 10 Dec: the command line of a live process, so a schedule lock held by a reused pid is told from a running run.
// Windows has no cheap way to read it: undefined, and the runner falls back to the lock's age.
export function cmdline(pid: number, platform: NodeJS.Platform = process.platform): string | undefined {
  try {
    if (platform === "linux") return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim()
    if (platform === "darwin") {
      const r = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 })
      return r.status === 0 ? r.stdout.trim() : undefined
    }
  } catch {}
  return undefined
}

/** One line, exit 1 for a ScheduleError; anything else is a real bug and propagates. */
async function guard(fn: () => void | Promise<void>) {
  try {
    await fn()
  } catch (err) {
    if (err instanceof ScheduleError) {
      console.error(err.message)
      process.exit(1)
    }
    throw err
  }
}

const AddCommand = cmd({
  command: "add <prompt>",
  describe: "run a prompt on a schedule",
  builder: (yargs: Argv) =>
    yargs
      .positional("prompt", { type: "string", describe: "what the agent should do", demandOption: true })
      .option("at", { type: "string", describe: 'when to run, for example "weekdays 09:00" or "every 6h"', demandOption: true })
      .option("name", { type: "string", describe: "name for the schedule (made from the prompt by default)" })
      .option("model", { type: "string", describe: "model to use for the runs" })
      .option("quiet", { type: "boolean", default: false, describe: "no desktop notice when a run ends" }),
  handler: async (args) => {
    await guard(() => {
      const { lines } = addSchedule(
        {
          prompt: String(args.prompt),
          at: String(args.at),
          dir: process.cwd(),
          name: args.name as string | undefined,
          model: args.model as string | undefined,
          quiet: !!args.quiet,
        },
        {
          backend: realBackend(),
          git: realGit,
          bin: isCompiled() ? pickBin(process.execPath, Bun.which("praex")) : undefined,
          path: process.env.PATH ?? "",
          now: Date.now,
          env: process.env,
        },
      )
      for (const line of lines) console.log(line)
    })
  },
})

const ListCommand = cmd({
  command: "list",
  describe: "show schedules and their next runs",
  handler: async () => {
    await guard(() => {
      const list = loadSchedules()
      const backend = list.length ? realBackend() : undefined
      const runs = readRuns({ limit: 1000 })
      for (const line of listLines(list, runs, (n) => backend!.exists(n), new Date())) console.log(line)
    })
  },
})

const RunsCommand = cmd({
  command: "runs [name]",
  describe: "show recent scheduled runs",
  builder: (yargs: Argv) =>
    yargs
      .positional("name", { type: "string", describe: "only this schedule" })
      .option("limit", { type: "number", default: 20, describe: "how many runs to show" }),
  handler: async (args) => {
    await guard(() => {
      for (const line of runsLines(readRuns({ name: args.name as string | undefined, limit: Number(args.limit) || 20 })))
        console.log(line)
    })
  },
})

const RunCommand = cmd({
  command: "run <name>",
  describe: "run a schedule now",
  builder: (yargs: Argv) => yargs.positional("name", { type: "string", describe: "schedule name", demandOption: true }),
  handler: async (args) => {
    let code = 0
    await guard(async () => {
      const name = String(args.name)
      const s = loadSchedules().find((x) => x.name === name)
      if (!s) throw new ScheduleError(`No schedule named ${name}.`)
      const { runSchedule, realSpawnRun } = await import("../../schedule/runner")
      const { notify } = await import("../../schedule/notify")
      const { trusted } = await import("../../config/trust")
      const rec = await runSchedule(s, {
        now: Date.now,
        spawnRun: realSpawnRun,
        notify,
        trusted,
        isAlive,
        cmdline: (pid) => cmdline(pid),
        paths: { runs: SchedulePaths.runs(), locks: SchedulePaths.locks(), worktrees: SchedulePaths.worktrees() },
      })
      for (const line of runsLines([rec])) console.log(line)
      if (rec.result === "failed" || rec.result === "timeout") code = 1
    })
    process.exit(code)
  },
})

const RemoveCommand = cmd({
  command: "remove <name>",
  describe: "remove a schedule and its timer",
  builder: (yargs: Argv) => yargs.positional("name", { type: "string", describe: "schedule name", demandOption: true }),
  handler: async (args) => {
    await guard(() => {
      for (const line of removeSchedule(String(args.name), { backend: realBackend(), git: realGit })) console.log(line)
    })
  },
})

export const ScheduleCommand = cmd({
  command: "schedule",
  describe: "run prompts on a schedule, started by the OS scheduler",
  builder: (yargs: Argv) =>
    yargs
      .command(AddCommand)
      .command(ListCommand)
      .command(RunsCommand)
      .command(RunCommand)
      .command(RemoveCommand)
      .demandCommand(1, "Run praex schedule add, list, runs, run or remove."),
  handler: () => {},
})
