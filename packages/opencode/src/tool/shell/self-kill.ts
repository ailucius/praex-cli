// 12-19: in a long headless run the agent ran `pkill -f "my_bench|v2"` to stop the programs it had started.
// Praex was installed under `.nvm/versions/node/v22.24.0/`, so "v2" matched Praex's own command line too: the
// session got SIGTERM (exit 143) and the run was lost on work the model had otherwise finished. A pattern kill is
// now looked up first: when it would also hit this session, it is not run and the model is told why.
import { spawnSync } from "node:child_process"
import fs from "node:fs"

export type Proc = { pid: number; command: string }

export type Deps = {
  /** This process and its parents. */
  own: () => Proc[]
  /** The process ids `pgrep <args>` selects, or undefined when that cannot be found out. */
  pgrep: (args: string[]) => number[] | undefined
}

const LOOKUP_TIMEOUT_MS = 3_000
const MAX_PARENTS = 32
const MAX_SHOWN_CHARS = 160
// Commands that run the command that follows them.
const WRAPPERS = new Set(["sudo", "command", "exec", "nohup", "doas"])
// "-9", "-KILL", "-SIGTERM", "-SIGRTMIN+3". A pkill option is one letter, a signal name is at least two.
const SIGNAL = /^-(\d+|[A-Z][A-Z0-9+]+)$/
// pkill options that pgrep does not have: echo what was killed, and signal only processes with a handler.
const PKILL_ONLY = new Set(["-e", "--echo", "-H", "--require-handler"])
// killall options that take a value.
const KILLALL_VALUE = new Set(["-s", "--signal", "-u", "--user", "-o", "--older-than", "-y", "--younger-than", "-Z"])

function unquote(text: string) {
  if (text.length < 2) return text
  const first = text[0]
  if ((first === '"' || first === "'") && text[text.length - 1] === first) return text.slice(1, -1)
  return text
}

// A value the shell works out when the command runs: it is not known here.
function unknown(text: string) {
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return false
  return text.includes("$") || text.includes("`")
}

function zero(signal: string) {
  const name = signal.replace(/^-+/, "")
  return name === "0"
}

function pkill(args: string[]): string[][] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--signal") {
      if (zero(args[i + 1] ?? "")) return []
      i++
      continue
    }
    if (arg.startsWith("--signal=")) {
      if (zero(arg.slice("--signal=".length))) return []
      continue
    }
    if (SIGNAL.test(arg)) {
      if (zero(arg)) return []
      continue
    }
    if (PKILL_ONLY.has(arg)) continue
    out.push(arg)
  }
  return out.length > 0 ? [out] : []
}

function killall(args: string[]): string[][] {
  const names: string[] = []
  let regex = false
  let ignoreCase = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (KILLALL_VALUE.has(arg)) {
      if ((arg === "-s" || arg === "--signal") && zero(args[i + 1] ?? "")) return []
      // Another user's processes, or an age limit: not a plain match by name, so it is not checked.
      if (arg !== "-s" && arg !== "--signal") return []
      i++
      continue
    }
    if (SIGNAL.test(arg)) {
      if (zero(arg)) return []
      continue
    }
    if (arg === "-r" || arg === "--regexp") {
      regex = true
      continue
    }
    if (arg === "-I" || arg === "--ignore-case") {
      ignoreCase = true
      continue
    }
    if (arg.startsWith("-")) continue
    names.push(arg)
  }
  return names.map((name) => [...(ignoreCase ? ["-i"] : []), ...(regex ? [] : ["-x"]), name])
}

/**
 * The `pgrep` argument lists that select the same processes as this command would signal. Empty when the command
 * is not a kill by name or pattern, when it only tests for a process (signal 0), or when its arguments are only
 * known to the shell. `pgrep` itself is included only on request: it kills nothing unless something else does.
 */
