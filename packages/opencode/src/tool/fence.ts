import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

// The fence (`"sandbox": "auto"`): the sandbox's write limits plus everything needed to run a command without asking.
// Write limits alone are not enough for that. Measured 27 Dec in the plain sandbox: the session bus, the Docker socket,
// the display and every process of the user were reachable, and each of them can start a program outside it.
// So here a command has no network (its localhost is its own), sees only its own processes, and finds no socket that
// another program listens on. Linux only: on macOS the same needs a list of allowed system services, not written yet.
//
// Not covered: a socket another program opens while a command is already running, and files in the project that some
// other tool runs later (an editor task, a direnv file). Auto mode has the second one too.

export type Input = {
  /** A writable folder for build caches: the user's own must not take files from a fenced command. */
  cache: string
}

const NIX = ["/run/current-system", "/run/wrappers", "/run/opengl-driver"]
const HIDDEN = [
  ".azure",
  ".config/gcloud",
  ".config/gh",
  ".config/op",
  ".docker/config.json",
  ".git-credentials",
  ".kube",
  ".local/share/keyrings",
  ".netrc",
  ".npmrc",
  ".password-store",
  ".pypirc",
]

const UNSHARE = ["--unshare-net", "--unshare-pid", "--unshare-ipc"]

let probe: boolean | undefined

/** Whether this machine can build the fence. Some systems ship bwrap but do not let a user start it. */
export function ready(): boolean {
  if (probe !== undefined) return probe
  if (process.platform !== "linux" || !Bun.which("bwrap")) return (probe = false)
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/run", ...UNSHARE, "--", "true"]
  return (probe = spawnSync("bwrap", args, { stdio: "ignore", timeout: 5_000 }).status === 0)
}

/** The paths in /proc/net/unix that a command could connect to. /run is replaced as a whole. */
export function socketPaths(table: string): string[] {
  const found = new Set<string>()
  for (const line of table.split("\n")) {
    const file = line.match(/^\S+: (?:\S+ +){5}\d+ (\/.*)$/)?.[1]
    if (file && !/^\/(run|var\/run|proc)\//.test(file)) found.add(file)
  }
  return Array.from(found)
}

function liveSockets(): string[] {
  try {
    return socketPaths(readFileSync("/proc/net/unix", "utf8")).filter((file) => {
      try {
        return lstatSync(file).isSocket()
      } catch {
        return false
      }
    })
  } catch {
    return []
  }
}

/** Goes before the writable folders, so a project inside one of these stays usable. */
export function before(dataDir: string): string[] {
  return [
    ...UNSHARE,
    "--tmpfs",
    "/run",
    ...NIX.filter((dir) => existsSync(dir)).flatMap((dir) => ["--ro-bind", dir, dir]),
    ...(existsSync(dataDir) ? ["--tmpfs", dataDir] : []),
  ]
}

/** Goes after the writable folders, so nothing in them brings back what is hidden. */
export function after(input: Input, homeDir: string): string[] {
  mkdirSync(input.cache, { recursive: true })
  const args = ["--bind", input.cache, input.cache]
  for (const item of HIDDEN) {
    const target = path.join(homeDir, item)
    if (!existsSync(target)) continue
    args.push(...(statSync(target).isDirectory() ? ["--tmpfs", target] : ["--ro-bind", "/dev/null", target]))
  }
  for (const file of liveSockets()) args.push("--ro-bind", "/dev/null", file)
  args.push("--setenv", "XDG_CACHE_HOME", input.cache, "--setenv", "npm_config_cache", path.join(input.cache, "npm"))
  const browsers = path.join(homeDir, ".cache", "ms-playwright")
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync(browsers))
    args.push("--setenv", "PLAYWRIGHT_BROWSERS_PATH", browsers)
  return args
}

const NETWORK =
  /could not resolve|temporary failure in name resolution|name or service not known|no such host|failed to lookup address|\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN)\b|network is unreachable|(ECONNREFUSED|connection refused|failed to connect).*(127\.0\.0\.1|localhost|::1)|(127\.0\.0\.1|localhost|::1).*(ECONNREFUSED|connection refused)/i
const READONLY = /read-only file system|\bEROFS\b/i

/** The system's own message does not say why, so the model would try the same again. */
export function hint(output: string): string | undefined {
  const again = "If the command needs it, run it again with outside: true."
  if (NETWORK.test(output))
    return `The sandbox has no network, and its localhost is its own: services on this computer do not answer. ${again}`
  if (READONLY.test(output)) return `The sandbox can write only in the project and the temp folder. ${again}`
  return undefined
}

export const PROMPT = `# Sandbox
Commands run in a sandbox, without asking the user. There they can write in the project and the temp folder, and have no network; localhost is private to each command, so start a server and call it in the same command.
A command that needs the network, a service on this computer, or a path outside the project: set \`outside: true\`, and the user may be asked. Do not use it for anything else; if it is refused, work without it. Background commands always run outside.`

/** A session with this rule cannot leave the fence: a run with nobody there to ask. */
export const STAY = { permission: "outside", pattern: "*", action: "deny" as const }

export * as Fence from "./fence"
