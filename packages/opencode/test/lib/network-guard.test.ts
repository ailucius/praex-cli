import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import WebSocket, { WebSocketServer } from "ws"
import { tmpdir } from "../fixture/fixture"
import { FakeWebSocket } from "./websocket"
import { NetworkGuard } from "./network-guard"

// Fail closed: the tests below name production hosts and rely on test/preload.ts having installed the guard. Run
// any other way (an explicit path from the repo root skips the package bunfig), the file must not run at all.
function installedGuard() {
  const guard = NetworkGuard.installed()
  if (guard) return guard
  throw new Error("network guard not installed: run this file from packages/opencode so test/preload.ts loads")
}
const guard = installedGuard()

// Hosts below are never reached: the guard refuses them before any DNS lookup or connection.
const gateway = "https://praex-gateway-000000000000.us-central1.run.app/v1/models"
// packages/opencode: its bunfig.toml preload is what makes `bun run --preload` drop the guard.
const packageDir = path.resolve(import.meta.dir, "../..")

// The run's own host log (test/preload.ts), which children inherit through NetworkGuard.logEnv. Every host this file
// names on purpose must stay out of it: it keeps one line per host, so a deliberate "refused praex.ai" here would
// swallow a real silent refusal of praex.ai anywhere else in the run, and the end-of-run line would print every time.
const runLog = process.env[NetworkGuard.logEnv] ?? ""
const deliberate = [
  "praex.ai",
  "api.praex.ai",
  "chat.praex.ai",
  "praex-gateway-000000000000.us-central1.run.app",
  "praex-relay-000000000000.us-central1.run.app",
  "child.example.invalid",
]
// What the run's log held before this file, so the last test reads only what this file added.
let runLogBefore = 0
beforeAll(async () => {
  runLogBefore = (await Bun.file(runLog).exists()) ? (await Bun.file(runLog).text()).length : 0
})

describe("installed by test/preload.ts", () => {
  // Each test's lines go to a log of its own, removed with its temp folder, never to the run's log.
  let tmp: Awaited<ReturnType<typeof tmpdir>>
  let log = ""
  let restore = () => {}
  beforeEach(async () => {
    tmp = await tmpdir()
    log = path.join(tmp.path, "network-hosts.txt")
    restore = guard.divert(log)
  })
  afterEach(async () => {
    restore()
    await tmp[Symbol.asyncDispose]()
  })
  const logged = async () => ((await Bun.file(log).exists()) ? Bun.file(log).text() : "")

  test("fetch to praex.ai rejects with the guard error naming the rule and the host", async () => {
    const error = await fetch("https://praex.ai/x").catch((error: unknown) => error)
    expect(error).toBeInstanceOf(NetworkGuard.BlockedError)
    expect(error).toMatchObject({ host: "praex.ai", rule: "praex.ai" })
    expect(String(error)).toContain('"praex.ai"')
    expect(await logged()).toBe("refused praex.ai\n")
  })

  test("fetch to a run.app host rejects with the guard error", async () => {
    const error = await fetch(gateway).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(NetworkGuard.BlockedError)
    expect(error).toMatchObject({ host: "praex-gateway-000000000000.us-central1.run.app", rule: "*.run.app" })
    expect(await logged()).toBe("refused praex-gateway-000000000000.us-central1.run.app\n")
  })

  test("fetch refuses every input form: string, URL and Request", async () => {
    await expect(fetch("https://api.praex.ai/v1")).rejects.toMatchObject({ rule: "*.praex.ai" })
    await expect(fetch(new URL("HTTPS://API.Praex.AI./v1"))).rejects.toMatchObject({ host: "api.praex.ai" })
    await expect(fetch(new Request("https://praex.ai/cli-auth", { method: "POST" }))).rejects.toMatchObject({
      rule: "praex.ai",
    })
    // Bun's fetch also takes a plain object with a url. Checked first through the installed guard around a stub, so
    // a guard that let it through would hit the stub, not the network.
    const sent: unknown[] = []
    const stub = NetworkGuard.wrapFetch(async (input: unknown) => (sent.push(input), new Response("sent")), guard)
    const viaStub = await stub({ url: "https://chat.praex.ai/x" }).catch((error: unknown) => error)
    expect(viaStub).toMatchObject({ host: "chat.praex.ai" })
    expect(sent).toEqual([])
    // fetch's types take no plain object, so the installed fetch is called through Reflect.apply.
    const viaFetch: unknown = await Promise.resolve(
      Reflect.apply(fetch, globalThis, [{ url: "https://praex.ai/x" }]),
    ).catch((error: unknown) => error)
    expect(viaFetch).toMatchObject({ rule: "praex.ai" })
    expect(await logged()).toBe("refused api.praex.ai\nrefused praex.ai\nrefused chat.praex.ai\n")
  })

  test("fetch refuses asynchronously, like a network failure", async () => {
    const pending = fetch("https://praex.ai/x")
    expect(pending).toBeInstanceOf(Promise)
    await expect(pending).rejects.toBeInstanceOf(NetworkGuard.BlockedError)
    expect(await logged()).toBe("refused praex.ai\n")
  })

  test("fetch keeps its own properties", () => {
    expect(typeof fetch.preconnect).toBe("function")
    expect(fetch.name).toBe("fetch")
  })

  test("fetch to loopback still works", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") })
    expect(await fetch(`http://127.0.0.1:${server.port}/`).then((response) => response.text())).toBe("ok")
    expect(await fetch(`http://localhost:${server.port}/`).then((response) => response.text())).toBe("ok")
    expect(await logged()).toBe("")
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
    expect(await logged()).toBe("refused praex.ai\nrefused praex-relay-000000000000.us-central1.run.app\n")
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
    expect(await logged()).toBe("refused praex.ai\nrefused chat.praex.ai\n")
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
    expect(NetworkGuard.host({ url: "https://praex.ai/x" })).toBe("praex.ai")
    expect(NetworkGuard.host({ url: new URL("wss://Chat.Praex.AI/") })).toBe("chat.praex.ai")
    expect(NetworkGuard.host("http://127.1/")).toBe("127.0.0.1")
    expect(NetworkGuard.host("file:///etc/hosts")).toBeUndefined()
    expect(NetworkGuard.host("data:text/plain,praex.ai")).toBeUndefined()
    expect(NetworkGuard.host("not a url")).toBeUndefined()
  })

  test("local is 127.0.0.0/8, ::1, localhost and the any-addresses 0.0.0.0 and ::", () => {
    expect(NetworkGuard.host("http://[::]:4096/")).toBe("::")
    expect(["127.0.0.1", "127.5.6.7", "::1", "localhost", "0.0.0.0", "::"].every(NetworkGuard.local)).toBe(true)
    expect(
      ["128.0.0.1", "0.0.0.1", "10.0.0.1", "::2", "example.com", "localhost.example.com"].some(NetworkGuard.local),
    ).toBe(false)
  })
})

