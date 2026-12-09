// Diagnostic, not a test: the debugging pipe with nothing of Praex between it and the browser. Starts the browser in
// PRAEX_HANDS_CHROME as launch() does, sends commands that succeed and commands that fail, at the browser and on a page
// session, and logs every chunk that comes back and every reply. Run: bun test/hands/local/pipe-probe.ts
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Readable, Writable } from "node:stream"

const chrome = process.env.PRAEX_HANDS_CHROME
if (!chrome) throw new Error("Set PRAEX_HANDS_CHROME.")
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipe-probe-"))
const t0 = Date.now()
const log = (line: string) => console.log(`[+${Date.now() - t0} ms] ${line}`)

const child = spawn(
  chrome,
  ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", "about:blank"],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
)
const toBrowser = child.stdio[3] as Writable
const fromBrowser = child.stdio[4] as Readable
child.once("exit", (code, signal) => log(`browser exited (${code ?? signal})`))

const waiting = new Map<number, (m: any) => void>()
const autoSessions: string[] = []
const waitingSessions = () => autoSessions
let buffer = ""
fromBrowser.on("data", (chunk: Buffer) => {
  const text = chunk.toString("utf8")
  log(`chunk of ${chunk.length} bytes, ${text.split("\0").length - 1} frame ends`)
  buffer += text
  let i: number
  while ((i = buffer.indexOf("\0")) >= 0) {
    const frame = buffer.slice(0, i)
    buffer = buffer.slice(i + 1)
    let msg: any
    try {
      msg = JSON.parse(frame)
    } catch {
      log(`  unparsable frame: ${JSON.stringify(frame.slice(0, 300))}`)
      continue
    }
    if (typeof msg.id === "number") {
      log(`  reply ${msg.id}: ${frame.slice(0, 300)}`)
      waiting.get(msg.id)?.(msg)
    } else if (msg.method === "Target.attachedToTarget") autoSessions.push(msg.params.sessionId)
  }
})
fromBrowser.on("end", () => log("pipe end"))
fromBrowser.on("close", () => log("pipe close"))

let next = 0
function send(method: string, params: object = {}, sessionId?: string, ms = 5_000): Promise<any> {
  const id = ++next
  const reply = new Promise((resolve) => waiting.set(id, resolve))
  toBrowser.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0")
  log(`sent ${id} ${method}${sessionId ? " on the page session" : ""}`)
  return Promise.race([reply, new Promise((r) => setTimeout(() => r({ noReply: ms }), ms))])
}

const outcome = (label: string, m: any) =>
  console.log(`RESULT ${label}: ${m.noReply ? `NO REPLY within ${m.noReply} ms` : m.error ? `error ${JSON.stringify(m.error)}` : "ok"}`)

outcome("browser Browser.getVersion", await send("Browser.getVersion", {}, undefined, 30_000))
outcome("browser No.such", await send("No.such"))
outcome("browser Page.navigate (no such method at the browser)", await send("Page.navigate", { url: "about:blank" }))
const created = await send("Target.createTarget", { url: "about:blank" })
outcome("browser Target.createTarget", created)
const attached = await send("Target.attachToTarget", { targetId: created.result?.targetId, flatten: true })
outcome("browser Target.attachToTarget", attached)
const session = attached.result?.sessionId
outcome("session Runtime.evaluate 1+1", await send("Runtime.evaluate", { expression: "1+1" }, session))
outcome("session No.such", await send("No.such", {}, session))
outcome("session Page.navigate to an invalid address", await send("Page.navigate", { url: "not a url" }, session))
outcome("session Runtime.evaluate after the errors", await send("Runtime.evaluate", { expression: "2+2" }, session))
outcome("session DOM.resolveNode without a node", await send("DOM.resolveNode", {}, session))
outcome("browser Target.closeTarget of an unknown target", await send("Target.closeTarget", { targetId: "nope" }))
outcome("browser Browser.getVersion at the end", await send("Browser.getVersion"))

