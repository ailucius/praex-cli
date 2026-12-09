import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Readable, Writable } from "node:stream"
import { connectPipe, type Cdp } from "./cdp"

export const NO_BROWSER =
  "The test browser needs Chrome, Chromium, Edge or Brave. None was found. Install one, or set PRAEX_BROWSER to its path."
export const ROOT =
  "Chrome will not run as root with its sandbox on. Run Praex as a normal user, or set PRAEX_BROWSER_NO_SANDBOX=1 to run it without the sandbox."

const LINUX_NAMES = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"]
const MAC_APPS = [
  "Google Chrome.app/Contents/MacOS/Google Chrome",
  "Chromium.app/Contents/MacOS/Chromium",
  "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "Brave Browser.app/Contents/MacOS/Brave Browser",
]
/** Each browser's place under an install folder. Edge comes with Windows 10 and 11, so one is always there. */
const WINDOWS_APPS = [
  "Google\\Chrome\\Application\\chrome.exe",
  "Chromium\\Application\\chrome.exe",
  "Microsoft\\Edge\\Application\\msedge.exe",
  "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
]
/** The install folders, by their variables: for all users (64-bit, then 32-bit), then for this user. */
const WINDOWS_ROOTS = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
const WINDOWS_NAMES = ["chrome.exe", "chromium.exe", "msedge.exe", "brave.exe"]

/** A variable by name. Windows names are not case sensitive, and a copy of its environment keeps their own spelling (Path, ProgramFiles). */
function envValue(env: Record<string, string | undefined>, name: string, platform: NodeJS.Platform = process.platform) {
  if (platform !== "win32" || env[name] !== undefined) return env[name]
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : env[key]
}

/** Windows' own taskkill, from the system folder the environment names, so a taskkill earlier on PATH is not run. */
function taskkill(env: Record<string, string | undefined>): string {
  const root = envValue(env, "SystemRoot", "win32") ?? envValue(process.env, "SystemRoot", "win32")
  const own = root ? path.win32.join(root, "System32", "taskkill.exe") : undefined
  return own && fs.existsSync(own) ? own : "taskkill"
}

/** PRAEX_BROWSER, then the usual Chrome-family names. Never downloads anything. */
export function findBrowser(opts: {
  env: Record<string, string | undefined>
  platform: NodeJS.Platform
  home: string
  exists(p: string): boolean
  which(name: string): string | undefined
}): string | undefined {
  const own = opts.env.PRAEX_BROWSER
  if (own && opts.exists(own)) return own
  if (opts.platform === "darwin") {
    for (const root of ["/Applications", path.posix.join(opts.home, "Applications")]) {
      for (const app of MAC_APPS) {
        const p = path.posix.join(root, app)
        if (opts.exists(p)) return p
      }
    }
    return undefined
  }
  if (opts.platform === "win32") {
    // Built from the environment, never from a drive letter. A browser before the next one, wherever it is installed:
    // Edge is always there, so going folder by folder would pick it over a Chrome installed for this user only.
    const roots = [...new Set(WINDOWS_ROOTS.map((name) => envValue(opts.env, name, "win32")).filter((v): v is string => !!v))]
    for (const app of WINDOWS_APPS) {
      for (const root of roots) {
        const p = path.win32.join(root, app)
        if (opts.exists(p)) return p
      }
    }
    for (const name of WINDOWS_NAMES) {
      const found = opts.which(name)
      if (found) return found
    }
    return undefined
  }
  for (const name of LINUX_NAMES) {
    const found = opts.which(name)
    if (found) return found
  }
  return undefined
}

function whichIn(env: Record<string, string | undefined>) {
  return (name: string): string | undefined => {
    for (const dir of (envValue(env, "PATH") ?? "").split(path.delimiter)) {
      if (!dir) continue
      const p = path.join(dir, name)
      try {
        if (fs.statSync(p).isFile()) {
          fs.accessSync(p, fs.constants.X_OK)
          return p
        }
      } catch {}
    }
    return undefined
  }
}

