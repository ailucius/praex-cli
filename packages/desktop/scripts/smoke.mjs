#!/usr/bin/env node
// Smoke test for a packaged desktop app. Plain Node (22 or newer), no dependencies.
//
//   node scripts/smoke.mjs <path to the packaged app's executable>
//
// It starts the app with a DevTools port and checks over the DevTools protocol that the app is the
// Electron major we pin, shows its first screen, has its preload API, reached its local sidecar
// server, and logged no errors. One PASS or FAIL line per check, exit code 1 when any failed.
//
// It cannot hang: every request has its own timeout, the app gets SMOKE_TIMEOUT_MS to come up, and
// a hard deadline (SMOKE_HARD_TIMEOUT_MS) ends the run whatever it is waiting on. The app is always
// stopped together with its process tree. When a check fails it prints what DevTools lists, the
// last lines the app wrote, the tail of the app's log files and, on macOS, where the app's main
// thread is. Lines that look like credentials are masked; the environment is never printed.
//
// Linux gets a temporary home, so the app starts from nothing. On macOS and Windows the app pins
// its user-data folder under the OS application-data folder (main/index.ts) and nothing from
// outside can move it, so there the app runs as the current user: CI runners start clean; on your
// own machine quit Praex first.
//
// SMOKE_ELECTRON_MAJOR   expected Electron major (default: from package.json)
// SMOKE_TIMEOUT_MS       how long the app gets to come up (default 120000)
// SMOKE_HARD_TIMEOUT_MS  hard deadline for the whole run (default 240000)
// SMOKE_SCREENSHOT       macOS: where to save a screenshot of the screen when a check fails
// SMOKE_SHOW_OUTPUT      "1": print what the app wrote even when every check passed

import { execFile, execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// main/renderer-origin.ts: where a packaged build loads its renderer from
const RENDERER_URL = "oc://renderer/"
// pages/layout/sidebar-home.tsx: on the first screen in every language
const FIRST_SCREEN = '[data-component="sidebar-home"]'
const CHECKS = ["a", "b", "c", "d", "e", "f"]
// one DevTools or sidecar request; the app answers these in milliseconds when it is healthy
const REQUEST_MS = 5_000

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
const started = Date.now()
const deadline = started + Number(process.env.SMOKE_TIMEOUT_MS || 120_000)
const hardMs = Number(process.env.SMOKE_HARD_TIMEOUT_MS || 240_000)
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const short = (value, max = 240) => {
  const text = String(value).replace(/\s+/g, " ").trim()
  return text.length > max ? `${text.slice(0, max)}...` : text
}
const redact = (line) =>
  String(line)
    .replace(
      /((?:pass(?:word)?|token|secret|authorization|api[_-]?key|cookie)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
      "$1[masked]",
    )
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{8,}/g, "$1 [masked]")

const results = new Map()
let finishing
const report = (id, ok, detail) => {
  results.set(id, ok)
  console.log(`${ok ? "PASS" : "FAIL"} (${id}) ${detail}`)
}
// a check that comes in after the run was ended (hard deadline, signal) is dropped
const check = (id, ok, detail) => {
  if (!finishing) report(id, ok, detail)
}

const port = await new Promise((done, fail) => {
  const server = createServer()
  server.once("error", fail)
  server.listen(0, "127.0.0.1", () => {
    const free = server.address().port
    server.close(() => done(free))
  })
})

const home = process.platform === "linux" ? mkdtempSync(join(tmpdir(), "praex-smoke-")) : undefined
// PRAEX_SMOKE: a start-up failure exits with an error instead of opening a modal box (main/index.ts)
const env = { ...process.env, PRAEX_SMOKE: "1" }
if (home) {
  env.HOME = home
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) delete env[name]
}

const child = spawn(
  executable,
  [`--remote-debugging-port=${port}`, ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
  // its own process group on macOS and Linux, so the whole tree can be stopped at once
  { env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" },
)
const output = []
const exited = new Promise((done) => {
  child.once("exit", (code, signal) => done({ code, signal }))
  child.once("error", (error) => done({ error: String(error) }))
})
let gone
void exited.then((state) => (gone = state))
for (const stream of [child.stdout, child.stderr])
  stream.on("data", (chunk) => {
    output.push(...String(chunk).split("\n").filter(Boolean))
    output.splice(0, Math.max(0, output.length - 60))
  })
console.log(
  `started ${executable} (pid ${child.pid}, DevTools port ${port}, ${home ? `temporary home ${home}` : "the current user's home"})`,
)

// Everything the page reports while we are attached, including what it logged before that:
// Runtime.enable and Log.enable replay the messages and exceptions the page already has.
const events = []
const page = { socket: undefined, id: 0, pending: new Map() }

const getJson = async (path) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(REQUEST_MS) }).catch(
    () => undefined,
  )
  if (!response?.ok) return
  return response.json().catch(() => undefined)
}

