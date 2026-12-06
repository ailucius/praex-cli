import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { HandsClient, getClient } from "../../src/hands/client"
import { HandsError } from "../../src/hands/errors"
import { runHost } from "../../src/hands/host"
import { NativeDecoder, PROTOCOL_VERSION, encodeNative } from "../../src/hands/protocol"

let dir: string
let sock: string
const hosts: Array<{ stdin: PassThrough; done: Promise<void> }> = []
const clients: HandsClient[] = []

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hands-client-"))
  fs.chmodSync(dir, 0o700)
  sock = path.join(dir, "hands.sock")
})
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const h of hosts.splice(0)) {
    h.stdin.end()
    await h.done
  }
  delete process.env.PRAEX_HANDS_SOCKET
  fs.rmSync(dir, { recursive: true, force: true })
})

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting")
    await new Promise((r) => setTimeout(r, 5))
  }
}

type Handler = (req: any, reply: (m: object) => void) => boolean | void

/** A real host with a fake extension. `handle` may take over a request by returning true. */
async function start(opts: { version?: number; handle?: Handler; file?: string } = {}) {
  const file = opts.file ?? sock
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const seen: any[] = []
  const dec = new NativeDecoder({})
  const send = (m: object) => stdin.write(encodeNative(m))
  stdout.on("data", (c: Buffer) => {
    for (const req of dec.push(c) as any[]) {
      seen.push(req)
      const reply = (m: object) => send({ id: req.id, client: req.client, ...m })
      if (opts.handle?.(req, reply)) continue
      if (req.method === "hello") reply({ result: { version: opts.version ?? PROTOCOL_VERSION } })
      else if (req.method === "tabs.list") reply({ result: { tabs: [{ id: 7 }] } })
    }
  })
  send({ id: 0, session: "", method: "hello", params: { version: opts.version ?? PROTOCOL_VERSION } })
  const done = runHost({ stdin, stdout, socket: file })
  await until(() => fs.existsSync(file))
  const host = { stdin, done, seen, send }
  hosts.push(host)
  return host
}

const connect = async (opts: { timeoutMs?: number } = {}) => {
  const c = await HandsClient.connect({ socket: sock, ...opts })
  clients.push(c)
  return c
}

