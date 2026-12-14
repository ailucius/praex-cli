// 10-28 (founder: "other tool calling and other things we are missing"): Claude Code can start a dev server or a long
// build in the background and keep working; Praex could not, every command held the turn until it ended or timed out.
// background=true starts the command detached, sends its output to a log file and returns at once. When the command
// exits on its own the session gets a message with the exit code and the last lines of output (a command stopped with
// a signal, usually by the agent itself, is not reported). Commands still running when Praex exits are stopped.
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { Shell } from "@opencode-ai/core/shell"
import { TRUNCATION_DIR } from "../truncation-dir"
import { ToolID } from "../schema"
import { Sandbox } from "../sandbox"
import * as Oom from "./oom"

// stopped: ended by stop() (the cancel tool); like a signal exit, the caller does not report it
export type Exit = { code: number | null; signal: NodeJS.Signals | null; tail: string; stopped?: boolean }

// 6 Dec: owner = the session that started the command, so the cancel tool stops only that session's commands
type Running = { child: ChildProcess; owner?: string; stopped?: boolean; command?: string; log?: string }
const running = new Map<number, Running>()
let hooked = false

// The tool-output folder: reading it needs no approval (agent.ts allows Truncate.GLOB) and old files are cleaned up there.
export const logDir = () => TRUNCATION_DIR

// The last lines of a log, read from its end so a huge log costs no more than maxBytes.
export function tail(file: string, lines = 20, maxBytes = 8000): string {
  let fd: number | undefined
  try {
    const size = fs.statSync(file).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    fd = fs.openSync(file, "r")
    fs.readSync(fd, buf, 0, buf.length, start)
    const text = buf.toString("utf8")
    // a cut at the start can split a line: drop the partial first line
    const all = (start > 0 ? text.slice(text.indexOf("\n") + 1) : text).replace(/\s+$/, "").split("\n")
    return all.slice(-lines).join("\n")
  } catch {
    return ""
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

// How to stop it: on POSIX the command leads its own process group, so the group signal also stops what it started
// (npm run dev -> node -> vite).
export const stopHint = (pid: number) =>
  process.platform === "win32" ? `taskkill /PID ${pid} /T /F` : `kill -- -${pid}`

function kill(pid: number, child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  try {
    if (process.platform === "win32") child.kill()
    else process.kill(-pid, signal)
  } catch {}
}

export function stopAll() {
  for (const [pid, entry] of running) kill(pid, entry.child)
  running.clear()
}

// 6 Dec (cancel tool): stop one command, only if `owner` started it and it still runs. Its exit is marked stopped.
// SIGTERM first; a command that ignores it gets SIGKILL after graceMs, or at once when it is stopped again, so
// "Cancelled" stays true.
export function stop(pid: number, owner: string, graceMs = 3000): boolean {
  const entry = running.get(pid)
  if (!entry || entry.owner !== owner) return false
  // it already exited and the exit event is on its way: let it report like any exit
  if (entry.child.exitCode !== null || entry.child.signalCode !== null) return false
  if (entry.stopped) {
    kill(pid, entry.child, "SIGKILL")
    return true
  }
  entry.stopped = true
  // Windows: child.kill() stops only the shell; taskkill /T /F takes what it started too (the stop hint's command)
  if (process.platform === "win32") {
    const r = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
    if (r.status === 0) return true
  }
  kill(pid, entry.child)
  setTimeout(() => {
    if (running.get(pid) === entry) kill(pid, entry.child, "SIGKILL")
  }, graceMs).unref()
  return true
}

// Stop every command `owner` started: used when a subagent is cancelled, so its commands do not outlive it.
export function stopOwned(owner: string): number {
  let count = 0
  for (const [pid, entry] of running) if (entry.owner === owner && stop(pid, owner)) count++
  return count
}

export const runningCount = () => running.size

// 6 Dec: the commands a session started that are still running, for its compaction checkpoints (CheckpointLists)
export function listOwned(owner: string): { pid: number; command: string; log: string }[] {
  const out: { pid: number; command: string; log: string }[] = []
  for (const [pid, entry] of running)
    if (entry.owner === owner && !entry.stopped && entry.child.exitCode === null && entry.child.signalCode === null)
      out.push({ pid, command: entry.command ?? "", log: entry.log ?? "" })
  return out
}

export function start(input: {
  shell: string
  command: string
  cwd: string
  env: NodeJS.ProcessEnv
  owner?: string
  sandbox?: { enabled: boolean; workspace: string; extraWritable?: readonly string[] }
  onExit: (exit: Exit) => void
}): { pid: number; log: string; sandboxed: boolean; warning?: string } {
  fs.mkdirSync(logDir(), { recursive: true })
  const log = path.join(logDir(), ToolID.ascending())
  const fd = fs.openSync(log, "a")
  const win = process.platform === "win32"
  let child: ChildProcess
  let sandboxed = false
  let warning: string | undefined
  try {
    const options: SpawnOptions = { cwd: input.cwd, env: input.env, stdio: ["ignore", fd, fd], windowsHide: true }
    if (win && Shell.ps(input.shell)) {
      if (input.sandbox?.enabled) {
        warning =
          "OS shell sandbox enabled but unavailable (OS shell sandbox is not supported on win32); falling back to direct shell execution."
      }
      child = spawn(input.shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", input.command], options)
    } else {
      const wrappedCommand = Oom.wrap(input.shell, input.command)
      if (input.sandbox?.enabled) {
        const wrapped = Sandbox.wrapCommand({
          shell: input.shell,
          command: wrappedCommand,
          cwd: input.cwd,
          workspace: input.sandbox.workspace,
          extraWritable: input.sandbox.extraWritable ?? [logDir()],
        })
        if (wrapped.sandboxed) {
          sandboxed = true
          child = spawn(wrapped.command, wrapped.args, { ...options, detached: !win })
        } else {
          warning = wrapped.warning
          child = spawn(wrappedCommand, { ...options, shell: input.shell, detached: !win })
        }
      } else {
        child = spawn(wrappedCommand, { ...options, shell: input.shell, detached: !win })
      }
    }
  } finally {
    fs.closeSync(fd)
  }
  // a failed spawn reports through "error" after this returns; without a listener that would crash the process
  child.once("error", () => {
    if (child.pid) running.delete(child.pid)
  })
  const pid = child.pid
  if (!pid) throw new Error(`Could not start the command in the background (${input.shell})`)
  const entry: Running = { child, owner: input.owner, command: input.command, log }
  running.set(pid, entry)
  if (!hooked) {
    hooked = true
    process.once("exit", stopAll)
  }
  child.once("exit", (code, signal) => {
    running.delete(pid)
    input.onExit({ code, signal, tail: tail(log), ...(entry.stopped ? { stopped: true } : {}) })
  })
  child.unref()
  return { pid, log, sandboxed, ...(warning ? { warning } : {}) }
}