// The stand-in's own sequence, as chrome.test.ts runs it: auto-attach with a wait, a page loaded from a server in this
// process, a second (debugger) session on it, focus emulation, then a command that fails. Variants drop one part each.
const events: string[] = []
const onEvent = (msg: any) => {
  if (typeof msg.id !== "number" && typeof msg.method === "string") events.push(`${msg.method}${msg.sessionId ? "@" + msg.sessionId.slice(0, 6) : ""}`)
}
fromBrowser.on("data", (chunk: Buffer) => {
  for (const frame of chunk.toString("utf8").split("\0")) {
    try {
      onEvent(JSON.parse(frame))
    } catch {}
  }
})
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response("<!doctype html><title>Eval</title><p>eval</p>", { headers: { "content-type": "text/html" } }),
})
const until = async (what: string, ms: number) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (events.some((e) => e.startsWith(what))) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return false
}
await send("Target.setDiscoverTargets", { discover: true })
await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }] })
for (const [name, focus, local] of [
  ["A focus emulation, page from this process", true, true],
  ["B no focus emulation, page from this process", false, true],
  ["C focus emulation, data: page", true, false],
] as const) {
  events.length = 0
  const target = (await send("Target.createTarget", { url: "about:blank", background: true })).result?.targetId
  await until("Target.attachedToTarget", 5_000)
  const auto = (() => {
    for (const e of events) if (e.startsWith("Target.attachedToTarget")) return e
  })()
  const autoSession = [...waitingSessions()].pop()
  for (const m of ["Page.enable", "Page.setLifecycleEventsEnabled", "Runtime.enable", "Log.enable", "Network.enable", "Runtime.runIfWaitingForDebugger"])
    await send(m, m === "Page.setLifecycleEventsEnabled" ? { enabled: true } : {}, autoSession)
  const url = local ? `http://127.0.0.1:${server.port}/eval` : "data:text/html,<title>Eval</title><p>eval"
  await send("Page.navigate", { url }, autoSession)
  const loaded = await until("Page.loadEventFired", 10_000)
  const dbg = (await send("Target.attachToTarget", { targetId: target, flatten: true })).result?.sessionId
  outcome(`${name}: Runtime.evaluate on the debugger session`, await send("Runtime.evaluate", { expression: "1+1" }, dbg))
  if (focus) outcome(`${name}: Emulation.setFocusEmulationEnabled`, await send("Emulation.setFocusEmulationEnabled", { enabled: true }, dbg))
  const before = events.length
  outcome(`${name}: No.such on the debugger session`, await send("No.such", {}, dbg))
  outcome(`${name}: Page.navigate invalid on the debugger session`, await send("Page.navigate", { url: "not a url" }, dbg))
  outcome(`${name}: Runtime.evaluate on the auto session`, await send("Runtime.evaluate", { expression: "3" }, autoSession))
  console.log(`  ${name}: loaded ${loaded} (${auto ?? "no attach event"}); events after the focus step: ${events.slice(before).join(", ") || "none"}`)
  await send("Target.closeTarget", { targetId: target })
}
server.stop(true)

// D: the same failing commands through Praex's own launch() and connectPipe, outside the test runner.
{
  const { launch, makeProfileDir } = await import("../../../src/hands/local/launch")
  const own = makeProfileDir()
  const b = await launch({ profileDir: own, env: { ...process.env, PRAEX_BROWSER: chrome } })
  const timed = (p: Promise<any>, ms = 5_000) =>
    Promise.race([p.then((r) => ({ result: r }), (e: Error) => ({ error: { message: e.message } })), new Promise((r) => setTimeout(() => r({ noReply: ms }), ms))])
  outcome("D launch() Browser.getVersion", await timed(b.cdp.send("Browser.getVersion")))
  outcome("D launch() No.such", await timed(b.cdp.send("No.such")))
  const t = (await b.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })).targetId
  const sid = (await b.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: t, flatten: true })).sessionId
  outcome("D launch() session Runtime.evaluate", await timed(b.cdp.send("Runtime.evaluate", { expression: "1" }, sid)))
  outcome("D launch() session Emulation.setFocusEmulationEnabled", await timed(b.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sid)))
  outcome("D launch() session No.such", await timed(b.cdp.send("No.such", {}, sid)))
  outcome("D launch() session Page.navigate invalid", await timed(b.cdp.send("Page.navigate", { url: "not a url" }, sid)))
  await b.close()
  fs.rmSync(own, { recursive: true, force: true, maxRetries: 5 })
}

await send("Browser.close", {}, undefined, 2_000)
await Promise.race([new Promise((r) => child.once("exit", r)), new Promise((r) => setTimeout(r, 15_000))])
if (child.exitCode === null) child.kill()
await new Promise((r) => setTimeout(r, 1_000))
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
process.exit(0)
