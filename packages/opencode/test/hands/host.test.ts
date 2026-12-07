import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { runHost } from "../../src/hands/host"
import { LineDecoder, NativeDecoder, PROTOCOL_VERSION, encodeLine, encodeNative } from "../../src/hands/protocol"

let dir: string
let sock: string
const open: net.Socket[] = []

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hands-host-"))
  fs.chmodSync(dir, 0o700)
  sock = path.join(dir, "hands.sock")
})
afterEach(() => {
  for (const s of open.splice(0)) s.destroy()
  fs.rmSync(dir, { recursive: true, force: true })
})

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting")
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** Chrome side: reads native frames the host writes, writes native frames to the host. */
function chrome() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const seen: any[] = []
  /** The praex client counts the host reports, in order. */
  const counts: number[] = []
  const dec = new NativeDecoder({})
  stdout.on("data", (c: Buffer) => {
    for (const m of dec.push(c) as any[]) {
      if (m.event === "clients") counts.push(m.params.count)
      else seen.push(m)
    }
  })
  return { stdin, stdout, seen, counts, send: (m: object) => stdin.write(encodeNative(m)) }
}

async function client(file: string) {
  const s = net.connect(file)
  s.setEncoding("utf8")
  open.push(s)
  await new Promise<void>((r, j) => {
    s.once("connect", () => r())
    s.once("error", j)
  })
  const got: any[] = []
  const dec = new LineDecoder({})
  s.on("data", (c: string) => got.push(...dec.push(c)))
  return { s, got, send: (m: object) => s.write(encodeLine(m)) }
}

async function start() {
  const c = chrome()
  const done = runHost({ stdin: c.stdin, stdout: c.stdout, socket: sock })
  await until(() => fs.existsSync(sock))
  return { ...c, done }
}

