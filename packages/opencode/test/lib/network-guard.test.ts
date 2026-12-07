import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import WebSocket, { WebSocketServer } from "ws"
import { tmpdir } from "../fixture/fixture"
import { FakeWebSocket } from "./websocket"
import { NetworkGuard } from "./network-guard"

// Hosts below are never reached: the guard refuses them before any DNS lookup or connection.
const gateway = "https://praex-gateway-000000000000.us-central1.run.app/v1/models"

describe("installed by test/preload.ts", () => {
  test("fetch to praex.ai rejects with the guard error naming the rule and the host", async () => {
    const error = await fetch("https://praex.ai/x").catch((error: unknown) => error)
    expect(error).toBeInstanceOf(NetworkGuard.BlockedError)
    expect(error).toMatchObject({ host: "praex.ai", rule: "praex.ai" })
    expect(String(error)).toContain('"praex.ai"')
  })

  test("fetch to a run.app host rejects with the guard error", async () => {
    const error = await fetch(gateway).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(NetworkGuard.BlockedError)
    expect(error).toMatchObject({ host: "praex-gateway-000000000000.us-central1.run.app", rule: "*.run.app" })
  })

  test("fetch refuses every input form: string, URL and Request", async () => {
    await expect(fetch("https://api.praex.ai/v1")).rejects.toMatchObject({ rule: "*.praex.ai" })
    await expect(fetch(new URL("HTTPS://API.Praex.AI./v1"))).rejects.toMatchObject({ host: "api.praex.ai" })
    await expect(fetch(new Request("https://praex.ai/cli-auth", { method: "POST" }))).rejects.toMatchObject({
      rule: "praex.ai",
    })
  })

  test("fetch refuses asynchronously, like a network failure", () => {
    const pending = fetch("https://praex.ai/x")
    expect(pending).toBeInstanceOf(Promise)
    return expect(pending).rejects.toBeInstanceOf(NetworkGuard.BlockedError)
  })

  test("fetch keeps its own properties", () => {
    expect(typeof fetch.preconnect).toBe("function")
    expect(fetch.name).toBe("fetch")
  })

  test("fetch to loopback still works", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") })
    expect(await fetch(`http://127.0.0.1:${server.port}/`).then((response) => response.text())).toBe("ok")
    expect(await fetch(`http://localhost:${server.port}/`).then((response) => response.text())).toBe("ok")
  })

  test("global WebSocket refuses production hosts and still reaches loopback", async () => {
    expect(() => new globalThis.WebSocket("wss://praex.ai/ws")).toThrow(NetworkGuard.BlockedError)
    expect(() => new globalThis.WebSocket(new URL("wss://praex-relay-000000000000.us-central1.run.app/"))).toThrow(
      '"*.run.app"',
    )

    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("no upgrade", { status: 400 })),
      websocket: {
        open: (socket) => {
          socket.send("hello")
        },
        message: () => {},
      },
    })
    const socket = new globalThis.WebSocket(`ws://127.0.0.1:${server.port}/`)
    const message = await new Promise((resolve) => socket.addEventListener("message", (event) => resolve(event.data)))
    socket.close()
    expect(message).toBe("hello")
    expect(socket).toBeInstanceOf(globalThis.WebSocket)
    expect(globalThis.WebSocket.OPEN).toBe(1)
  })

  test("the ws package refuses production hosts through every export and still reaches loopback", async () => {
    const ws = await import("ws")
    expect(() => new WebSocket("wss://praex.ai/ws")).toThrow(NetworkGuard.BlockedError)
    expect(() => new ws.WebSocket("ws://chat.praex.ai/")).toThrow(NetworkGuard.BlockedError)
    expect(() => new (require("ws"))("wss://praex.ai/ws")).toThrow(NetworkGuard.BlockedError)
    expect(() => new (require("ws").WebSocket)("wss://praex.ai/ws")).toThrow(NetworkGuard.BlockedError)

    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" })
    await new Promise((resolve) => server.once("listening", resolve))
    const accepted = new Promise<WebSocket>((resolve) => server.once("connection", resolve))
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("expected a TCP address")
    const client = new WebSocket(`ws://127.0.0.1:${address.port}/`)
    await new Promise((resolve) => client.once("open", resolve))
    expect(client).toBeInstanceOf(WebSocket)
    expect(await accepted).toBeInstanceOf(WebSocket)
    expect(WebSocket.OPEN).toBe(1)
    client.terminate()
    await new Promise((resolve) => server.close(resolve))
  })
})

