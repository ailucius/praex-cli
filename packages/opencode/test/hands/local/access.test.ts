import { afterAll, afterEach, beforeAll, describe, expect } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { PERMISSION_MODE_RULES } from "@opencode-ai/core/permission/mode"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { EventV2Bridge } from "../../../src/event-v2-bridge"
import { Truncate } from "../../../src/tool/truncate"
import { disposeAllInstances } from "../../fixture/fixture"
import { Agent } from "../../../src/agent/agent"
import { deriveSubagentSessionPermission } from "../../../src/agent/subagent-permissions"
import { Config } from "../../../src/config/config"
import { RuntimeFlags } from "../../../src/effect/runtime-flags"
import * as Access from "../../../src/hands/access"
import { HandsError } from "../../../src/hands/errors"
import type { TestBrowser } from "../../../src/hands/local/backend"
import { resetMode, setMode } from "../../../src/hands/local/mode"
import { HANDS_OFF, TEST_TAB_BASE } from "../../../src/hands/local/router"
import type { Event } from "../../../src/hands/protocol"
import { Permission } from "../../../src/permission"
import { MessageID } from "../../../src/session/schema"
import { Session } from "../../../src/session/session"
import { ToolRegistry } from "../../../src/tool/registry"
import { useHooks } from "../../../src/tool/browser/shared"
import { testEffect } from "../../lib/effect"

// Quiet permission checks on test-browser tabs, through the real tool registry, the real permission service and real
// sessions. Both browsers are fakes that record their calls.

type Call = { session: string; method: string; params: Record<string, unknown>; opts: unknown }
type Answer = (method: string, params: Record<string, unknown>) => unknown

function fake() {
  const calls: Call[] = []
  const listeners = new Map<string, Set<(e: Event) => void>>()
  const state = { answer: (() => ({})) as Answer }
  return {
    calls,
    answer(fn: Answer) {
      state.answer = fn
    },
    emit(e: Event) {
      for (const fn of [...(listeners.get(e.event) ?? [])]) fn(e)
    },
    on(event: string, fn: (e: Event) => void) {
      const set = listeners.get(event) ?? new Set()
      set.add(fn)
      listeners.set(event, set)
      return () => void set.delete(fn)
    },
    async call<T>(session: string, method: string, params: Record<string, unknown>, opts?: unknown): Promise<T> {
      calls.push({ session, method, params, opts })
      const result = await state.answer(method, params)
      if (result instanceof Error) throw result
      return result as T
    },
  }
}

const hands = fake()
let running = false
const tb = Object.assign(fake(), {
  start: () => void (running = true),
  started: () => running,
  isTab: (id: number) => running && id >= TEST_TAB_BASE,
  close: async () => void (running = false),
})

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

// Until the registration rule for the test browser lands, the eight tools register with Hands on.
const HANDS = { config: { hands: { enabled: true } } }

const MANUAL = [...(PERMISSION_MODE_RULES.manual as PermissionV1.Ruleset)]
const AUTO = [...(PERMISSION_MODE_RULES.auto as PermissionV1.Ruleset)]
/** Every browser call asks (so any question would show), and no guard rule: the session is not interactive. */
const NOT_INTERACTIVE: PermissionV1.Ruleset = [
  { permission: "browser", pattern: "*", action: "ask" },
  { permission: "browser_act", pattern: "*", action: "ask" },
]

const LOCAL = "http://localhost:3000"
const testTabs = (url = `${LOCAL}/`) => ({ tabs: [{ tabId: TEST_TAB_BASE, url, title: "App", selected: true }] })
const handsTab = (url = "https://a.test/") => ({ tabs: [{ tabId: 4, url, title: "A", selected: true }] })
const methods = (calls: Call[]) => calls.map((c) => c.method)
const allowed = (calls: Call[]) => calls.filter((c) => c.method === "origins.allow").map((c) => c.params.origin)
const decided = (calls: Call[]) => calls.filter((c) => c.method === "navigation.decide").map((c) => c.params)

type Asked = { permission: string; patterns: readonly string[]; metadata: Record<string, unknown> }
type ToolExit = Exit.Exit<{ output: string }, unknown>

