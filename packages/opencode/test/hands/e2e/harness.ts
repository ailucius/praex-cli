import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { HandsClient } from "../../../src/hands/client"
import { EXTENSION_IDS, HOST_NAME } from "../../../src/hands/install"
import { NetworkGuard } from "../../lib/network-guard"
import { startSite, type Site } from "./site"

const repo = path.resolve(import.meta.dir, "../../../../..")
const extensionDir = path.join(repo, "packages/hands-extension")
const dist = path.join(extensionDir, "dist")
const entry = path.join(repo, "packages/opencode/src/index.ts")

/** PRAEX_HANDS_CHROME, else the newest Chrome for Testing in the Playwright cache. Never another Chrome. */
export function chromeBinary(): string | undefined {
  const env = process.env.PRAEX_HANDS_CHROME
  if (env) return fs.existsSync(env) ? env : undefined
  const windows = process.platform === "win32"
  const cache = windows
    ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "ms-playwright")
    : path.join(os.homedir(), ".cache/ms-playwright")
  if (!fs.existsSync(cache)) return undefined
  const found = fs
    .readdirSync(cache)
    .map((name) => ({ name, n: /^chromium-(\d+)$/.exec(name)?.[1] }))
    .filter((x): x is { name: string; n: string } => !!x.n)
    .sort((x, y) => Number(y.n) - Number(x.n))
    .map((x) => path.join(cache, x.name, windows ? "chrome-win64/chrome.exe" : "chrome-linux64/chrome"))
    .find((p) => fs.existsSync(p))
  return found
}

/** False on Windows: tests that need POSIX signals, process groups, permissions or Chrome's socket link skip there. */
export const POSIX = process.platform !== "win32"

/** A running process: its id, its parent's id, and its command line (on Linux with NUL between the arguments). */
export type Proc = { pid: number; ppid: number; cmd: string }

/**
 * The processes running now, zombies left out. Linux reads /proc. Windows asks Win32_Process through PowerShell, which
 * takes about a second; the script goes encoded, so no quoting of the command line can change it.
 */
export function processes(): Proc[] {
  if (process.platform === "win32") {
    const script =
      "$t = [char]9; Get-CimInstance Win32_Process | ForEach-Object { [string]$_.ProcessId + $t + [string]$_.ParentProcessId + $t + [string]$_.CommandLine }"
    const r = spawnSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
    )
    if (r.status !== 0) throw new Error(`Listing the processes failed (${r.status}): ${r.stderr}`)
    return r.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [pid, ppid, ...cmd] = line.split("\t")
        return { pid: Number(pid), ppid: Number(ppid), cmd: cmd.join("\t") }
      })
  }
  const out: Proc[] = []
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8")
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ") // state ppid pgrp ...
      if (rest[0] === "Z") continue
      out.push({ pid: Number(name), ppid: Number(rest[1]), cmd: fs.readFileSync(`/proc/${name}/cmdline`, "utf8") })
    } catch {}
  }
  return out
}

/** The ids of the running processes whose command line names `needle`. */
export function processesWith(needle: string): number[] {
  return processes()
    .filter((p) => p.cmd.includes(needle))
    .map((p) => p.pid)
}

/** True while `pid` runs (on Linux a stopped process included, a zombie not). */
export function alive(pid: number): boolean {
  if (process.platform === "win32") {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z"
  } catch {
    return false
  }
}

/** True while any live (non-zombie) process belongs to the process group. */
export function groupAlive(pgid: number): boolean {
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8")
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ") // state ppid pgrp ...
      if (rest[0] !== "Z" && Number(rest[2]) === pgid) return true
    } catch {}
  }
  return false
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** The methods that read from or act on a page. Each names the site the caller saw in the tab, as `origin`. */
const PAGE_METHODS = new Set(["read", "scroll", "screenshot", "inspect", "click", "type", "key"])

/**
 * Adds `origin` to a page request the way the tool layer does: from the tab's address in tabs.list. For tests that drive
 * the extension directly and are not about that check. A request that already has one, or a tab the session does not
 * list, is left as it is.
 */
export async function withSite(client: HandsClient, session: string, method: string, params: Record<string, unknown>) {
  if (!PAGE_METHODS.has(method) || "origin" in params || typeof params.tabId !== "number") return params
  const tabs = await client
    .call<{ tabs: { tabId: number; url: string }[] }>(session, "tabs.list", {}, { timeoutMs: 10_000 })
    .then((r) => r.tabs, () => [])
  const url = tabs.find((t) => t.tabId === params.tabId)?.url
  if (!url) return params
  try {
    return { ...params, origin: new URL(url).origin }
  } catch {
    return params
  }
}