describe("HandsClient", () => {
  test("call round trip", async () => {
    const host = await start()
    const c = await connect()
    const result = await c.call<{ tabs: Array<{ id: number }> }>("ses_a", "tabs.list", { x: 1 }, { title: "My chat" })
    expect(result).toEqual({ tabs: [{ id: 7 }] })
    const req = host.seen.find((m) => m.method === "tabs.list")
    expect(req.session).toBe("ses_a")
    expect(req.params).toEqual({ x: 1 })
    expect(req.title).toBe("My chat")
    const hello = host.seen.find((m) => m.method === "hello")
    expect(hello.params).toEqual({ version: PROTOCOL_VERSION })
    expect("title" in hello).toBe(false)
  })

  test("an error reply rejects with a HandsError carrying the code", async () => {
    await start({
      handle: (req, reply) => {
        if (req.method !== "click") return
        reply({ error: { code: "stale_ref", message: "The page changed. Read it again." } })
        return true
      },
    })
    const c = await connect()
    const err: any = await c.call("s", "click", {}).catch((e) => e)
    expect(err).toBeInstanceOf(HandsError)
    expect(err.code).toBe("stale_ref")
    expect(err.message).toBe("The page changed. Read it again.")
  })

  test("a request too big for one browser message is refused before it is sent, and the next call still works", async () => {
    const host = await start()
    const c = await connect()
    const err: any = await c.call("ses_big", "type", { tabId: 1, ref: "e1", text: "x".repeat(300 * 1024) }).catch((e) => e)
    expect(err).toBeInstanceOf(HandsError)
    expect(err.message).toBe("That is too much text for one call. Send it in smaller parts.")
    expect(host.seen.some((m) => m.method === "type")).toBe(false)
    expect(await c.call<any>("ses_big", "tabs.list", {})).toEqual({ tabs: [{ id: 7 }] })
  })

  test.skipIf(process.platform === "win32")("a socket folder open to other users is refused with socket_unsafe and its path", async () => {
    await start()
    fs.chmodSync(dir, 0o755)
    const err: any = await HandsClient.connect({ socket: sock }).catch((e) => e)
    expect(err).toBeInstanceOf(HandsError)
    expect(err.code).toBe("socket_unsafe")
    expect(err.message).toContain(dir)
    // the private folder still connects
    fs.chmodSync(dir, 0o700)
    expect(await (await connect()).call<any>("s", "tabs.list", {})).toEqual({ tabs: [{ id: 7 }] })
  })

  test.skipIf(process.platform === "win32")("a socket folder that is a symlink is refused with socket_unsafe and its path", async () => {
    await start()
    const link = `${dir}-link`
    fs.symlinkSync(dir, link)
    try {
      const err: any = await HandsClient.connect({ socket: path.join(link, "hands.sock") }).catch((e) => e)
      expect(err).toBeInstanceOf(HandsError)
      expect(err.code).toBe("socket_unsafe")
      expect(err.message).toContain(link)
    } finally {
      fs.rmSync(link, { force: true })
    }
  })

  test("replies are matched by id, out of order", async () => {
    const held: Array<() => void> = []
    await start({
      handle: (req, reply) => {
        if (req.method !== "read") return
        held.push(() => reply({ result: { n: req.params.n } }))
        return true
      },
    })
    const c = await connect()
    const a = c.call("s", "read", { n: 1 })
    const b = c.call("s", "read", { n: 2 })
    await until(() => held.length === 2)
    held[1]()
    held[0]()
    expect(await a).toEqual({ n: 1 })
    expect(await b).toEqual({ n: 2 })
  })

  test("abort rejects the pending call and ignores the late reply", async () => {
    let late: (() => void) | undefined
    await start({
      handle: (req, reply) => {
        if (req.method !== "read") return
        late = () => reply({ result: { ok: true } })
        return true
      },
    })
    const c = await connect()
    const ctl = new AbortController()
    const pending = c.call("s", "read", {}, { signal: ctl.signal })
    await until(() => late !== undefined)
    ctl.abort()
    const err: any = await pending.catch((e) => e)
    expect((err as Error).name).toBe("AbortError")
    late!()
    expect(await c.call<any>("s", "tabs.list", {})).toEqual({ tabs: [{ id: 7 }] })
  })

  test("a call with an already aborted signal rejects with the signal reason", async () => {
    await start()
    const c = await connect()
    const reason = new Error("stop")
    const err: any = await c.call("s", "tabs.list", {}, { signal: AbortSignal.abort(reason) }).catch((e) => e)
    expect(err).toBe(reason)
  })

  test("a call with no reply times out", async () => {
    await start({ handle: (req) => req.method === "read" })
    const c = await connect()
    const err: any = await c.call("s", "read", {}, { timeoutMs: 80 }).catch((e) => e)
    expect(err).toBeInstanceOf(HandsError)
    expect(err.code).toBe("timeout")
  })

  test("connect to a missing socket rejects with not_running in under 2000 ms", async () => {
    const started = Date.now()
    const err: any = await HandsClient.connect({ socket: path.join(dir, "none.sock") }).catch((e) => e)
    expect(err).toBeInstanceOf(HandsError)
    expect(err.code).toBe("not_running")
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test("connect to a leftover file that is not a live socket rejects with not_running", async () => {
    fs.writeFileSync(sock, "")
    const err: any = await HandsClient.connect({ socket: sock }).catch((e) => e)
    expect(err.code).toBe("not_running")
  })

  test("hello mismatch rejects with protocol_mismatch", async () => {
    await start({ version: PROTOCOL_VERSION + 1 })
    const err: any = await HandsClient.connect({ socket: sock }).catch((e) => e)
    expect(err).toBeInstanceOf(HandsError)
    expect(err.code).toBe("protocol_mismatch")
  })

  test("a hello reply with another version rejects with protocol_mismatch", async () => {
    await start({
      handle: (req, reply) => {
        if (req.method !== "hello") return
        reply({ result: { version: 9 } })
        return true
      },
    })
    const err: any = await HandsClient.connect({ socket: sock }).catch((e) => e)
    expect(err.code).toBe("protocol_mismatch")
  })

  test("connect times out when the hello is never answered", async () => {
    await start({ handle: (req) => req.method === "hello" })
    const err: any = await HandsClient.connect({ socket: sock, timeoutMs: 100 }).catch((e) => e)
    expect(err.code).toBe("timeout")
  })

  test("an event pushed by the extension reaches on()", async () => {
    const host = await start()
    const c = await connect()
    await c.call("ses_a", "tabs.list", {})
    const got: any[] = []
    const off = c.on("stopped", (e) => got.push(e))
    host.send({ event: "stopped", session: "ses_a", params: { by: "user" } })
    await until(() => got.length === 1)
    expect(got[0]).toEqual({ event: "stopped", session: "ses_a", params: { by: "user" } })
    off()
    const resumed: any[] = []
    c.on("resumed", (e) => resumed.push(e))
    host.send({ event: "stopped", session: "ses_a", params: {} })
    host.send({ event: "resumed", session: "ses_a", params: {} })
    await until(() => resumed.length === 1)
    expect(got.length).toBe(1)
  })

  test("a throwing listener does not stop later messages or listeners", async () => {
    const host = await start()
    const c = await connect()
    const got: string[] = []
    c.on("stopped", () => {
      throw new Error("boom")
    })
    c.on("stopped", () => got.push("stopped"))
    c.on("resumed", () => got.push("resumed"))
    host.send({ event: "stopped", params: {} })
    host.send({ event: "resumed", params: {} })
    await until(() => got.length === 2)
    expect(got).toEqual(["stopped", "resumed"])
    expect(await c.call<any>("s", "tabs.list", {})).toEqual({ tabs: [{ id: 7 }] })
  })

  test("a throwing extension.disconnected listener still closes the client", async () => {
    const host = await start({ handle: (req) => req.method === "read" })
    const c = await connect()
    c.on("extension.disconnected", () => {
      throw new Error("boom")
    })
    const pending: Promise<any> = c.call("s", "read", {}).catch((e) => e)
    await until(() => host.seen.some((m) => m.method === "read"))
    host.stdin.end()
    expect((await pending).code).toBe("not_running")
    const after: any = await c.call("s", "tabs.list", {}).catch((e) => e)
    expect(after.code).toBe("not_running")
  })

  test("an explicit undefined timeoutMs still gets the 30000 ms default", async () => {
    await start({ handle: (req) => req.method === "read" })
    const c = await connect()
    const delays: unknown[] = []
    const real = globalThis.setTimeout
    globalThis.setTimeout = ((fn: any, ms?: number, ...rest: any[]) => {
      delays.push(ms)
      return real(fn, ms, ...rest)
    }) as typeof setTimeout
    try {
      void c.call("s", "read", {}, { timeoutMs: undefined }).catch(() => {})
    } finally {
      globalThis.setTimeout = real
    }
    expect(delays).toContain(30_000)
  })

  test("closing the connection rejects pending calls with not_running", async () => {
    const host = await start({ handle: (req) => req.method === "read" })
    const c = await connect()
    const pending = c.call("s", "read", {}).catch((e): any => e)
    await until(() => host.seen.some((m) => m.method === "read"))
    host.stdin.end()
    const err: any = await pending
    expect(err).toBeInstanceOf(HandsError)
    expect(err.code).toBe("not_running")
    const after: any = await c.call("s", "tabs.list", {}).catch((e) => e)
    expect(after.code).toBe("not_running")
  })

  test("getClient shares one connection and reconnects after a drop", async () => {
    process.env.PRAEX_HANDS_SOCKET = sock
    const first = await start()
    const a = await getClient()
    const b = await getClient()
    expect(b).toBe(a)
    first.stdin.end()
    await first.done
    await until(() => (a as any).closed === true)
    await start()
    const c = await getClient()
    expect(c).not.toBe(a)
    expect(await c.call<any>("s", "tabs.list", {})).toEqual({ tabs: [{ id: 7 }] })
    c.close()
  })

  test("getClient does not cache a failed connect", async () => {
    process.env.PRAEX_HANDS_SOCKET = sock
    const err: any = await getClient().catch((e) => e)
    expect(err.code).toBe("not_running")
    await start()
    const c = await getClient()
    expect(await c.call<any>("s", "tabs.list", {})).toEqual({ tabs: [{ id: 7 }] })
    c.close()
  })

  const node = Bun.which("node")
  test.skipIf(!node)("runs under Node", async () => {
    await start()
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "hands-client-build-"))
    try {
      const built = path.join(out, "client.mjs")
      const build = Bun.spawnSync(
        ["bun", "build", path.join(import.meta.dir, "../../src/hands/client.ts"), "--target=node", "--outfile", built],
        { stdout: "pipe", stderr: "pipe" },
      )
      expect(build.exitCode).toBe(0)
      const fixture = path.join(import.meta.dir, "fixtures/run-client.mjs")
      const child = spawn(node!, [fixture, built, sock], { stdio: ["ignore", "pipe", "pipe"] })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (d) => (stdout += d))
      child.stderr.on("data", (d) => (stderr += d))
      const code = await new Promise<number | null>((r) => child.on("close", r))
      expect({ code, stdout: stdout.trim(), stderr }).toEqual({ code: 0, stdout: "ok", stderr: "" })
    } finally {
      fs.rmSync(out, { recursive: true, force: true })
    }
  })
  if (!node) console.warn("SKIPPED: 'runs under Node' needs node on PATH (Bun.which('node') found none)")
})