describe("logging", () => {
  test("logs other non-loopback hosts and refused hosts once each, and never calls fetch for a blocked host", async () => {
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
    await guarded("http://0.0.0.0:4096/")
    await guarded("http://[::]:4096/")
    await expect(guarded("https://praex.ai/x")).rejects.toBeInstanceOf(NetworkGuard.BlockedError)
    await expect(guarded(gateway)).rejects.toBeInstanceOf(NetworkGuard.BlockedError)
    await expect(guarded("https://PRAEX.ai/again")).rejects.toBeInstanceOf(NetworkGuard.BlockedError)

    expect(calls).toHaveLength(8)
    expect(await Bun.file(log).text()).toBe(
      "example.com\nexample.org\nrefused praex.ai\nrefused praex-gateway-000000000000.us-central1.run.app\n",
    )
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

  test("finish keeps a log that holds only refusals, so a silently caught refusal still shows", async () => {
    await using tmp = await tmpdir()
    const log = path.join(tmp.path, "network-hosts.txt")
    const target = path.join(tmp.path, "network-hosts-kept.txt")
    const guard = NetworkGuard.create({ log })

    expect(guard.check("fetch", "https://praex.ai/models/api.json")).toBeInstanceOf(NetworkGuard.BlockedError)
    expect(guard.finish(target)).toBe(target)
    expect(await fs.readFile(target, "utf8")).toBe("refused praex.ai\n")
  })

  test("divert sends lines to another log until restored; a host logged there still reaches the first log", async () => {
    await using tmp = await tmpdir()
    const main = path.join(tmp.path, "network-hosts.txt")
    const side = path.join(tmp.path, "deliberate.txt")
    const guard = NetworkGuard.create({ log: main })

    const restore = guard.divert(side)
    expect(guard.check("fetch", "https://praex.ai/x")).toBeInstanceOf(NetworkGuard.BlockedError)
    guard.check("fetch", "https://example.com/")
    restore()
    expect(guard.check("fetch", "https://praex.ai/y")).toBeInstanceOf(NetworkGuard.BlockedError)

    expect(await Bun.file(side).text()).toBe("refused praex.ai\nexample.com\n")
    expect(await Bun.file(main).text()).toBe("refused praex.ai\n")
  })

  test("finish keeps one line per host when several processes appended the same host", async () => {
    await using tmp = await tmpdir()
    const log = path.join(tmp.path, "network-hosts.txt")
    const target = path.join(tmp.path, "network-hosts-kept.txt")
    const parent = NetworkGuard.create({ log })
    const child = NetworkGuard.create({ log })

    parent.check("fetch", "https://example.net/")
    child.check("fetch", "https://example.net/other")
    child.check("ws", "wss://example.org/")
    expect(await Bun.file(log).text()).toBe("example.net\nexample.net\nexample.org\n")

    expect(parent.finish(target)).toBe(target)
    expect(await fs.readFile(target, "utf8")).toBe("example.net\nexample.org\n")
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
    expect(await Bun.file(log).text()).toBe("refused praex.ai\nsocket.example.com\n")
  })
})

// Spawned CLI processes skip test/preload.ts; they get the guard through `bun --preload <NetworkGuard.preload>`.
describe("spawned processes", () => {
  // Children refused on purpose log to a file of the test's own, not to the run's log they would inherit.
  test("a child started with the guard preload refuses praex.ai and names the rule", async () => {
    await using tmp = await tmpdir()
    const log = path.join(tmp.path, "network-hosts.txt")
    const result = await child(["https://praex.ai/x"], { [NetworkGuard.logEnv]: log }, packageDir)
    expect(result.output).toContain('network guard refused fetch to "praex.ai": rule "praex.ai"')
    expect(result.code).toBe(1)
    expect(await Bun.file(log).text()).toBe("refused praex.ai\n")
  })

  test("a child started from a folder without bunfig.toml is guarded too", async () => {
    await using tmp = await tmpdir()
    const log = path.join(tmp.path, "network-hosts.txt")
    const result = await child([gateway], { [NetworkGuard.logEnv]: log }, tmp.path)
    expect(result.output).toContain('rule "*.run.app"')
    expect(result.code).toBe(1)
    expect(await Bun.file(log).text()).toBe("refused praex-gateway-000000000000.us-central1.run.app\n")
  })

  test("a child started with the guard preload still reaches a loopback server", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("child ok") })
    const result = await child([`http://127.0.0.1:${server.port}/`])
    expect(result.output).toContain("child ok")
    expect(result.code).toBe(0)
  })

  test("other hosts a child reaches, and hosts it was refused, go into the log named by the parent", async () => {
    await using tmp = await tmpdir()
    const log = path.join(tmp.path, "network-hosts.txt")
    // "abort" cancels the request before it starts, so the host only reaches the guard's log.
    await child(["https://child.example.invalid/x", "abort"], { [NetworkGuard.logEnv]: log })
    await child(["http://0.0.0.0:1/", "abort"], { [NetworkGuard.logEnv]: log })
    await child(["https://praex.ai/x"], { [NetworkGuard.logEnv]: log })
    expect(await Bun.file(log).text()).toBe("child.example.invalid\nrefused praex.ai\n")
  })

  // Every CLI spawn builds its argv with NetworkGuard.bunArgs, so a builder that drops the guard fails here.
  test("bunArgs gives a guarded child when started from a temp folder", async () => {
    await using tmp = await tmpdir()
    expect(await probe(tmp.path)).toBe("guarded")
  })

  test("bunArgs gives a guarded child when started from packages/opencode, which has a bunfig preload", async () => {
    expect(await probe(packageDir)).toBe("guarded")
  })

  test("the child script refuses to fetch when started without the guard preload", async () => {
    const fixture = path.join(import.meta.dir, "../fixture/network-guard-child.ts")
    const proc = Bun.spawn([process.execPath, fixture, "http://127.0.0.1:1/"], { stdout: "pipe", stderr: "pipe" })
    expect(await new Response(proc.stderr).text()).toContain("network guard not installed")
    expect(await proc.exited).toBe(3)
  })

  test("test/preload.ts hands its log path to children", () => {
    expect(process.env[NetworkGuard.logEnv]).toEndWith("network-hosts.txt")
  })
})

