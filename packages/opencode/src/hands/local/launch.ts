import { spawn } from "node:child_process"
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
    for (const root of ["/Applications", path.join(opts.home, "Applications")]) {
      for (const app of MAC_APPS) {
        const p = path.join(root, app)
        if (opts.exists(p)) return p
      }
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
    for (const dir of (env.PATH ?? "").split(path.delimiter)) {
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
 * `exited`: the browser process ended. `close()` resolves once its helper processes have ended too, since one can outlive
 * it and still write into the profile. `kill()` kills the browser and its helpers, at once.
 */
export type Launched = { cdp: Cdp; pid: number; exited: Promise<void>; close(): Promise<void>; kill(): void }

const START_TIMEOUT_MS = 10_000
const CLOSE_WAIT_MS = 3_000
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
  /** Kills the group, then the browser by its own id (it ends even without a group). Only ids still ours are signalled. */
  const kill = () => {
    if (groupRuns()) {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {}
    }
    if (!ended) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {}
    }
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
      timer = setTimeout(() => r("it did not answer within 10 seconds"), START_TIMEOUT_MS)
    }),
  ])
  clearTimeout(timer)
  if (failure !== undefined) {
    kill()
    cdp.close()
    const reason = exitReason ?? failure
    throw new Error(`Could not start the test browser: ${reason}.`)
  }

  return {
    cdp,
    pid,
    exited,
    async close() {
      try {
        await Promise.race([cdp.send("Browser.close"), new Promise((r) => setTimeout(r, CLOSE_WAIT_MS))])
      } catch {}
      if (!(await waitExit(CLOSE_WAIT_MS))) {
        kill()
        await exited
      }
      if (!(await waitHelpers(CLOSE_WAIT_MS))) {
        kill()
        await waitHelpers(KILLED_WAIT_MS)
      }
      cdp.close()
    },
    kill,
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
