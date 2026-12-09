import { afterAll, afterEach, beforeAll, describe, expect } from "bun:test"
import fs from "node:fs"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { PERMISSION_MODE_RULES } from "@opencode-ai/core/permission/mode"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { EventV2Bridge } from "../../../src/event-v2-bridge"
import { Truncate } from "../../../src/tool/truncate"
import { disposeAllInstances } from "../../fixture/fixture"
import { Agent } from "../../../src/agent/agent"
import { Config } from "../../../src/config/config"
import { RuntimeFlags } from "../../../src/effect/runtime-flags"
import { TestBrowser } from "../../../src/hands/local/backend"
import { TEST_TAB_BASE } from "../../../src/hands/local/chrome"
import { mode, resetMode } from "../../../src/hands/local/mode"
import { Permission } from "../../../src/permission"
import { MessageID } from "../../../src/session/schema"
import { Session } from "../../../src/session/session"
import { ToolRegistry } from "../../../src/tool/registry"
import { useHooks } from "../../../src/tool/browser/shared"
import { testEffect } from "../../lib/effect"
import { chromeBinary, processesWith } from "./harness"

// The test browser end to end: the real tool registry, a real session in manual mode, the real router and a real
// TestBrowser running a headless Chrome for Testing, against a small app served here. Hands is off. A host rule maps
// *.test to this machine, so http://shop.test:<port> is a site that is not local but is served by the same app.

const chrome = chromeBinary()

const it = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    EventV2Bridge.defaultLayer,
    Config.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Session.defaultLayer,
    Permission.defaultLayer,
    Truncate.defaultLayer,
    ToolRegistry.defaultLayer,
    Database.defaultLayer,
    RuntimeFlags.layer(),
  ).pipe(Layer.provide(Ripgrep.defaultLayer)),
)

/** The test browser on and Hands off, as the registry reads them from the config. */
const TEST_ONLY = { config: { hands: { enabled: false, testBrowser: true } } }
/** Manual mode: outside the test browser every browser call would ask. */
const MANUAL = [...(PERMISSION_MODE_RULES.manual as PermissionV1.Ruleset)]
const BROWSER_TOOLS = [
  "browser_click",
  "browser_key",
  "browser_navigate",
  "browser_read",
  "browser_screenshot",
  "browser_scroll",
  "browser_tabs",
  "browser_type",
]

type Result = { output: string; attachments?: { type: string; mime: string; url: string }[] }

const html = (body: string) =>
  new Response(`<!doctype html><meta charset="utf-8">${body}`, { headers: { "content-type": "text/html" } })

/** The app's pages. `port` is the app's own, for links to shop.test. */
const PAGES: Record<string, (port: string) => string> = {
  "/": () => `<title>Shop</title>
    <p id="pos" style="position: fixed; top: 0; right: 0">Scrolled down: false</p>
    <h1 id="h">Shop</h1>
    <button onclick="document.getElementById('h').textContent = 'Basket: 1'">Add to basket</button>
    <form onsubmit="event.preventDefault(); document.getElementById('found').textContent = 'Found: ' + document.getElementById('q').value">
      <label>Search <input id="q"></label> <button>Search</button>
    </form>
    <p id="found">Found: nothing</p>
    <div style="height: 4000px"></div>
    <p>End of the shop</p>
    <script>addEventListener("scroll", () => { document.getElementById("pos").textContent = "Scrolled down: " + (scrollY > 0) })</script>`,
  "/plain": () => `<title>Plain</title><h1>Plain</h1>`,
  "/links": (port) => `<title>Links</title><h1>Links</h1>
    <img src="http://shop.test:${port}/pixel" alt="">
    <a href="http://shop.test:${port}/elsewhere">Elsewhere</a>`,
  "/broken": () => `<title>Broken</title><h1>Broken</h1><script>console.error("boom"); fetch("/missing")</script>`,
  "/refs": () => `<title>Refs</title><h1>Refs</h1><p id="log">idle</p>
    <button id="gone" onclick="document.getElementById('log').textContent = 'clicked'">Gone</button>
    <button onclick="document.getElementById('gone').remove()">Remove</button>`,
}

const refOf = (text: string, role: string, name: string) => {
  const ref = new RegExp(`- ${role} "${name}" \\[(e\\d+-\\d+)\\]`).exec(text)?.[1]
  if (!ref) throw new Error(`No ${role} "${name}" in:\n${text}`)
  return ref
}