describe("fail closed", () => {
  test("this file refuses to load when test/preload.ts did not install the guard", async () => {
    // An explicit path from the repo root skips the package bunfig, so test/preload.ts does not load. Only a test
    // with no network access is selected, so nothing would leave the machine even if the load check were gone.
    const proc = Bun.spawn(
      [process.execPath, "test", "./packages/opencode/test/lib/network-guard.test.ts", "-t", "local is 127"],
      { cwd: path.resolve(packageDir, "../.."), stdout: "pipe", stderr: "pipe" },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(stdout + stderr).toContain("network guard not installed")
    expect(code).not.toBe(0)
  })
})

// Last in the file, so every test above (and every child it spawned) has finished.
describe("the run's own log", () => {
  test("gains none of the hosts this file reaches or refuses on purpose", async () => {
    expect(runLog).toEndWith("network-hosts.txt")
    const file = Bun.file(runLog)
    const added = (await file.exists()) ? (await file.text()).slice(runLogBefore).split("\n").filter(Boolean) : []
    const ours = added.filter((line) => deliberate.includes(line.replace(/^refused /, "")))
    expect(ours).toEqual([])
  })
})

// Prints "guarded" when the child started through NetworkGuard.bunArgs has the guard installed.
async function probe(cwd: string) {
  const entry = path.join(import.meta.dir, "../fixture/network-guard-probe.ts")
  const proc = Bun.spawn([process.execPath, ...NetworkGuard.bunArgs(entry, "--conditions=browser")], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  expect(code).toBe(0)
  return stdout.trim()
}

// The fixture itself exits 3 without sending anything when the guard is not installed in the child.
async function child(args: string[], env?: Record<string, string>, cwd?: string) {
  if (!(await Bun.file(NetworkGuard.preload).exists())) throw new Error("guard preload missing")
  const fixture = path.join(import.meta.dir, "../fixture/network-guard-child.ts")
  const proc = Bun.spawn([process.execPath, ...NetworkGuard.bunArgs(fixture), ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, output: stdout + stderr }
}