export function selectors(tokens: readonly string[], opts?: { pgrep?: boolean }): string[][] {
  let start = 0
  while (start < tokens.length && WRAPPERS.has(tokens[start]!)) start++
  const name = tokens[start]
  if (name !== "pkill" && name !== "killall" && !(name === "pgrep" && opts?.pgrep)) return []
  const raw = tokens.slice(start + 1)
  if (raw.some(unknown)) return []
  const args = raw.map(unquote)
  if (name === "pgrep") return args.length > 0 ? [args] : []
  return name === "pkill" ? pkill(args) : killall(args)
}

function kills(tokens: readonly string[]) {
  let start = 0
  while (start < tokens.length && WRAPPERS.has(tokens[start]!)) start++
  if (tokens[start] === "kill") return true
  return tokens[start] === "xargs" && tokens.slice(start + 1).includes("kill")
}

function parentOf(pid: number): Proc & { parent: number } | undefined {
  if (process.platform === "linux") {
    try {
      // "pid (name) state ppid ...": the name may hold spaces and brackets, so read after the last ")".
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim()
      if (!Number.isInteger(parent)) return undefined
      return { pid, parent, command }
    } catch {
      return undefined
    }
  }
  const res = spawnSync("ps", ["-o", "ppid=,args=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: LOOKUP_TIMEOUT_MS,
  })
  if (res.error || res.status !== 0) return undefined
  const match = /^\s*(\d+)\s+(.*)$/s.exec(res.stdout ?? "")
  if (!match) return undefined
  return { pid, parent: Number(match[1]), command: match[2]!.trim() }
}

/**
 * This process and its parents: ending any of them ends the session. Process 1 is left out: inside a container
 * the kernel does not deliver a plain kill to it, and a pattern often matches it by accident.
 */
export function ownProcesses(): Proc[] {
  const out: Proc[] = []
  let pid = process.pid
  for (let i = 0; i < MAX_PARENTS && pid > 1; i++) {
    const info = parentOf(pid)
    if (!info) {
      if (pid === process.pid) out.push({ pid, command: process.argv.join(" ") })
      break
    }
    out.push({ pid: info.pid, command: info.command })
    pid = info.parent
  }
  return out
}

function pgrep(args: string[]): number[] | undefined {
  const res = spawnSync("pgrep", args, { encoding: "utf8", timeout: LOOKUP_TIMEOUT_MS })
  if (res.error) return undefined
  // 0: something matched. 1: nothing did. Anything else: pgrep did not accept the arguments.
  if (res.status === 1) return []
  if (res.status !== 0) return undefined
  return (res.stdout ?? "")
    .split("\n")
    .map((line) => Number.parseInt(line, 10))
    .filter((pid) => Number.isInteger(pid))
}

const real: Deps = { own: ownProcesses, pgrep }

function shown(command: string) {
  return command.length <= MAX_SHOWN_CHARS ? command : `${command.slice(0, MAX_SHOWN_CHARS)}...`
}

/**
 * `commands` are the commands of one shell tool call, each as its words. Returns the text to give the model in
 * place of running the call when one of them would signal this session, or undefined when the call can run.
 */
export function check(commands: readonly (readonly string[])[], deps: Deps = real): string | undefined {
  const killing = commands.some(kills)
  let own: Proc[] | undefined
  for (const tokens of commands) {
    for (const args of selectors(tokens, { pgrep: killing })) {
      const matched = deps.pgrep(args)
      if (!matched || matched.length === 0) continue
      own ??= deps.own()
      const hit = own.filter((item) => matched.includes(item.pid))
      if (hit.length === 0) continue
      const words = tokens.join(" ")
      return [
        `\`${words}\` was not run: it also matches this Praex session's own ${hit.length === 1 ? "process" : "processes"}, so it would have ended the session.`,
        ...hit.map((item) => `- pid ${item.pid}: ${shown(item.command)}`),
        "Nothing was stopped. Match something only the target has (its full script or binary name), or stop the target by process id.",
        `This session's process ids: ${own.map((item) => item.pid).join(", ")}.`,
      ].join("\n")
    }
  }
  return undefined
}
