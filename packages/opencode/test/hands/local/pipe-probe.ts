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
    }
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

await send("Browser.close", {}, undefined, 2_000)
await Promise.race([new Promise((r) => child.once("exit", r)), new Promise((r) => setTimeout(r, 15_000))])
if (child.exitCode === null) child.kill()
await new Promise((r) => setTimeout(r, 1_000))
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
process.exit(0)