/**
 * `exited`: the browser process ended. `close()` closes it as Chrome closes itself and resolves once its helper processes
 * have ended too, since one can outlive it and still write into the profile. It kills them only when they have not ended
 * on their own after a wait. `kill()` kills the browser and its helpers at once, for when Praex exits. `removeSocket()`
 * removes the browser's single-instance socket folder, which a killed browser leaves in the temp folder.
 */
export type Launched = {
  cdp: Cdp
  pid: number
  exited: Promise<void>
  close(): Promise<void>
  kill(): void
  removeSocket(): void
}

/**
 * A first start on a fresh Windows machine took more than 10 s (seen on a CI runner). Below a browser call's own 30 s
 * limit, so a start that fails reaches the user as this error and not as a timeout.
 */
const START_TIMEOUT_MS = 25_000
/**
 * How long a close waits for the browser and its helpers to end on their own. The browser waits for its network service
 * to write the cookie store; under load that takes seconds, and killing either sooner loses the cookies. Chrome itself
 * stops waiting for it after about 10 s, so this waits longer than that.
 */
const CLOSE_WAIT_MS = 15_000
/** How long the pipe may still deliver what the browser wrote before it ended. */
const PIPE_AFTER_EXIT_MS = 1_000
/** After its helpers were killed: long enough for them to end. */
const KILLED_WAIT_MS = 500