async function until<T>(what: string, ms: number, fn: () => T | undefined | Promise<T | undefined>, fail: () => string): Promise<T> {
  const end = Date.now() + ms
  while (true) {
    const value = await fn()
    if (value !== undefined) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.\n${fail()}`)
    await sleep(100)
  }
}

export type Popup = { evaluate(expression: string): Promise<any>; close(): Promise<void> }

export type Browser = {
  client: HandsClient
  site: { a: URL; b: URL }
  evalInWorker(expression: string): Promise<unknown>
  /** Opens the extension's popup.html as a page. `init` runs before the page's own scripts. Close it when done. */
  openPopup(init?: string): Promise<Popup>
  /** Navigates a tab the way the address bar does (Sec-Fetch-Site: none), through the test's own debugger connection. */
  navigateAsUser(tabId: number, url: string): Promise<void>
  stop(): Promise<void>
  info: { pgid: number; socket: string; userDataDir: string; extensionId: string; socketGoneAfterStop?: boolean }
}

export async function startBrowser(opts: { headless?: boolean; hostRules?: string } = {}): Promise<Browser> {
  const chrome = chromeBinary()
  if (!chrome) throw new Error("No Chrome for Testing found. Set PRAEX_HANDS_CHROME.")
  const extensionId = EXTENSION_IDS[0]

  const built = spawnSync(process.execPath, ["run", "script/build.ts"], { cwd: extensionDir, encoding: "utf8" })
  if (built.status !== 0) throw new Error(`Extension build failed:\n${built.stdout}${built.stderr}`)

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "praex-hands-profile-"))
  const socketDir = fs.mkdtempSync(path.join(os.tmpdir(), "praex-hands-sock-"))
  fs.chmodSync(socketDir, 0o700)
  const socket = path.join(socketDir, "hands.sock")
  const log = path.join(userDataDir, "chrome.log")

  const hosts = path.join(userDataDir, "NativeMessagingHosts")
  fs.mkdirSync(hosts, { recursive: true })
  const launcher = path.join(hosts, "praex-hands-host.sh")
  const quote = (s: string) => `"${s.replace(/(["\\$`])/g, "\\$1")}"`
  // Chrome starts this host, so the guard preload and the parent's log path are written into the launcher
  // instead of relying on what Chrome passes through.
  const guardLog = process.env[NetworkGuard.logEnv]
  fs.writeFileSync(
    launcher,
    `#!/bin/sh\nexport PRAEX_HANDS_SOCKET=${quote(socket)}\n` +
      (guardLog ? `export ${NetworkGuard.logEnv}=${quote(guardLog)}\n` : "") +
      `exec ${[process.execPath, ...NetworkGuard.bunArgs(entry)].map(quote).join(" ")} hands host "$@"\n`,
    { mode: 0o755 },
  )
  fs.chmodSync(launcher, 0o755)
  fs.writeFileSync(
    path.join(hosts, `${HOST_NAME}.json`),
    JSON.stringify({
      name: HOST_NAME,
      description: "Praex browser control",
      path: launcher,
      type: "stdio",
      allowed_origins: [`chrome-extension://${extensionId}/`],
    }),
  )

  const site: Site = startSite()
  const logFd = fs.openSync(log, "w")
  const args = [
    `--user-data-dir=${userDataDir}`,
    `--load-extension=${dist}`,
    `--disable-extensions-except=${dist}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    ...(opts.headless === false ? [] : ["--headless=new"]),
    ...(opts.hostRules ? [`--host-resolver-rules=${opts.hostRules}`] : []),
    site.a.href,
  ]
  const child = spawn(chrome, args, { detached: true, stdio: ["ignore", logFd, logFd] })
  fs.closeSync(logFd)
  child.unref()
  const pgid = child.pid!
  const tail = () => {
    try {
      return `Chrome log tail:\n${fs.readFileSync(log, "utf8").split("\n").slice(-30).join("\n")}`
    } catch {
      return "No Chrome log."
    }
  }

  let client: HandsClient | undefined
  let stopped: Promise<void> | undefined
  const info: Browser["info"] = { pgid, socket, userDataDir, extensionId }

  const stop = () =>
    (stopped ??= (async () => {
      client?.close()
      site.stop()
      try {
        process.kill(-pgid, "SIGTERM")
      } catch {}
      const end = Date.now() + 3000
      while (groupAlive(pgid) && Date.now() < end) await sleep(100)
      if (groupAlive(pgid)) {
        try {
          process.kill(-pgid, "SIGKILL")
        } catch {}
        while (groupAlive(pgid)) await sleep(100)
      }
      info.socketGoneAfterStop = !fs.existsSync(socket)
      fs.rmSync(userDataDir, { recursive: true, force: true })
      fs.rmSync(socketDir, { recursive: true, force: true })
    })())

  try {
    await until("the host socket", 15_000, () => (fs.existsSync(socket) ? true : undefined), tail)
    client = await until(
      "the extension to answer hello",
      15_000,
      () => HandsClient.connect({ socket, timeoutMs: 3000 }).catch(() => undefined),
      tail,
    )
  } catch (error) {
    await stop()
    throw error
  }

  async function evalInWorker(expression: string): Promise<unknown> {
    const port = fs.readFileSync(path.join(userDataDir, "DevToolsActivePort"), "utf8").split("\n")[0].trim()
    const target = await until(
      "the extension service worker target",
      10_000,
      async () => {
        try {
          const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
            type: string
            url: string
            webSocketDebuggerUrl: string
          }[]
          return list.find((t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${extensionId}/`))
        } catch {
          return undefined
        }
      },
      tail,
    )
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    try {
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve()
        ws.onerror = () => reject(new Error("Could not open the service worker debugger socket."))
      })
      const reply = await new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Runtime.evaluate timed out.")), 15_000)
        ws.onmessage = (e) => {
          const msg = JSON.parse(String(e.data))
          if (msg.id !== 1) return
          clearTimeout(timer)
          resolve(msg)
        }
        ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }))
      })
      if (reply.error) throw new Error(`Runtime.evaluate failed: ${JSON.stringify(reply.error)}`)
      if (reply.result.exceptionDetails) {
        const d = reply.result.exceptionDetails
        throw new Error(`Worker evaluation threw: ${d.exception?.description ?? d.text}`)
      }
      return reply.result.result.value
    } finally {
      ws.close()
    }
  }

  async function openPopup(init?: string): Promise<Popup> {
    const port = fs.readFileSync(path.join(userDataDir, "DevToolsActivePort"), "utf8").split("\n")[0].trim()
    const target = (await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json()) as {
      id: string
      webSocketDebuggerUrl: string
    }
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve()
      ws.onerror = () => reject(new Error("Could not open the popup page's debugger socket."))
    })
    let id = 0
    const pending = new Map<number, (v: any) => void>()
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data))
      const done = pending.get(msg.id)
      if (typeof done === "function") done(msg)
    }
    const cdp = (method: string, params: object = {}) =>
      new Promise<any>((resolve) => {
        pending.set(++id, resolve)
        ws.send(JSON.stringify({ id, method, params }))
      })
    const evaluate = async (expression: string) =>
      (await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.result.value
    await cdp("Page.enable")
    if (init) await cdp("Page.addScriptToEvaluateOnNewDocument", { source: init })
    await cdp("Emulation.setDeviceMetricsOverride", { width: 360, height: 700, deviceScaleFactor: 1, mobile: false })
    await cdp("Page.navigate", { url: `chrome-extension://${extensionId}/popup.html` })
    // The page is ready once its script has drawn the version.
    for (let i = 0; i < 50 && (await evaluate("document.getElementById('version')?.textContent || ''")) === ""; i++) await sleep(100)
    return {
      evaluate,
      async close() {
        ws.close()
        await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`).catch(() => {})
      },
    }
  }

  async function navigateAsUser(tabId: number, url: string): Promise<void> {
    const port = fs.readFileSync(path.join(userDataDir, "DevToolsActivePort"), "utf8").split("\n")[0].trim()
    const id = (await evalInWorker(`chrome.debugger.getTargets().then((t) => t.find((x) => x.tabId === ${Number(tabId)})?.id ?? null)`)) as string | null
    if (!id) throw new Error(`No debugger target for tab ${tabId}.`)
    // The port comes from our own profile directory and the id from the browser; accept only their plain shapes
    // so the address stays a local DevTools page address.
    if (!/^\d{1,5}$/.test(port) || !/^[A-Za-z0-9-]+$/.test(id)) throw new Error(`Unexpected debugger target for tab ${tabId}.`)
    const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${id}`)
    try {
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve()
        ws.onerror = () => reject(new Error("Could not open the tab's debugger socket."))
      })
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Page.navigate timed out.")), 15_000)
        ws.onmessage = (e) => {
          if (JSON.parse(String(e.data)).id !== 1) return
          clearTimeout(timer)
          resolve()
        }
        ws.send(JSON.stringify({ id: 1, method: "Page.navigate", params: { url } }))
      })
    } finally {
      ws.close()
    }
  }

  return { client: client!, site: { a: site.a, b: site.b }, evalInWorker, openPopup, navigateAsUser, stop, info }
}
