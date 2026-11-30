#!/usr/bin/env node
// Smoke test for a packaged desktop app. Plain Node (22 or newer), no dependencies.
//
//   node scripts/smoke.mjs <path to the packaged app's executable>
//
// It starts the app with a temporary home folder and a DevTools port, then checks over the
// DevTools protocol that the app is the Electron major we pin, shows its first screen, has its
// preload API, reached its local sidecar server, and logged no errors. One PASS or FAIL line per
// check; the app is always stopped by PID; the exit code is 1 when any check failed.
//
// The app pins its Electron user-data folder under the OS application-data folder (main/index.ts),
// so only Linux can redirect that one from outside (through HOME). On macOS and Windows the
// temporary home covers the Node side (the sidecar's data and config); CI runners start clean.
//
// SMOKE_ELECTRON_MAJOR overrides the expected Electron major (default: from package.json).
// SMOKE_TIMEOUT_MS overrides how long the app gets to come up (default: 120000).

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// main/renderer-origin.ts: where a packaged build loads its renderer from
const RENDERER_URL = "oc://renderer/"
// pages/layout/sidebar-home.tsx: on the first screen in every language
const FIRST_SCREEN = '[data-component="sidebar-home"]'

const executable = process.argv[2] && resolve(process.argv[2])
if (!executable || !existsSync(executable)) {
  console.log(`FAIL launch: no app executable at ${executable ?? "(no path given)"}`)
  console.log("usage: node scripts/smoke.mjs <path to the packaged app's executable>")
  process.exit(1)
}
if (typeof WebSocket === "undefined") {
  console.log(`FAIL launch: Node ${process.versions.node} has no WebSocket; use Node 22 or newer`)
  process.exit(1)
}

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"))
const expectedMajor = process.env.SMOKE_ELECTRON_MAJOR || pkg.devDependencies.electron.match(/\d+/)[0]
const deadline = Date.now() + Number(process.env.SMOKE_TIMEOUT_MS || 120_000)
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const short = (value, max = 240) => {
  const text = String(value).replace(/\s+/g, " ").trim()
  return text.length > max ? `${text.slice(0, max)}...` : text
}

const results = []
const check = (id, ok, detail) => {
  results.push(ok)
  console.log(`${ok ? "PASS" : "FAIL"} (${id}) ${detail}`)
}

const port = await new Promise((done, fail) => {
  const server = createServer()
  server.once("error", fail)
  server.listen(0, "127.0.0.1", () => {
    const free = server.address().port
    server.close(() => done(free))
  })
})

const home = mkdtempSync(join(tmpdir(), "praex-smoke-"))
const env = { ...process.env, HOME: home }
if (process.platform === "win32") {
  env.USERPROFILE = home
  env.APPDATA = join(home, "AppData", "Roaming")
  env.LOCALAPPDATA = join(home, "AppData", "Local")
  mkdirSync(env.APPDATA, { recursive: true })
  mkdirSync(env.LOCALAPPDATA, { recursive: true })
}
if (process.platform === "linux")
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) delete env[name]