export async function launch(opts: {
  profileDir: string
  extraArgs?: string[]
  env?: Record<string, string | undefined>
  uid?: () => number | undefined
}): Promise<Launched> {
  const env = opts.env ?? process.env
  const binary = findBrowser({
    env,
    platform: process.platform,
    home: os.homedir(),
    exists: fs.existsSync,
    which: whichIn(env),
  })
  if (!binary) throw new Error(NO_BROWSER)
  const noSandbox = env.PRAEX_BROWSER_NO_SANDBOX === "1"
  const uid = opts.uid ?? (() => process.getuid?.())
  if (uid() === 0 && !noSandbox) throw new Error(ROOT)

  const args = [
    "--headless=new",
    "--remote-debugging-pipe",
    `--user-data-dir=${opts.profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,800",
    ...(noSandbox ? ["--no-sandbox"] : []),
    ...(opts.extraArgs ?? []),
    "about:blank",
  ]
  // In its own process group (not on Windows), which its helper processes share: they can be waited for and killed
  // with it. It also no longer gets the terminal's signals, which Praex handles. It still ends when Praex does: its pipe closes.
  const grouped = process.platform !== "win32"
  const child = spawn(binary, args, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], detached: grouped })
  const pid = child.pid
  let exitReason: string | undefined
  /** Set once the browser process has ended: its id is free then and may name another process. */
  let ended = false
  const exited = new Promise<void>((resolve) => {
    child.once("exit", (code, signal) => {
      ended = true
      exitReason = signal ? `it exited on signal ${signal}` : `it exited with code ${code}`
      resolve()
    })
    child.once("error", (err) => {
      ended = true
      exitReason = err.message
      resolve()
    })
  })
  if (!pid) {
    await exited
    throw new Error(`Could not start the test browser: ${exitReason ?? "it did not start"}.`)
  }
  const cdp = connectPipe(child.stdio[3] as Writable, child.stdio[4] as Readable)
  // Once the browser has ended, nothing more comes on its pipe. On Windows the pipe did not report its end for minutes
  // after the browser was killed (seen on a CI runner), and calls waited on it all that time; they fail now, after a
  // moment for what the browser wrote last.
  void exited.then(() => setTimeout(() => cdp.close(), PIPE_AFTER_EXIT_MS).unref?.())

  /** True while a process of the group runs: the browser or one of its helpers. The group's id stays ours until then. */
  const groupRuns = () => {
    if (!grouped) return false
    try {
      process.kill(-pid, 0)
      return true
    } catch {
      return false
    }
  }
  /** The browser alone, by its own id while that is still ours. Its helpers then end on their own. */
  const killBrowser = () => {
    if (ended) return
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
  /**
   * Windows has no process groups: while the browser runs, its helpers are found as its child processes and ended with
   * it, at once, before this returns.
   */
  const killTree = () => {
    if (grouped || ended) return
    try {
      spawnSync(taskkill(env), ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true, timeout: 5_000 })
    } catch {}
  }
  /** Kills the group, then the browser by its own id (it ends even without a group). Only ids still ours are signalled. */
  const kill = () => {
    if (groupRuns()) {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {}
    }
    killTree()
    killBrowser()
  }
  const waitExit = (ms: number) =>
    Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref?.())])
  const waitHelpers = async (ms: number) => {
    const end = Date.now() + ms
    while (groupRuns()) {
      if (Date.now() > end) return false
      await new Promise((r) => setTimeout(r, 25))
    }
    return true
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const failure = await Promise.race([
    cdp.send("Browser.getVersion").then(() => undefined, (e: Error) => e.message),
    exited.then(() => exitReason ?? "it exited"),
    new Promise<string>((r) => {
      timer = setTimeout(() => r("it did not answer within 25 seconds"), START_TIMEOUT_MS)
    }),
  ])
  clearTimeout(timer)
  if (failure !== undefined) {
    kill()
    cdp.close()
    const reason = exitReason ?? failure
    throw new Error(`Could not start the test browser: ${reason}.`)
  }

  // Read now, while it runs: as it closes, the browser removes the profile's link before the folder itself.
  const socketDir = singletonDir(opts.profileDir)
  const removeSocket = () => {
    if (!socketDir) return
    try {
      if (fs.readdirSync(socketDir).some((name) => name !== "SingletonSocket" && name !== "SingletonCookie")) return
      fs.rmSync(socketDir, { recursive: true, force: true })
    } catch {}
  }

  return {
    cdp,
    pid,
    exited,
    async close() {
      // One deadline for the browser and its helpers: the browser waits for its network service as it shuts down.
      const deadline = Date.now() + CLOSE_WAIT_MS
      const left = () => Math.max(0, deadline - Date.now())
      cdp.send("Browser.close").catch(() => {})
      if (!(await waitExit(left()))) {
        killBrowser()
        await exited
      }
      if (!(await waitHelpers(left()))) {
        kill() // the last resort: a helper that did not end on its own
        await waitHelpers(KILLED_WAIT_MS)
      }
      removeSocket()
      cdp.close()
    },
    kill,
    removeSocket,
  }
}

/**
 * The folder a Chrome-family browser keeps its single-instance socket in (named by the profile's SingletonSocket link).
 * It removes it when it closes; a killed one leaves it in the temp folder. Only a folder directly in the temp folder, and
 * removeSocket() removes it only while it holds nothing but the socket and its cookie.
 */
function singletonDir(profileDir: string): string | undefined {
  try {
    const dir = path.resolve(profileDir, path.dirname(fs.readlinkSync(path.join(profileDir, "SingletonSocket"))))
    return path.dirname(dir) === path.resolve(os.tmpdir()) ? dir : undefined
  } catch {
    return undefined
  }
}

const PREFIX = "praex-test-browser-"

export function makeProfileDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${PREFIX}${process.pid}-`))
}

/** Removes profile dirs left by Praex processes that are no longer running. Never this process's own. */
export function sweepProfiles(): void {
  let names: string[]
  try {
    names = fs.readdirSync(os.tmpdir())
  } catch {
    return
  }
  for (const name of names) {
    const m = new RegExp(`^${PREFIX}(\\d+)-`).exec(name)
    if (!m) continue
    const pid = Number(m[1])
    if (pid === process.pid) continue
    try {
      process.kill(pid, 0)
      continue
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") continue
    }
    const full = path.join(os.tmpdir(), name)
    try {
      const st = fs.lstatSync(full)
      if (st.isSymbolicLink() || !st.isDirectory()) continue
      const me = process.getuid?.()
      if (me !== undefined && st.uid !== me) continue
      fs.rmSync(full, { recursive: true, force: true })
    } catch {}
  }
}