describe("matching", () => {
  test("rule names the blocked production hosts and nothing else", () => {
    expect(NetworkGuard.rule("praex.ai")).toBe("praex.ai")
    expect(NetworkGuard.rule("api.praex.ai")).toBe("*.praex.ai")
    expect(NetworkGuard.rule("a.b.praex.ai")).toBe("*.praex.ai")
    expect(NetworkGuard.rule("praex-gateway-1.us-central1.run.app")).toBe("*.run.app")
    expect(NetworkGuard.rule("notpraex.ai")).toBeUndefined()
    expect(NetworkGuard.rule("praex.ai.example.com")).toBeUndefined()
    expect(NetworkGuard.rule("example.com")).toBeUndefined()
  })

  test("host is the parsed hostname, lower case, never a substring of the URL", () => {
    expect(NetworkGuard.host("https://example.com/?u=praex.ai")).toBe("example.com")
    expect(NetworkGuard.host("https://praex.ai@example.com/")).toBe("example.com")
    expect(NetworkGuard.host("https://user@praex.ai/")).toBe("praex.ai")
    expect(NetworkGuard.host("HTTPS://PRAEX.AI./x")).toBe("praex.ai")
    expect(NetworkGuard.host(new URL("wss://Chat.Praex.AI/"))).toBe("chat.praex.ai")
    expect(NetworkGuard.host(new Request("http://[::1]:3000/"))).toBe("::1")
    expect(NetworkGuard.host("http://127.1/")).toBe("127.0.0.1")
    expect(NetworkGuard.host("file:///etc/hosts")).toBeUndefined()
    expect(NetworkGuard.host("data:text/plain,praex.ai")).toBeUndefined()
    expect(NetworkGuard.host("not a url")).toBeUndefined()
  })

  test("loopback is 127.0.0.0/8, ::1 and localhost", () => {
    expect(["127.0.0.1", "127.5.6.7", "::1", "localhost"].every(NetworkGuard.loopback)).toBe(true)
    expect(["128.0.0.1", "0.0.0.0", "10.0.0.1", "example.com", "localhost.example.com"].some(NetworkGuard.loopback)).toBe(
      false,
    )
  })
})

describe("logging", () => {
  test("logs other non-loopback hosts once each and never calls fetch for a blocked host", async () => {
    await using tmp = await tmpdir()
    const log = path.join(tmp.path, "data", "network-hosts.txt")
    const guard = NetworkGuard.create({ log })
    const calls: string[] = []
    const original = Object.assign(
      async (input: string | URL | Request) => {
        calls.push(String(input instanceof Request ? input.url : input))
        return new Response("fake")
      },
      { preconnect: () => {} },
    )
    const guarded = NetworkGuard.wrapFetch(original, guard)

    expect(await guarded("https://example.com/a").then((response) => response.text())).toBe("fake")
    await guarded(new URL("https://EXAMPLE.com/b"))
    await guarded(new Request("https://example.org/"))
    await guarded("http://127.0.0.1:4096/")
    await guarded("http://localhost:4096/")
    await guarded("http://[::1]:4096/")
    await expect(guarded("https://praex.ai/x")).rejects.toBeInstanceOf(NetworkGuard.BlockedError)
    await expect(guarded(gateway)).rejects.toBeInstanceOf(NetworkGuard.BlockedError)

    expect(calls).toHaveLength(6)
    expect(await Bun.file(log).text()).toBe("example.com\nexample.org\n")
    expect(guarded.preconnect).toBe(original.preconnect)
  })

  test("finish moves a non-empty log to the given path and skips an empty one", async () => {
    await using tmp = await tmpdir()
    const log = path.join(tmp.path, "data", "network-hosts.txt")
    const target = path.join(tmp.path, "network-hosts-kept.txt")
    const guard = NetworkGuard.create({ log })

    expect(guard.finish(target)).toBeUndefined()
    expect(await Bun.file(target).exists()).toBe(false)

    expect(guard.check("fetch", "https://example.net/")).toBeUndefined()
    expect(guard.finish(target)).toBe(target)
    expect(await fs.readFile(target, "utf8")).toBe("example.net\n")
    expect(await Bun.file(log).exists()).toBe(false)
  })

  test("wrapSocket refuses blocked hosts, logs others and keeps the class shape", async () => {
    await using tmp = await tmpdir()
    const log = path.join(tmp.path, "network-hosts.txt")
    const Socket = NetworkGuard.wrapSocket(FakeWebSocket, NetworkGuard.create({ log }), "WebSocket")

    expect(() => new Socket("wss://praex.ai/")).toThrow('"praex.ai"')
    const socket = new Socket("wss://socket.example.com/", { headers: { a: "b" } })
    expect(socket).toBeInstanceOf(Socket)
    expect(socket).toBeInstanceOf(FakeWebSocket)
    expect(socket.url).toBe("wss://socket.example.com/")
    expect(Socket.OPEN).toBe(1)
    expect(await Bun.file(log).text()).toBe("socket.example.com\n")
  })
})