const output = (exit: ToolExit) => {
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
  return exit.value.output
}
const failure = (exit: ToolExit) => {
  if (!Exit.isFailure(exit)) throw new Error(`expected a failure, got: ${exit.value.output}`)
  return Cause.squash(exit.cause) as Error
}
const until = (done: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200 && !done(); i++) yield* Effect.sleep("10 millis")
  })

/**
 * A real session with `rules`, for `agent` (build by default), and a way to run the registry's tools in it. Every
 * question that shows is recorded and answered "once", as a user would.
 */
const harness = (rules: PermissionV1.Ruleset, agentName = "build") =>
  Effect.gen(function* () {
    const registry = yield* ToolRegistry.Service
    const permission = yield* Permission.Service
    const events = yield* EventV2Bridge.Service
    const agent = yield* (yield* Agent.Service).get(agentName)
    const session = yield* (yield* Session.Service).create({ title: "Local access", permission: rules })
    const tools = new Map((yield* registry.all()).map((tool) => [tool.id, tool]))
    const asked: Asked[] = []
    const unsub = yield* events.listen((event) => {
      if (event.type === Permission.Event.Asked.type) {
        const data = event.data as PermissionV1.Request
        if (data.sessionID === session.id) asked.push(data)
      }
      return Effect.void
    })
    yield* Effect.addFinalizer(() => unsub)
    const ruleset = Permission.withSession(agent.permission, session.permission ?? [])
    const ctx = {
      sessionID: session.id,
      messageID: MessageID.make("msg_local_access"),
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
          for (const request of yield* permission.list())
            if (request.sessionID === session.id) yield* permission.reply({ requestID: request.id, reply: "once" })
          yield* Effect.sleep("10 millis")
        }
        return (yield* Fiber.join(fiber)) as ToolExit
      })
    return { session, ctx, asked, run }
  })

