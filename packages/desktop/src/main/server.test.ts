// 10-27 (audit9 R9-13): the startup health poll must stop on every way startup ends (child
// exit, the absolute deadline, stop(), success). It used to race an endless `while (true)` poll
// against the child's exit, and the losing loop kept fetching /global/health forever.
import { afterAll, describe, expect, mock, test } from "bun:test"
import { EventEmitter } from "node:events"

class FakeChild extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  exited = false
  sent: Record<string, unknown>[] = []
  /** Remote Control requests are left unanswered (to test a sidecar that exits mid-request). */
  holdRemote = false
  postMessage(message: { type: string; [key: string]: unknown }) {
    this.sent.push(message)
    if (message.type === "start") queueMicrotask(() => this.emit("message", { type: "ready" }))
    if (message.type === "stop") queueMicrotask(() => this.exit(0))
    if (this.holdRemote) return
    if (message.type === "remote-start")
      queueMicrotask(() => {
        const status = { state: "on", link: "praex.ai/rc", key: `k${message.id}` }
        this.emit("message", { type: "remote-state", state: { status, directory: message.directory } })
        this.emit("message", { type: "remote-result", id: message.id, result: { ok: true, status } })
      })
    if (message.type === "remote-stop")
      queueMicrotask(() => {
        this.emit("message", { type: "remote-state", state: { status: { state: "off" } } })
        this.emit("message", { type: "remote-result", id: message.id, result: { status: { state: "off" } } })
      })
  }
  kill() {
    this.exit(1)
  }
  exit(code: number) {
    if (this.exited) return
    this.exited = true
    this.emit("exit", code)
  }
}

let child = new FakeChild()
const app = Object.assign(new EventEmitter(), { isPackaged: true, getPath: () => "/tmp" })
mock.module("electron", () => ({ app, utilityProcess: { fork: () => child } }))
mock.module("./logging", () => ({ getLogger: () => ({ log() {}, warn() {}, error() {} }) }))
mock.module("./store", () => ({ getStore: () => new Map() }))
const { spawnLocalServer } = await import("./server")

let requests = 0
let healthyAfter = Number.POSITIVE_INFINITY
let server: ReturnType<typeof Bun.serve> | undefined

// A fresh health endpoint per test, so a poll leaked by one test cannot be counted by another.
function serve() {
  server?.stop(true)
  requests = 0
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/global/health") return new Response("not found", { status: 404 })
      requests += 1
      const ok = requests >= healthyAfter
      return new Response(ok ? "ok" : "unhealthy", { status: ok ? 200 : 503 })
    },
  })
  return server.port!
}

afterAll(() => {
  server?.stop(true)
})

async function start(options: { healthTimeoutMs?: number } = {}) {
  child = new FakeChild()
  return spawnLocalServer("127.0.0.1", serve(), "secret", { userDataPath: "/tmp", ...options })
}

// Fails fast instead of hanging when health.wait never settles.
function settle<T>(promise: Promise<T>, ms = 3000) {
  return Promise.race([
    promise.then(
      () => "resolved",
      (error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
    ),
    Bun.sleep(ms).then(() => "pending"),
  ])
}

describe("desktop sidecar startup health (audit9 R9-13)", () => {
  test("polling stops when the sidecar exits before the health check passes", async () => {
    healthyAfter = Number.POSITIVE_INFINITY
    const { health } = await start()
    await Bun.sleep(250)
    expect(requests).toBeGreaterThan(0)
    child.exit(1)
    expect(await settle(health.wait)).toContain("exited before health check passed with code 1")
    const settled = requests
    await Bun.sleep(400)
    expect(requests).toBe(settled)
  })

  test("polling stops at the absolute health deadline", async () => {
    healthyAfter = Number.POSITIVE_INFINITY
    const { health, listener } = await start({ healthTimeoutMs: 300 })
    try {
      expect(await settle(health.wait)).toContain("did not pass within 300ms")
      const settled = requests
      await Bun.sleep(400)
      expect(requests).toBe(settled)
    } finally {
      await listener.stop()
    }
  })

  test("polling stops when the listener is stopped before the health check passes", async () => {
    healthyAfter = Number.POSITIVE_INFINITY
    const { health, listener } = await start()
    await Bun.sleep(150)
    await listener.stop()
    expect(await settle(health.wait)).toStartWith("rejected:")
    const settled = requests
    await Bun.sleep(400)
    expect(requests).toBe(settled)
  })

  test("a healthy sidecar resolves once and polling stops", async () => {
    healthyAfter = 2
    const { health, listener } = await start()
    try {
      expect(await settle(health.wait)).toBe("resolved")
      expect(requests).toBe(2)
      await Bun.sleep(300)
      expect(requests).toBe(2)
    } finally {
      await listener.stop()
    }
  })
})

describe("Remote Control over the sidecar's message port (item 14 part C)", () => {
  test("the start message names the web app folder; start and stop round trip with their own replies", async () => {
    healthyAfter = 1
    child = new FakeChild()
    const { remote, listener, health } = await spawnLocalServer("127.0.0.1", serve(), "secret", {
      userDataPath: "/tmp",
      webUIDir: "/opt/Praex/resources/web-ui",
    })
    expect(await settle(health.wait)).toBe("resolved")
    expect(child.sent[0]).toMatchObject({ type: "start", webUIDir: "/opt/Praex/resources/web-ui" })
    const seen: unknown[] = []
    remote.subscribe((state) => seen.push(state))
    const [a, b] = await Promise.all([remote.start("/work/a", "0.1.43"), remote.start("/work/a", "0.1.43")])
    expect(a).toEqual({ ok: true, status: { state: "on", link: "praex.ai/rc", key: "k1" } })
    expect(b).toEqual({ ok: true, status: { state: "on", link: "praex.ai/rc", key: "k2" } })
    expect(child.sent.filter((m) => m.type === "remote-start")).toEqual([
      { type: "remote-start", directory: "/work/a", version: "0.1.43", id: 1 },
      { type: "remote-start", directory: "/work/a", version: "0.1.43", id: 2 },
    ])
    expect(remote.state()).toMatchObject({ status: { state: "on" }, directory: "/work/a" })
    expect(await remote.stop()).toEqual({ status: { state: "off" } })
    expect(seen.at(-1)).toEqual({ status: { state: "off" } })
    remote.session({ title: "t", sessionID: "ses_1", directory: "/work/a" })
    expect(child.sent.at(-1)).toEqual({
      type: "remote-session",
      info: { title: "t", sessionID: "ses_1", directory: "/work/a" },
    })
    await listener.stop()
  })

  test("a sidecar that exits mid-request answers it as a connection failure and reports off", async () => {
    healthyAfter = 1
    child = new FakeChild()
    const { remote, health } = await spawnLocalServer("127.0.0.1", serve(), "secret", { userDataPath: "/tmp" })
    expect(await settle(health.wait)).toBe("resolved")
    await remote.start("/work/a", "0.1.43")
    child.holdRemote = true
    const pending = remote.start("/work/b", "0.1.43")
    child.exit(1)
    expect(await pending).toMatchObject({ ok: false, code: "connection" })
    expect(remote.state()).toEqual({ status: { state: "off" } })
    // after the exit nothing is sent and a start fails at once
    const before = child.sent.length
    remote.session({ title: "t" })
    expect(await remote.start("/work/a", "0.1.43")).toMatchObject({ ok: false, code: "connection" })
    expect(child.sent.length).toBe(before)
  })
})