const findTarget = async () =>
  (await getJson("/json/list"))?.find((item) => item.type === "page" && item.url.startsWith(RENDERER_URL))

const until = async (probe) => {
  while (Date.now() < deadline && !gone && !finishing) {
    const value = await probe().catch(() => undefined)
    if (value) return value
    await sleep(500)
  }
}

const send = (method, params = {}, timeout = 15_000) =>
  new Promise((done, fail) => {
    if (page.socket?.readyState !== WebSocket.OPEN) return fail(new Error("DevTools socket is closed"))
    const id = ++page.id
    page.pending.set(id, done)
    page.socket.send(JSON.stringify({ id, method, params }))
    setTimeout(() => page.pending.delete(id) && fail(new Error(`${method} timed out`)), timeout)
  })

const attach = async (url) => {
  const socket = new WebSocket(url)
  await new Promise((done, fail) => {
    socket.onopen = done
    socket.onerror = () => fail(new Error("DevTools socket failed to open"))
    setTimeout(() => fail(new Error("DevTools socket did not open")), REQUEST_MS)
  })
  socket.onmessage = (message) => {
    const data = JSON.parse(message.data)
    if (!data.id) {
      events.push(data)
      return
    }
    const done = page.pending.get(data.id)
    if (typeof done === "function") done(data)
    page.pending.delete(data.id)
  }
  page.socket = socket
  await send("Runtime.enable")
  await send("Log.enable")
}

// Evaluates in the app's window; reattaches when the window reloaded since the last call.
const evaluate = async (expression, timeout) => {
  if (page.socket?.readyState !== WebSocket.OPEN) {
    const target = await findTarget()
    if (!target) throw new Error("no renderer page")
    await attach(target.webSocketDebuggerUrl)
  }
  const reply = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeout)
  if (reply.error || reply.result.exceptionDetails) throw new Error("evaluate failed")
  return reply.result.result.value
}

const run = (file, args, timeout) => new Promise((done) => execFile(file, args, { timeout }, () => done()))

// The app writes one log folder per start under <user data>/logs (main/logging.ts). Only folders
// written since this run started are read, so an installed Praex's older logs are never printed.
const logRoots = () => {
  const base = home
    ? join(home, ".config")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support")
      : process.env.APPDATA
  if (!base || !existsSync(base)) return []
  return readdirSync(base)
    .filter((name) => name.startsWith("ai.praex.desktop"))
    .map((name) => join(base, name, "logs"))
    .filter((root) => existsSync(root))
}
const logFiles = () =>
  logRoots()
    .flatMap((root) => readdirSync(root).map((name) => join(root, name)))
    .filter((dir) => statSync(dir).isDirectory() && statSync(dir).mtimeMs >= started - 5_000)
    .flatMap((dir) =>
      readdirSync(dir)
        .filter((name) => name.endsWith(".log"))
        .map((name) => join(dir, name)),
    )
    .filter((file) => statSync(file).size > 0)

const printOutput = () => {
  console.log(`last ${output.length} lines the app wrote to stdout and stderr:`)
  for (const line of output) console.log(`     ${short(redact(line), 300)}`)
}