const child = spawn(
  executable,
  [`--remote-debugging-port=${port}`, ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
  { env, stdio: ["ignore", "pipe", "pipe"] },
)
const output = []
const exited = new Promise((done) => {
  child.once("exit", (code, signal) => done({ code, signal }))
  child.once("error", (error) => done({ error }))
})
let gone
void exited.then((state) => (gone = state))
for (const stream of [child.stdout, child.stderr])
  stream.on("data", (chunk) => {
    output.push(...String(chunk).split("\n").filter(Boolean))
    output.splice(0, Math.max(0, output.length - 40))
  })
console.log(`started ${executable} (pid ${child.pid}, DevTools port ${port}, home ${home})`)

// Everything the page reports while we are attached, including what it logged before that:
// Runtime.enable and Log.enable replay the messages and exceptions the page already has.
const events = []
const page = { socket: undefined, id: 0, pending: new Map() }

const getJson = async (path) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`).catch(() => undefined)
  if (!response?.ok) return
  return response.json().catch(() => undefined)
}

const until = async (probe) => {
  while (Date.now() < deadline && !gone) {
    const value = await probe().catch(() => undefined)
    if (value) return value
    await sleep(500)
  }
}

const send = (method, params = {}) =>
  new Promise((done, fail) => {
    if (page.socket?.readyState !== WebSocket.OPEN) return fail(new Error("DevTools socket is closed"))
    const id = ++page.id
    page.pending.set(id, done)
    page.socket.send(JSON.stringify({ id, method, params }))
    setTimeout(() => page.pending.delete(id) && fail(new Error(`${method} timed out`)), 60_000)
  })

const attach = async (url) => {
  const socket = new WebSocket(url)
  await new Promise((done, fail) => {
    socket.onopen = done
    socket.onerror = () => fail(new Error("DevTools socket failed to open"))
  })
  socket.onmessage = (message) => {
    const data = JSON.parse(message.data)
    if (!data.id) {
      events.push(data)
      return
    }
    page.pending.get(data.id)?.(data)
    page.pending.delete(data.id)
  }
  page.socket = socket
  await send("Runtime.enable")
  await send("Log.enable")
}

// Evaluates in the app's window; reattaches when the window reloaded since the last call.
const evaluate = async (expression) => {
  if (page.socket?.readyState !== WebSocket.OPEN) {
    const target = (await getJson("/json/list"))?.find(
      (item) => item.type === "page" && item.url.startsWith(RENDERER_URL),
    )
    if (!target) throw new Error("no renderer page")
    await attach(target.webSocketDebuggerUrl)
  }
  const reply = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
  if (reply.error || reply.result.exceptionDetails) throw new Error("evaluate failed")
  return reply.result.result.value
}

try {
  // (a) the DevTools endpoint answers and reports the Electron major we pin
  const version = await until(() => getJson("/json/version"))
  const agent = version?.["User-Agent"] ?? ""
  check(
    "a",
    agent.includes(`Electron/${expectedMajor}.`),
    version
      ? `expected Electron ${expectedMajor}, User-Agent is "${agent}"`
      : gone
        ? `the app exited before its DevTools port answered (${JSON.stringify(gone)})`
        : "the DevTools port never answered /json/version",
  )

  // (b) a page target on the renderer URL
  const target = await until(async () =>
    (await getJson("/json/list"))?.find((item) => item.type === "page" && item.url.startsWith(RENDERER_URL)),
  )
  check("b", Boolean(target), target ? `page target ${target.url}` : `no page target under ${RENDERER_URL}`)

  // (c) the first screen rendered
  const screen = await until(() =>
    evaluate(`(() => {
      const found = Boolean(document.querySelector(${JSON.stringify(FIRST_SCREEN)}))
      return found && { text: document.body.innerText.length, buttons: document.querySelectorAll("button").length }
    })()`),
  )
  check(
    "c",
    Boolean(screen) && screen.text > 0,
    screen
      ? `first screen rendered: ${FIRST_SCREEN}, ${screen.text} characters of text, ${screen.buttons} buttons`
      : `${FIRST_SCREEN} never appeared; the window shows: "${short(await evaluate("document.body.innerText").catch(() => "(nothing readable)"))}"`,
  )

  // (d) the preload API
  const api = await evaluate(
    `({ type: typeof window.api, methods: window.api ? Object.keys(window.api).length : 0, init: typeof window.api?.awaitInitialization })`,
  ).catch(() => undefined)
  check(
    "d",
    api?.type === "object" && api.init === "function",
    api ? `window.api is ${api.type} with ${api.methods} methods` : "window.api could not be read",
  )

  // (e) the sidecar: the app resolves awaitInitialization() once its local server passed the health
  // check, and the server then answers HTTP. No credentials are read; a 401 is an answer.
  const sidecar = await evaluate(`Promise.race([
    window.api.awaitInitialization().then((data) => data.url),
    new Promise((done) => setTimeout(done, ${Math.max(1000, deadline - Date.now())})),
  ])`).catch(() => undefined)
  const answer = sidecar && (await fetch(`${sidecar}/global/health`).catch(() => undefined))
  check(
    "e",
    Boolean(answer),
    answer
      ? `sidecar ${sidecar} answered HTTP ${answer.status}`
      : sidecar
        ? `sidecar ${sidecar} did not answer`
        : "awaitInitialization() did not resolve: the sidecar never became ready",
  )

  // (f) nothing went wrong in the window. Give late errors a moment to arrive.
  await sleep(2000)
  await evaluate("1").catch(() => undefined)
  const problems = events.flatMap((event) => {
    if (event.method === "Runtime.exceptionThrown")
      return [`uncaught: ${event.params.exceptionDetails.exception?.description ?? event.params.exceptionDetails.text}`]
    if (event.method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(event.params.type))
      return [
        `console.${event.params.type}: ${event.params.args.map((arg) => arg.value ?? arg.description ?? arg.type).join(" ")}`,
      ]
    if (event.method === "Log.entryAdded" && event.params.entry.level === "error")
      return [`log error: ${event.params.entry.text} ${event.params.entry.url ?? ""}`]
    return []
  })
  check(
    "f",
    page.socket !== undefined && problems.length === 0,
    page.socket === undefined
      ? "the window could not be attached, so its console was not read"
      : problems.length === 0
        ? "no uncaught exceptions and no console errors"
        : `${problems.length} uncaught exceptions or console errors`,
  )
  for (const problem of problems.slice(0, 10)) console.log(`     ${short(problem)}`)
} catch (error) {
  check("run", false, `the smoke test itself failed: ${short(error?.stack ?? error, 600)}`)
} finally {
  page.socket?.close()
  if (!gone) {
    child.kill()
    await Promise.race([exited, sleep(10_000)])
    if (!gone) child.kill("SIGKILL")
    await Promise.race([exited, sleep(5_000)])
  }
  console.log(`stopped the app (pid ${child.pid}): ${gone ? JSON.stringify(gone) : "it did not exit"}`)
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  } catch {}
}

const failed = results.filter((ok) => !ok).length
if (failed > 0 && output.length > 0) {
  console.log("last lines the app printed:")
  for (const line of output) console.log(`     ${short(line)}`)
}
console.log(`smoke: ${results.length - failed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
