import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { PROTOCOL_VERSION } from "../../src/hands/protocol"

const client = path.resolve(import.meta.dir, "../../src/hands/client.ts")
let dir: string
let server: net.Server

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hands-idle-"))
  fs.chmodSync(dir, 0o700)
})
afterEach(() => {
  server?.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** A fake host: answers hello at once and every other request after `delay` ms. */
function host(file: string, delay: number) {
  server = net.createServer((socket) => {
    let buffer = ""
    socket.on("data", (chunk) => {
      buffer += chunk.toString()
      for (const line of buffer.split("\n").slice(0, -1)) {
        const req = JSON.parse(line)
        const reply = () => socket.write(JSON.stringify({ id: req.id, result: req.method === "hello" ? { version: PROTOCOL_VERSION } : { ok: true } }) + "\n")
        if (req.method === "hello") reply()
        else setTimeout(reply, delay)
      }
      buffer = buffer.slice(buffer.lastIndexOf("\n") + 1)
    })
    socket.on("error", () => {})
  })
  return new Promise<void>((resolve) => server.listen(file, resolve))
}

/** Runs a one-shot process that makes one call, then stays idle. Resolves with its stdout, or "hung" after `ms`. */
function oneShot(file: string, ms: number) {
  const script = path.join(dir, "one-shot.ts")
  fs.writeFileSync(
    script,
    `import { HandsClient } from ${JSON.stringify(client)}
const c = await HandsClient.connect({ socket: ${JSON.stringify(file)} })
console.log(JSON.stringify(await c.call("s", "tabs.list", {})))
`,
  )
  return new Promise<{ out: string; hung: boolean }>((resolve) => {
    const child = spawn(process.execPath, ["run", script], { stdio: ["ignore", "pipe", "inherit"] })
    let out = ""
    child.stdout.on("data", (d) => (out += d))
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      resolve({ out, hung: true })
    }, ms)
    child.on("exit", () => {
      clearTimeout(timer)
      resolve({ out, hung: false })
    })
  })
}

describe("hands client idle connection", () => {
  test("an idle shared connection does not keep a one-shot process alive", async () => {
    const file = path.join(dir, "h.sock")
    await host(file, 0)
    const result = await oneShot(file, 8000)
    expect(result.out.trim()).toBe('{"ok":true}')
    expect(result.hung).toBe(false)
  }, 15_000)

  test("a pending call keeps the process alive until the answer arrives", async () => {
    const file = path.join(dir, "h.sock")
    await host(file, 800)
    const result = await oneShot(file, 8000)
    expect(result.out.trim()).toBe('{"ok":true}')
    expect(result.hung).toBe(false)
  }, 15_000)
})