const diagnostics = async () => {
  console.log("--- diagnostics")
  const targets = await getJson("/json/list")
  if (targets) {
    console.log(`DevTools /json/list: ${targets.length} targets (type | title | url)`)
    for (const target of targets) console.log(`     ${target.type} | ${JSON.stringify(target.title)} | ${target.url}`)
  }
  if (!targets)
    console.log(
      gone
        ? "DevTools /json/list: the app has exited"
        : `DevTools /json/list: no answer in ${REQUEST_MS / 1000} s. The app's main process is running but not serving DevTools requests.`,
    )

  printOutput()

  const files = logFiles()
  if (files.length === 0)
    console.log(`no log files from this run under: ${logRoots().join(", ") || "(no log folder exists)"}`)
  for (const file of files) {
    console.log(`tail of ${file}:`)
    for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-40))
      console.log(`     ${short(redact(line), 300)}`)
  }

  if (process.platform !== "darwin" || gone) return
  // where the main thread is: a modal dialog or a blocked call shows up at the end of its stack
  const sample = join(tmpdir(), `praex-smoke-sample-${child.pid}.txt`)
  await run("/usr/bin/sample", [String(child.pid), "2", "-file", sample], 30_000)
  const text = existsSync(sample) ? readFileSync(sample, "utf8") : ""
  console.log(text ? "sample of the app's main process (call graph, main thread first):" : "sample: no output")
  for (const line of text
    .slice(Math.max(0, text.indexOf("Call graph:")))
    .split("\n")
    .slice(0, 110))
    console.log(`     ${line.slice(0, 220)}`)
  rmSync(sample, { force: true })
  if (!process.env.SMOKE_SCREENSHOT) return
  const shot = resolve(process.env.SMOKE_SCREENSHOT)
  await run("/usr/sbin/screencapture", ["-x", shot], 15_000)
  console.log(existsSync(shot) ? `screenshot of the screen saved: ${shot}` : "screenshot: could not be taken")
}

// The whole tree at once: the process group on macOS and Linux, taskkill /T /F on Windows.
const killTree = () => {
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 15_000 })
    } catch {}
    return
  }
  try {
    process.kill(-child.pid, "SIGKILL")
  } catch {}
}

const stop = async () => {
  page.socket?.close()
  // macOS and Linux: ask the main process to quit first, so a healthy app shuts down cleanly.
  // (A SIGTERM to the whole group at once makes the main process crash on its way out.)
  if (process.platform !== "win32" && !gone) child.kill("SIGTERM")
  if (process.platform !== "win32") await Promise.race([exited, sleep(8_000)])
  // then whatever is left of the tree, including a main process that did not react
  killTree()
  await Promise.race([exited, sleep(4_000)])
  console.log(
    `stopped the app and its process tree (pid ${child.pid}): ${gone ? JSON.stringify(gone) : "the main process did not report an exit"}`,
  )
  if (!home) return
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  } catch {}
}

// The one way out: report what was not checked, print diagnostics on failure, stop the app, exit.
let hardTimer
const finish = (reason) =>
  (finishing ??= (async () => {
    clearTimeout(hardTimer)
    for (const id of CHECKS) if (!results.has(id)) report(id, false, `not checked: ${reason}`)
    const failed = [...results.values()].filter((ok) => !ok).length
    if (failed > 0) await diagnostics().catch((error) => console.log(`diagnostics failed: ${short(error)}`))
    if (failed === 0 && process.env.SMOKE_SHOW_OUTPUT === "1") printOutput()
    await stop()
    console.log(
      `smoke: ${results.size - failed} passed, ${failed} failed in ${Math.round((Date.now() - started) / 1000)} s`,
    )
    process.exit(failed > 0 ? 1 : 0)
  })())

hardTimer = setTimeout(() => void finish(`the hard deadline of ${hardMs / 1000} s was reached`), hardMs)
// last resort, in case the diagnostics or the stop themselves get stuck
setTimeout(() => {
  console.log("FAIL (run) the smoke test did not end after its hard deadline; killing the app and exiting")
  killTree()
  process.exit(1)
}, hardMs + 90_000)
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => void finish(`the smoke test was interrupted by ${signal}`))

// Returns why the remaining checks were not made, for the checks it did not get to.
const checks = async () => {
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
  if (!version) return "the DevTools port never answered"

  // (b) a page target on the renderer URL
  const target = await until(findTarget)
  check("b", Boolean(target), target ? `page target ${target.url}` : `no page target under ${RENDERER_URL}`)
  if (!target) return "there is no renderer page to look at"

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
  const wait = Math.max(1_000, deadline - Date.now())
  const sidecar = await evaluate(
    `Promise.race([
      window.api.awaitInitialization().then((data) => data.url),
      new Promise((done) => setTimeout(done, ${wait})),
    ])`,
    wait + REQUEST_MS,
  ).catch(() => undefined)
  const answer =
    sidecar &&
    (await fetch(`${sidecar}/global/health`, { signal: AbortSignal.timeout(REQUEST_MS) }).catch(() => undefined))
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
  if (!finishing) for (const problem of problems.slice(0, 10)) console.log(`     ${short(redact(problem))}`)
  return "the run ended before this check"
}

await finish(await checks().catch((error) => `the smoke test itself failed: ${short(error?.stack ?? error, 600)}`))