describe("runHost", () => {
  test("routes replies to the client that asked", async () => {
    const host = await start()
    const a = await client(sock)
    const b = await client(sock)
    a.send({ id: 1, session: "ses_a", method: "tabs.list", params: { who: "a" } })
    b.send({ id: 1, session: "ses_b", method: "tabs.list", params: { who: "b" } })
    await until(() => host.seen.length === 2)
    expect(host.seen.every((m) => typeof m.client === "string")).toBe(true)
    for (const req of host.seen) host.send({ id: req.id, client: req.client, result: { who: req.params.who } })
    await until(() => a.got.length === 1 && b.got.length === 1)
    await new Promise((r) => setTimeout(r, 30))
    expect(a.got).toEqual([{ id: 1, result: { who: "a" } }])
    expect(b.got).toEqual([{ id: 1, result: { who: "b" } }])
    host.stdin.end()
    await host.done
  })

  test("releases sessions when a client leaves", async () => {
    const host = await start()
    const a = await client(sock)
    a.send({ id: 1, session: "ses_a", method: "tabs.list", params: {} })
    await until(() => host.seen.length === 1)
    a.s.destroy()
    await until(() => host.seen.some((m) => m.method === "session.release"))
    expect(host.seen.find((m) => m.method === "session.release").session).toBe("ses_a")
    host.stdin.end()
    await host.done
  })

  test("tells the extension how many praex processes are connected: on hello, and when one joins or leaves", async () => {
    const host = await start()
    const early = await client(sock)
    early.send({ id: 1, session: "ses_early", method: "tabs.list", params: {} })
    await until(() => host.seen.length === 1)
    expect(host.counts).toEqual([]) // the extension has not said hello yet
    host.send({ id: 0, session: "", method: "hello", params: { version: PROTOCOL_VERSION } })
    await until(() => host.counts.length === 1)
    expect(host.counts).toEqual([1]) // the count as the extension connects
    const late = await client(sock)
    expect(host.counts).toEqual([1]) // a bare connection (a probe) is not a praex process
    late.send({ id: 1, session: "ses_late", method: "tabs.list", params: {} })
    await until(() => host.counts.length === 2)
    late.send({ id: 2, session: "ses_late", method: "tabs.list", params: {} })
    early.s.destroy()
    await until(() => host.counts.length === 3)
    late.s.destroy()
    await until(() => host.counts.length === 4)
    expect(host.counts).toEqual([1, 2, 1, 0])
    host.stdin.end()
    await host.done
  })

  test("rejects a protocol mismatch", async () => {
    const host = await start()
    host.send({ id: 0, session: "", method: "hello", params: { version: PROTOCOL_VERSION + 1 } })
    await new Promise((r) => setTimeout(r, 30))
    const a = await client(sock)
    a.send({ id: 7, session: "ses_a", method: "hello", params: { version: PROTOCOL_VERSION } })
    await until(() => a.got.length === 1)
    expect(a.got[0].id).toBe(7)
    expect(a.got[0].error.code).toBe("protocol_mismatch")
    expect(host.seen.length).toBe(0)
    host.stdin.end()
    await host.done
  })

  test("forwards a client hello when versions match", async () => {
    const host = await start()
    host.send({ id: 0, session: "", method: "hello", params: { version: PROTOCOL_VERSION } })
    await new Promise((r) => setTimeout(r, 30))
    const a = await client(sock)
    a.send({ id: 7, session: "ses_a", method: "hello", params: { version: PROTOCOL_VERSION } })
    await until(() => host.seen.length === 1)
    expect(host.seen[0].method).toBe("hello")
    host.stdin.end()
    await host.done
  })

  test("second host exits when the socket is taken", async () => {
    const first = await start()
    const second = chrome()
    await runHost({ stdin: second.stdin, stdout: second.stdout, socket: sock })
    await until(() => second.seen.length === 1)
    expect(second.seen[0].event).toBe("busy_profile")
    expect(fs.existsSync(sock)).toBe(true)
    first.stdin.end()
    await first.done
  })

  test("replaces a stale socket file", async () => {
    // A host killed hard leaves its socket file behind with nothing listening.
    const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(process.argv[1],()=>console.log("up"))`, sock], {
      stdio: ["ignore", "pipe", "ignore"],
    })
    await new Promise<void>((r) => child.stdout!.once("data", () => r()))
    child.kill("SIGKILL")
    await new Promise((r) => child.once("exit", r))
    expect(fs.existsSync(sock)).toBe(true)
    const c = chrome()
    const done = runHost({ stdin: c.stdin, stdout: c.stdout, socket: sock })
    // The stale file exists from the start, so wait until a connect succeeds.
    let a: Awaited<ReturnType<typeof client>> | undefined
    while (!a) {
      a = await client(sock).catch(() => undefined)
      if (!a) await new Promise((r) => setTimeout(r, 5))
    }
    a.send({ id: 1, session: "s", method: "tabs.list", params: {} })
    await until(() => c.seen.length === 1)
    c.stdin.end()
    await done
  })

  test("concurrent start: exactly one host serves, the other reports busy_profile", async () => {
    const a = chrome()
    const b = chrome()
    const doneA = runHost({ stdin: a.stdin, stdout: a.stdout, socket: sock })
    const doneB = runHost({ stdin: b.stdin, stdout: b.stdout, socket: sock })
    await until(() => a.seen.length + b.seen.length === 1)
    const [busy, serving] = a.seen.length === 1 ? [a, b] : [b, a]
    expect(busy.seen[0].event).toBe("busy_profile")
    const c = await client(sock)
    c.send({ id: 1, session: "s", method: "tabs.list", params: {} })
    await until(() => serving.seen.length === 1)
    expect(busy.seen.length).toBe(1)
    serving.stdin.end()
    await Promise.all([doneA, doneB])
    expect(fs.existsSync(sock)).toBe(false)
  })

  test("an orphaned host does not delete another host's socket", async () => {
    const a = await start()
    await until(() => (fs.statSync(sock).mode & 0o777) === 0o600)
    fs.rmSync(sock) // A loses its path, as after a racing start
    const b = await start()
    a.stdin.end()
    await a.done
    expect(fs.existsSync(sock)).toBe(true)
    const c = await client(sock)
    c.send({ id: 1, session: "s", method: "tabs.list", params: {} })
    await until(() => b.seen.length === 1)
    b.stdin.end()
    await b.done
    expect(fs.existsSync(sock)).toBe(false)
  })

  test("ends when Chrome closes stdin", async () => {
    const host = await start()
    expect(fs.statSync(sock).mode & 0o777).toBe(0o600)
    host.stdin.end()
    await host.done
    expect(fs.existsSync(sock)).toBe(false)
  })

  test("a bad line from a client does not lose the good one", async () => {
    const host = await start()
    const a = await client(sock)
    a.s.write("not json\n" + encodeLine({ id: 1, session: "s", method: "tabs.list", params: {} }))
    await until(() => host.seen.length === 1)
    host.stdin.end()
    await host.done
  })
})