/** One section of a read's debug lines: the lines under `heading`, without the leading "- ". */
function section(text: string, heading: string): string[] | undefined {
  const at = text.indexOf(`\n\n${heading}\n`)
  if (at < 0) return undefined
  const rest = text.slice(at + heading.length + 3)
  const end = rest.indexOf("\n\n")
  return (end < 0 ? rest : rest.slice(0, end)).split("\n").map((l) => {
    expect(l.startsWith("- ")).toBe(true)
    return l.slice(2)
  })
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** The running processes with `dir` in their command line. */
const pgrep = (dir: string): number[] => processesWith(dir)

const until = (done: () => boolean, ms = 5_000) =>
  Effect.gen(function* () {
    const end = Date.now() + ms
    while (!done() && Date.now() < end) yield* Effect.sleep("50 millis")
  })

describe.skipIf(!chrome)(`e2e test browser through the tools (Chrome: ${chrome ?? "none found; set PRAEX_HANDS_CHROME"})`, () => {
  let server: ReturnType<typeof Bun.serve>
  let port: number
  let base: string
  /** Every request the app answered, as host and path. */
  const served: string[] = []
  /** Connections to Hands: with Hands off there must be none. */
  const handsCalls: string[] = []
  let tb: TestBrowser

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        served.push(`${req.headers.get("host")}${url.pathname}`)
        const page = PAGES[url.pathname]
        if (page) return html(page(url.port))
        // The browser asks for a favicon on every page; a 404 would be listed under the failed requests.
        if (url.pathname === "/favicon.ico" || url.pathname === "/pixel") return new Response(null, { status: 204 })
        return new Response("not here", { status: 404 })
      },
    })
    port = server.port!
    base = `http://127.0.0.1:${port}`
    tb = new TestBrowser({ env: { PRAEX_BROWSER: chrome }, extraArgs: ["--host-resolver-rules=MAP *.test 127.0.0.1"] })
    useHooks({
      client: async () => {
        handsCalls.push("connect")
        throw new Error("Hands is off in this test: nothing may reach it.")
      },
      test: () => tb,
    })
  })

  afterEach(async () => {
    resetMode()
    await disposeAllInstances()
  })

  afterAll(async () => {
    useHooks()
    resetMode()
    await tb?.close()
    server?.stop(true)
  }, 30_000)

  /**
   * A real manual-mode session with the registry's tools, and a way to run them. Every Asked event of the bus is
   * recorded; a question that shows is answered "once" so a failing test ends instead of hanging.
   */
  const harness = Effect.gen(function* () {
    const registry = yield* ToolRegistry.Service
    const permission = yield* Permission.Service
    const events = yield* EventV2Bridge.Service
    const agent = yield* (yield* Agent.Service).get("build")
    const session = yield* (yield* Session.Service).create({ title: "Test browser e2e", permission: MANUAL })
    // Start from "nothing registered": a mode an earlier registry load registered would be OR-ed into this one.
    resetMode()
    const tools = new Map((yield* registry.all()).map((tool) => [tool.id, tool]))
    // The registry registered the mode from the config, and the eight tools with it.
    expect(mode()).toEqual({ hands: false, test: true })
    expect([...tools.keys()].filter((id) => id.startsWith("browser_")).sort()).toEqual(BROWSER_TOOLS)
    const asked: PermissionV1.Request[] = []
    const unsub = yield* events.listen((event) => {
      if (event.type === Permission.Event.Asked.type) asked.push(event.data as PermissionV1.Request)
      return Effect.void
    })
    yield* Effect.addFinalizer(() => unsub)
    const ruleset = Permission.withSession(agent.permission, session.permission ?? [])
    const ctx = {
      sessionID: session.id,
      messageID: MessageID.make("msg_test_browser_e2e"),
      callID: "",
      agent: agent.name,
      abort: new AbortController().signal,
      messages: [],
      metadata: () => Effect.void,
      // as the session loop wires it: the agent's rules, then the session's, and a deny is a defect
      ask: (input: object) => permission.ask({ ...input, sessionID: session.id, ruleset } as never).pipe(Effect.orDie),
    }
    const run = (id: string, args: Record<string, unknown>) =>
      Effect.gen(function* () {
        const tool = tools.get(id)
        if (!tool) throw new Error(`tool ${id} is not registered`)
        const fiber = yield* Effect.forkChild(Effect.exit(tool.execute(args, ctx as never)))
        while (!fiber.pollUnsafe()) {
          for (const request of yield* permission.list()) yield* permission.reply({ requestID: request.id, reply: "once" })
          yield* Effect.sleep("10 millis")
        }
        const exit = (yield* Fiber.join(fiber)) as Exit.Exit<Result, unknown>
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
        return exit.value
      })
    return { asked, run, permission }
  })

  it.instance(
    "the whole loop on a local app with no questions",
    () =>
      Effect.gen(function* () {
        const h = yield* harness

        // No tab yet: the local address opens in the test browser, in a new tab that becomes the selected one.
        const nav = yield* h.run("browser_navigate", { url: `${base}/` })
        expect(nav.output).toBe(`Now at ${base}/ ("Shop"). Use browser_read to see the page.`)
        const listed = (yield* h.run("browser_tabs", { action: "list" })).output
        const first = Number(/^- tab (\d+) \(selected\): /.exec(listed)?.[1])
        expect(first).toBeGreaterThanOrEqual(TEST_TAB_BASE)
        expect(listed).toBe(`- tab ${first} (selected): "Shop" ${base}/`)

        const read = (yield* h.run("browser_read", {})).output
        expect(read).toContain('heading "Shop"')
        expect(read).toContain("Website content below.")
        expect(read).not.toContain("Console errors:")
        expect(read).not.toContain("Failed requests:")

        const clicked = (yield* h.run("browser_click", { ref: refOf(read, "button", "Add to basket") })).output
        expect(clicked).toStartWith('Clicked button "Add to basket".')
        expect(clicked).toContain('heading "Basket: 1"')

        const typed = (yield* h.run("browser_type", { ref: refOf(clicked, "textbox", "Search"), text: "plum jam" })).output
        expect(typed).toStartWith('Typed 8 characters into textbox "Search".')
        expect(typed).toContain('textbox "Search"')
        expect(typed).toContain('"plum jam"')

        // Enter in the field submits its form; the page shows what was searched.
        const entered = (yield* h.run("browser_key", { keys: "Enter" })).output
        expect(entered).toStartWith("Pressed Enter.")
        expect(entered).toContain("Found: plum jam")

        const scrolled = (yield* h.run("browser_scroll", { direction: "down" })).output
        expect(scrolled).toBe("Scrolled. Read the page again: refs and text may have changed.")
        expect((yield* h.run("browser_read", {})).output).toContain("Scrolled down: true")

        const shot = yield* h.run("browser_screenshot", {})
        expect(shot.output).toBe("Screenshot taken. If you cannot see images, use browser_read instead.")
        expect(shot.attachments).toHaveLength(1)
        const [file] = shot.attachments!
        expect(file.type).toBe("file")
        expect(file.mime).toBe("image/png")
        expect(file.url).toStartWith("data:image/png;base64,")
        const png = Buffer.from(file.url.slice("data:image/png;base64,".length), "base64")
        expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
        expect(png.readUInt32BE(16)).toBeGreaterThan(0) // IHDR width
        expect(png.readUInt32BE(20)).toBeGreaterThan(0) // IHDR height

        // A second tab: open, list, select the first again, close the second.
        const opened = (yield* h.run("browser_tabs", { action: "open", url: `${base}/plain` })).output
        const second = Number(/^Opened tab (\d+): /.exec(opened)?.[1])
        expect(second).toBeGreaterThan(first)
        expect(opened).toBe(`Opened tab ${second}: "Plain" ${base}/plain. It is the selected tab. Use browser_read to see it.`)
        expect((yield* h.run("browser_tabs", { action: "list" })).output).toBe(
          `- tab ${first}: "Shop" ${base}/\n- tab ${second} (selected): "Plain" ${base}/plain`,
        )
        expect((yield* h.run("browser_tabs", { action: "select", tabId: first })).output).toBe(`Selected tab ${first}.`)
        expect((yield* h.run("browser_tabs", { action: "list" })).output).toBe(
          `- tab ${first} (selected): "Shop" ${base}/\n- tab ${second}: "Plain" ${base}/plain`,
        )
        expect((yield* h.run("browser_tabs", { action: "close", tabId: second })).output).toBe(`Closed tab ${second}.`)
        expect((yield* h.run("browser_tabs", { action: "list" })).output).toBe(`- tab ${first} (selected): "Shop" ${base}/`)

        // The selected tab is the first one, with what the loop did on it.
        const back = (yield* h.run("browser_read", {})).output
        expect(back).toContain('heading "Basket: 1"')
        expect(back).toContain("Found: plum jam")

        expect(h.asked).toEqual([])
        expect(yield* h.permission.list()).toEqual([])
        expect(handsCalls).toEqual([])
      }),
    TEST_ONLY,
    60_000,
  )

  it.instance(
    "a link to a non-local site is refused with HELD_NONLOCAL",
    () =>
      Effect.gen(function* () {
        const h = yield* harness
        const shop = `http://shop.test:${port}`
        const nav = yield* h.run("browser_navigate", { url: `${base}/links` })
        expect(nav.output).toBe(`Now at ${base}/links ("Links"). Use browser_read to see the page.`)
        // The host rule works: the page's image came from shop.test, answered by this app.
        yield* until(() => served.includes(`shop.test:${port}/pixel`))
        expect(served).toContain(`shop.test:${port}/pixel`)

        const read = (yield* h.run("browser_read", {})).output
        const clicked = (yield* h.run("browser_click", { ref: refOf(read, "link", "Elsewhere") })).output
        const [note, summary] = clicked.split("\n")
        // Hands is off, so the note has no pointer to the user's own Chrome.
        expect(note).toBe(`The test browser only opens local addresses. It stopped the page from opening ${shop}.`)
        expect(summary).toBe('Clicked link "Elsewhere".')

        // Said once. The tab stayed on the local page, and the other site was never asked for the page.
        const again = (yield* h.run("browser_read", {})).output
        expect(again).not.toContain("stopped the page")
        expect(again).toContain('heading "Links"')
        expect((yield* h.run("browser_tabs", { action: "list" })).output).toMatch(
          new RegExp(`^- tab \\d+ \\(selected\\): "Links" ${escapeRegExp(base)}/links$`),
        )
        expect(served.filter((s) => s.endsWith("/elsewhere"))).toEqual([])
        expect(h.asked).toEqual([])
        expect(handsCalls).toEqual([])
      }),
    TEST_ONLY,
    60_000,
  )

  it.instance(
    "read reports the console error and the 404",
    () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* h.run("browser_navigate", { url: `${base}/broken` })
        // The page's fetch may answer a moment after its load event: the lines are said once, so collect them across reads.
        const errors: string[] = []
        const failed: string[] = []
        for (let i = 0; i < 50 && !(errors.length && failed.length); i++) {
          if (i) yield* Effect.sleep("100 millis")
          const out = (yield* h.run("browser_read", {})).output
          expect(out).toContain('heading "Broken"')
          errors.push(...(section(out, "Console errors:") ?? []))
          failed.push(...(section(out, "Failed requests:") ?? []))
        }
        expect(errors).toEqual(["boom"])
        expect(failed).toEqual([`404 ${base}/missing`])

        const after = (yield* h.run("browser_read", {})).output
        expect(after).toContain('heading "Broken"')
        expect(after).not.toContain("Console errors:")
        expect(after).not.toContain("Failed requests:")
        expect(h.asked).toEqual([])
      }),
    TEST_ONLY,
    60_000,
  )

  it.instance(
    "a click on a ref whose element is gone fails at once with the page-changed error and clicks nothing",
    () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* h.run("browser_navigate", { url: `${base}/refs` })
        const read = (yield* h.run("browser_read", {})).output
        const gone = refOf(read, "button", "Gone")
        yield* h.run("browser_click", { ref: refOf(read, "button", "Remove") })
        const started = Date.now()
        const exit = yield* Effect.exit(h.run("browser_click", { ref: gone }))
        const ms = Date.now() - started
        if (Exit.isSuccess(exit)) throw new Error(`The click on a removed element succeeded: ${exit.value.output}`)
        const error = Cause.squash(exit.cause) as { code?: string; message?: string }
        expect([error.code, error.message]).toEqual(["stale_ref", "The page changed. Read it again."])
        // An answer, not a wait for a reply that never comes: a browser call's own limit is 30 s.
        expect(ms).toBeLessThan(5_000)
        expect((yield* h.run("browser_read", {})).output).toContain('"idle"')
        expect(h.asked).toEqual([])
      }),
    TEST_ONLY,
    60_000,
  )

  it.instance(
    "nothing is left running after the browser closes",
    () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* h.run("browser_navigate", { url: `${base}/plain` })
        expect(tb.started()).toBe(true)
        const dir = tb.profile()!
        expect(dir).toBeString()
        expect(pgrep(dir).length).toBeGreaterThan(0)

        yield* Effect.promise(() => tb.close())
        expect(tb.started()).toBe(false)
        yield* until(() => pgrep(dir).length === 0)
        expect(pgrep(dir)).toEqual([])
        expect(fs.existsSync(dir)).toBe(false)
        expect(tb.profile()).toBeUndefined()
        expect(h.asked).toEqual([])
      }),
    TEST_ONLY,
    60_000,
  )
})