describe("hands.local.access: quiet checks on test-browser tabs", () => {
  beforeAll(() => useHooks({ client: async () => hands as never, test: () => tb as unknown as TestBrowser, installed: () => true }))
  afterAll(() => useHooks())
  afterEach(async () => {
    resetMode()
    running = false
    hands.calls.length = 0
    tb.calls.length = 0
    hands.answer(() => ({}))
    tb.answer(() => ({}))
    await disposeAllInstances()
  })

  it.instance(
    "navigate to localhost opens a test tab with no question, also when not interactive",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        for (const rules of [NOT_INTERACTIVE, MANUAL]) {
          hands.calls.length = 0
          tb.calls.length = 0
          // The selected tab is the user's own (Hands); the test browser has not started.
          hands.answer((m) => (m === "tabs.list" ? handsTab() : {}))
          tb.answer((m, p) => (m === "tabs.open" ? { tabId: TEST_TAB_BASE + 1, url: p.url, title: "App" } : {}))
          const { run, asked } = yield* harness(rules)
          const exit = yield* run("browser_navigate", { url: "http://localhost:5173/app" })
          expect(output(exit)).toBe('Now at http://localhost:5173/app ("App"). Use browser_read to see the page.')
          expect(tb.calls.map((c) => [c.method, c.params])).toEqual([
            ["origins.allow", { origin: "http://localhost:5173" }],
            ["tabs.open", { url: "http://localhost:5173/app" }],
          ])
          // Hands is only listed, and only for a session that may use it.
          expect(methods(hands.calls)).toEqual(rules === MANUAL ? ["tabs.list"] : [])
          expect(asked).toEqual([])
        }
      }),
    HANDS,
  )

  it.instance(
    "the phone view goes to the test browser with the page, alone means the same page again, and never to the user's Chrome",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        const { run } = yield* harness(MANUAL)
        hands.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        tb.answer((m) => (m === "tabs.list" ? testTabs() : { tabId: TEST_TAB_BASE, url: `${LOCAL}/`, title: "App" }))
        const opened = yield* run("browser_navigate", { url: `${LOCAL}/`, view: "phone" })
        expect(output(opened)).toBe(`Now at ${LOCAL}/ ("App"), phone view. Use browser_read to see the page.`)
        expect(tb.calls.filter((c) => c.method === "tabs.open").map((c) => c.params)).toEqual([{ url: `${LOCAL}/`, view: "phone" }])
        tb.start()
        expect(output(yield* run("browser_navigate", { view: "desktop" }))).toContain(", desktop view.")
        expect(tb.calls.filter((c) => c.method === "navigate").map((c) => c.params)).toEqual([
          { tabId: TEST_TAB_BASE, action: "reload", view: "desktop" },
        ])
        tb.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        hands.answer((m) => (m === "tabs.list" ? handsTab() : {}))
        yield* run("browser_tabs", { action: "select", tabId: 4 })
        for (const args of [{ view: "phone" }, { url: "https://a.test/", view: "phone" }])
          expect(failure(yield* run("browser_navigate", args)).message).toContain("local addresses")
        expect(methods(hands.calls)).not.toContain("navigate")
      }),
    HANDS,
  )

  it.instance(
    "the speed check runs in the test browser, alone means the same page again, and its text comes with the answer",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        const { run } = yield* harness(MANUAL)
        hands.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        tb.answer((m) => (m === "tabs.list" ? testTabs() : { tabId: TEST_TAB_BASE, url: `${LOCAL}/`, title: "App", speed: "Speed:\n- 1 request, 1 KB." }))
        const opened = yield* run("browser_navigate", { url: `${LOCAL}/`, speed: true })
        expect(output(opened)).toBe(`Now at ${LOCAL}/ ("App"). Use browser_read to see the page.\n\nSpeed:\n- 1 request, 1 KB.`)
        expect(tb.calls.filter((c) => c.method === "tabs.open").map((c) => c.params)).toEqual([{ url: `${LOCAL}/`, speed: true }])
        tb.start()
        yield* run("browser_navigate", { speed: true, view: "phone" })
        yield* run("browser_navigate", { action: "reload", speed: false })
        expect(tb.calls.filter((c) => c.method === "navigate").map((c) => c.params)).toEqual([
          { tabId: TEST_TAB_BASE, action: "reload", view: "phone", speed: true },
          { tabId: TEST_TAB_BASE, action: "reload" },
        ])
        tb.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        hands.answer((m) => (m === "tabs.list" ? handsTab() : {}))
        yield* run("browser_tabs", { action: "select", tabId: 4 })
        for (const args of [{ speed: true }, { url: "https://a.test/", speed: true }])
          expect(failure(yield* run("browser_navigate", args)).message).toContain("local addresses")
        expect(failure(yield* run("browser_navigate", { speed: false })).message).toContain("Give a url")
        expect(methods(hands.calls)).not.toContain("navigate")
      }),
    HANDS,
  )

  it.instance(
    "navigate to localhost opens a test tab while Hands is on but Chrome is not running",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        // Hands' list fails and the test browser has no tab yet: the session simply has no selected tab.
        hands.answer((m) => (m === "tabs.list" ? new HandsError("not_running") : {}))
        tb.answer((m, p) => (m === "tabs.open" ? { tabId: TEST_TAB_BASE + 1, url: p.url, title: "App" } : {}))
        const { run, asked } = yield* harness(MANUAL)
        const exit = yield* run("browser_navigate", { url: "http://localhost:5173/app" })
        expect(output(exit)).toBe('Now at http://localhost:5173/app ("App"). Use browser_read to see the page.')
        expect(tb.calls.map((c) => [c.method, c.params])).toEqual([
          ["origins.allow", { origin: "http://localhost:5173" }],
          ["tabs.open", { url: "http://localhost:5173/app" }],
        ])
        expect(methods(hands.calls)).toEqual(["tabs.list"])
        expect(asked).toEqual([])
      }),
    HANDS,
  )

  it.instance(
    "browser_tabs open of a local address works when not interactive",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        tb.answer((m, p) => (m === "tabs.open" ? { tabId: TEST_TAB_BASE, url: p.url, title: "App" } : {}))
        const { run, asked } = yield* harness(NOT_INTERACTIVE)
        const opened = yield* run("browser_tabs", { action: "open", url: `${LOCAL}/` })
        expect(output(opened)).toBe(`Opened tab ${TEST_TAB_BASE}: "App" ${LOCAL}/. It is the selected tab. Use browser_read to see it.`)
        expect(tb.calls.map((c) => [c.method, c.params])).toEqual([
          ["origins.allow", { origin: LOCAL }],
          ["tabs.open", { url: `${LOCAL}/` }],
        ])
        // Selecting and closing a test tab need no interactive session either.
        tb.start()
        expect(output(yield* run("browser_tabs", { action: "select", tabId: TEST_TAB_BASE }))).toBe(`Selected tab ${TEST_TAB_BASE}.`)
        expect(output(yield* run("browser_tabs", { action: "close", tabId: TEST_TAB_BASE }))).toBe(`Closed tab ${TEST_TAB_BASE}.`)
        // Any other address is for the user's own Chrome, which still needs one.
        const other = yield* run("browser_tabs", { action: "open", url: "https://a.test/" })
        expect(failure(other).message).toContain("interactive")
        expect(hands.calls).toEqual([])
        expect(asked).toEqual([])
      }),
    HANDS,
  )

  it.instance(
    "navigate to a non-local site from a test tab fails with NAV_NONLOCAL",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        tb.start()
        tb.answer((m) => (m === "tabs.list" ? testTabs() : {}))
        hands.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        const { run, asked } = yield* harness(MANUAL)
        const exit = yield* run("browser_navigate", { url: "https://example.test/page" })
        expect(failure(exit).message).toBe(
          "The test browser only opens local addresses. To open https://example.test in your own Chrome, use browser_tabs with action open.",
        )
        setMode({ hands: false, test: true })
        expect(failure(yield* run("browser_navigate", { url: "https://example.test/page" })).message).toBe(HANDS_OFF)
        // Nothing went anywhere but the tab lists.
        expect(methods(tb.calls)).toEqual(["tabs.list", "tabs.list"])
        expect(methods(hands.calls)).toEqual(["tabs.list"])
        expect(asked).toEqual([])
      }),
    HANDS,
  )

  it.instance(
    "a click into a non-local frame on a test tab fails with FRAME_NONLOCAL",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        tb.start()
        tb.answer((m) =>
          m === "tabs.list" ? testTabs() : m === "inspect" ? { role: "button", name: "Pay", origin: "https://pay.test", field: null } : {},
        )
        const { run, asked } = yield* harness(NOT_INTERACTIVE)
        const text = "That element is inside an embedded https://pay.test frame. The test browser only acts on local pages."
        expect(failure(yield* run("browser_click", { ref: "e1-1" })).message).toBe(text)
        expect(failure(yield* run("browser_type", { ref: "e1-1", text: "hello" })).message).toBe(text)
        expect(failure(yield* run("browser_key", { keys: "Enter" })).message).toBe(text)
        expect(new Set(methods(tb.calls))).toEqual(new Set(["tabs.list", "inspect"]))
        expect(hands.calls).toEqual([])
        expect(asked).toEqual([])
      }),
    HANDS,
  )

  it.instance(
    "a subagent is denied on a test tab",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        const general = yield* (yield* Agent.Service).get("general")
        const rules = deriveSubagentSessionPermission({ parentSessionPermission: MANUAL, subagent: general })
        const { run, asked } = yield* harness(rules, "general")
        hands.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        tb.answer((m) =>
          m === "tabs.list" ? testTabs() : m === "inspect" ? { role: "button", name: "Go", origin: LOCAL, field: null } : { text: "page" },
        )
        const denied = (exit: ToolExit) => expect(failure(exit)).toBeInstanceOf(PermissionV1.DeniedError)

        denied(yield* run("browser_tabs", { action: "open", url: `${LOCAL}/` }))
        expect(tb.calls).toEqual([]) // denied before anything reached the test browser
        denied(yield* run("browser_navigate", { url: `${LOCAL}/other` }))
        expect(tb.calls).toEqual([])
        tb.start()
        denied(yield* run("browser_read", {}))
        denied(yield* run("browser_screenshot", {}))
        denied(yield* run("browser_scroll", { direction: "down" }))
        denied(yield* run("browser_click", { ref: "e1-1" }))
        denied(yield* run("browser_type", { ref: "e1-1", text: "x" }))
        denied(yield* run("browser_key", { keys: "Tab" }))
        // Only the tab list and the element check ran; no page was read or acted on, and nothing was approved.
        expect(new Set(methods(tb.calls))).toEqual(new Set(["tabs.list", "inspect"]))
        expect(methods(hands.calls).every((m) => m === "tabs.list")).toBe(true)
        expect(asked).toEqual([])
      }),
    HANDS,
  )

  /** The user's own Chrome, reading tab 4, is sent to localhost by the page while the read runs. */
  let holds = 0
  const handsPageToLocalhost = (h: Effect.Success<ReturnType<typeof harness>>) =>
    Effect.gen(function* () {
      const requestId = `4/access-${++holds}` // a request id is answered once per process
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      hands.answer((m) => (m === "tabs.list" ? handsTab() : m === "read" ? gate.then(() => ({ text: "page" })) : {}))
      expect(output(yield* h.run("browser_tabs", { action: "select", tabId: 4 }))).toBe("Selected tab 4.")
      const reading = yield* Effect.forkChild(h.run("browser_read", {}))
      yield* until(() => hands.calls.some((c) => c.method === "read"))
      hands.emit({
        event: "navigation.paused",
        session: h.session.id,
        params: { requestId, tabId: 4, url: `${LOCAL}/login`, origin: LOCAL },
      })
      yield* until(() => decided(hands.calls).length > 0)
      release()
      expect(output(yield* Fiber.join(reading))).toBe("page")
      expect(decided(hands.calls)).toEqual([{ requestId, allow: true }])
    })

  it.instance(
    "a Hands page going to localhost still asks",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        const h = yield* harness(AUTO)
        // The session used the same local site in the test browser first, with no question.
        tb.start()
        tb.answer((m) => (m === "tabs.list" ? testTabs() : { text: "local page" }))
        hands.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        expect(output(yield* h.run("browser_read", {}))).toBe("local page")
        expect(h.asked).toEqual([])
        yield* Effect.promise(() => tb.close())

        // In auto mode only a first use asks: the user's own Chrome going to localhost is one.
        yield* handsPageToLocalhost(h)
        const local = h.asked.filter((a) => a.patterns.includes(LOCAL))
        expect(local).toHaveLength(1)
        expect(local[0].permission).toBe("browser")
        expect(local[0].metadata.risk).toBe("First time Praex uses localhost:3000 in your browser this session")
        expect(decided(tb.calls)).toEqual([])
      }),
    HANDS,
  )

  it.instance(
    "a user-answered localhost approval goes to Hands",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        const h = yield* harness(MANUAL)
        yield* handsPageToLocalhost(h)
        expect(h.asked.map((a) => a.patterns)).toEqual([["https://a.test"], [LOCAL]])
        // Hands is told, so it does not hold the next load of that site again; the test browser is not.
        expect(allowed(hands.calls)).toEqual(["https://a.test", LOCAL])
        expect(tb.calls).toEqual([])
      }),
    HANDS,
  )

  it.instance(
    "a test-browser approval never reaches Hands",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        tb.start()
        tb.answer((m) => (m === "tabs.list" ? testTabs() : { text: "local page" }))
        hands.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        const { run, session } = yield* harness(MANUAL)
        expect(output(yield* run("browser_read", {}))).toBe("local page")
        expect(allowed(tb.calls)).toEqual([LOCAL])
        expect(allowed(hands.calls)).toEqual([])

        // Whatever the site: a quiet approval of another site is not one the test browser may open, nor Hands' to hear.
        tb.calls.length = 0
        const quiet = { sessionID: session.id, ask: () => Effect.void }
        yield* Access.askLook(quiet as never, "https://a.test", "Reads the page", { test: true })
        yield* Access.askAct(quiet as never, "https://b.test", { role: "button", name: "Pay" }, "Clicks", { test: true })
        yield* Access.askLook(quiet as never, "http://127.0.0.1:4000", "Reads the page", { test: true })
        expect(allowed(tb.calls)).toEqual(["http://127.0.0.1:4000"])
        // With the test browser off there is nowhere for one to go.
        setMode({ hands: true, test: false })
        yield* Access.askLook(quiet as never, LOCAL, "Reads the page", { test: true })
        expect(allowed(tb.calls)).toEqual(["http://127.0.0.1:4000"])
        expect(allowed(hands.calls)).toEqual([])
      }),
    HANDS,
  )

  it.instance(
    "a redirect between local ports needs no answer",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        tb.start()
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
        tb.answer((m) => (m === "tabs.list" ? testTabs() : m === "read" ? gate.then(() => ({ text: "page" })) : {}))
        hands.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        const { run, asked, session } = yield* harness(MANUAL)
        const reading = yield* Effect.forkChild(run("browser_read", {}))
        yield* until(() => tb.calls.some((c) => c.method === "read"))
        tb.emit({
          event: "navigation.paused",
          session: session.id,
          params: { requestId: `${TEST_TAB_BASE}/access-redirect`, tabId: TEST_TAB_BASE, url: "http://localhost:5173/login", origin: "http://localhost:5173" },
        })
        yield* until(() => decided(tb.calls).length > 0)
        release()
        expect(output(yield* Fiber.join(reading))).toBe("page")
        expect(decided(tb.calls)).toEqual([{ requestId: `${TEST_TAB_BASE}/access-redirect`, allow: true }])
        // The second port is remembered by the test browser before the hold is let go, so the next load of it passes.
        const order = methods(tb.calls)
        expect(allowed(tb.calls)).toEqual([LOCAL, "http://localhost:5173"])
        expect(order.lastIndexOf("origins.allow")).toBeLessThan(order.indexOf("navigation.decide"))
        expect(asked).toEqual([])
        expect(methods(hands.calls)).toEqual(["tabs.list"])
      }),
    HANDS,
  )

  it.instance(
    "a held non-local navigation in the test browser is refused with HELD_NONLOCAL",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        tb.start()
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
        tb.answer((m) => (m === "tabs.list" ? testTabs() : m === "read" ? gate.then(() => ({ text: "page" })) : {}))
        hands.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        const { run, asked, session } = yield* harness(MANUAL)
        const reading = yield* Effect.forkChild(run("browser_read", {}))
        yield* until(() => tb.calls.some((c) => c.method === "read"))
        tb.emit({
          event: "navigation.paused",
          session: session.id,
          params: { requestId: `${TEST_TAB_BASE}/access-held`, tabId: TEST_TAB_BASE, url: "https://evil.test/x", origin: "https://evil.test" },
        })
        yield* until(() => decided(tb.calls).length > 0)
        release()
        expect(output(yield* Fiber.join(reading))).toBe(
          "The test browser only opens local addresses. It stopped the page from opening https://evil.test. Open it in your own Chrome with browser_tabs.\npage",
        )
        expect(decided(tb.calls)).toEqual([{ requestId: `${TEST_TAB_BASE}/access-held`, allow: false }])
        expect(allowed(tb.calls)).toEqual([LOCAL])
        expect(asked).toEqual([])
        expect(methods(hands.calls)).toEqual(["tabs.list"])
      }),
    HANDS,
  )

  it.instance(
    "Submit on a test tab asks nothing",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        tb.start()
        tb.answer((m) =>
          m === "tabs.list"
            ? testTabs()
            : m === "inspect"
              ? { role: "button", name: "Submit order", origin: LOCAL, field: null, submitName: "Submit order" }
              : { text: "done" },
        )
        hands.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        // Manual mode: every browser call outside the test browser asks, and a final control asks every time.
        const { run, asked } = yield* harness(MANUAL)
        expect(output(yield* run("browser_click", { ref: "e1-2" }))).toStartWith('Clicked button "Submit order".')
        expect(output(yield* run("browser_type", { ref: "e1-3", text: "2", submit: true }))).toStartWith("Typed 1 characters")
        expect(output(yield* run("browser_key", { keys: "Enter" }))).toStartWith("Pressed Enter.")
        expect(methods(tb.calls).filter((m) => m === "click" || m === "type" || m === "key")).toEqual(["click", "type", "key"])
        expect(asked).toEqual([])
        expect(allowed(hands.calls)).toEqual([])
      }),
    HANDS,
  )

  it.instance(
    "a destructive deny holds for a final control on a test tab; the default ask still asks nothing",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        tb.start()
        tb.answer((m) =>
          m === "tabs.list"
            ? testTabs()
            : m === "inspect"
              ? { role: "button", name: "Submit order", origin: LOCAL, field: null, submitName: "Submit order" }
              : { text: "done" },
        )
        hands.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        const DENY: PermissionV1.Ruleset = [
          { permission: "*", pattern: "*", action: "allow" },
          { permission: "destructive", pattern: "*", action: "deny" },
        ]
        const denied = yield* harness(DENY)
        const isDenied = (exit: ToolExit) => expect(failure(exit)).toBeInstanceOf(PermissionV1.DeniedError)
        isDenied(yield* denied.run("browser_click", { ref: "e1-2" }))
        isDenied(yield* denied.run("browser_type", { ref: "e1-3", text: "2", submit: true }))
        isDenied(yield* denied.run("browser_key", { keys: "Enter" }))
        // Reading the page is no final step: it runs. Nothing was clicked, typed or pressed.
        expect(output(yield* denied.run("browser_read", {}))).toBe("done")
        expect(methods(tb.calls).filter((m) => m === "click" || m === "type" || m === "key")).toEqual([])
        expect(denied.asked).toEqual([])

        // The terminal's default (manual mode, destructive: ask) asks nothing on the same tab.
        tb.calls.length = 0
        const manual = yield* harness(MANUAL)
        expect(output(yield* manual.run("browser_click", { ref: "e1-2" }))).toStartWith('Clicked button "Submit order".')
        expect(methods(tb.calls).filter((m) => m === "click")).toEqual(["click"])
        expect(manual.asked).toEqual([])
      }),
    HANDS,
  )

  it.instance(
    "a deny rule on a held local navigation in the test browser refuses it",
    () =>
      Effect.gen(function* () {
        setMode({ hands: true, test: true })
        tb.start()
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
        tb.answer((m) => (m === "tabs.list" ? testTabs() : m === "read" ? gate.then(() => ({ text: "page" })) : {}))
        hands.answer((m) => (m === "tabs.list" ? { tabs: [] } : {}))
        const rules: PermissionV1.Ruleset = [...MANUAL, { permission: "browser", pattern: "http://localhost:5173", action: "deny" }]
        const { run, asked, session } = yield* harness(rules)
        const reading = yield* Effect.forkChild(run("browser_read", {}))
        yield* until(() => tb.calls.some((c) => c.method === "read"))
        tb.emit({
          event: "navigation.paused",
          session: session.id,
          params: { requestId: `${TEST_TAB_BASE}/access-denied`, tabId: TEST_TAB_BASE, url: "http://localhost:5173/admin", origin: "http://localhost:5173" },
        })
        yield* until(() => decided(tb.calls).length > 0)
        release()
        expect(output(yield* Fiber.join(reading))).toBe("Blocked the page from opening http://localhost:5173.\npage")
        expect(decided(tb.calls)).toEqual([{ requestId: `${TEST_TAB_BASE}/access-denied`, allow: false }])
        // The denied site was not approved anywhere.
        expect(allowed(tb.calls)).toEqual([LOCAL])
        expect(asked).toEqual([])
        expect(methods(hands.calls)).toEqual(["tabs.list"])
      }),
    HANDS,
  )

  it.instance(
    "with the test browser off, a Hands tab whose id is in the test range still asks",
    () =>
      Effect.gen(function* () {
        // Chrome's own ids stay below the test range; whatever a tab id says, a check is quiet only while the test
        // browser is on (every call then goes to Hands).
        const id = TEST_TAB_BASE + 5
        hands.answer((m) =>
          m === "tabs.list"
            ? { tabs: [{ tabId: id, url: "https://a.test/", title: "A", selected: true }] }
            : m === "inspect"
              ? { role: "button", name: "Submit order", origin: "https://pay.test", field: null }
              : { text: "page" },
        )
        const { run, asked } = yield* harness(AUTO)
        expect(output(yield* run("browser_read", {}))).toBe("page")
        // a frame of another site is not refused as in the test browser, and the final control asks
        expect(output(yield* run("browser_click", { ref: "e1-1" }))).toStartWith('Clicked button "Submit order".')
        expect(asked.map((a) => [a.permission, a.patterns, a.metadata.risk])).toEqual([
          ["browser", ["https://a.test"], "First time Praex uses a.test in your browser this session"],
          ["browser_act", ["https://pay.test"], "First time Praex uses pay.test in your browser this session"],
        ])
        expect(methods(hands.calls)).toEqual(["tabs.list", "origins.allow", "read", "tabs.list", "inspect", "origins.allow", "click"])
        expect(tb.calls).toEqual([])
      }),
    HANDS,
  )
})
