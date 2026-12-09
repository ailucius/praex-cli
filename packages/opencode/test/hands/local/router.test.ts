import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { Agent } from "../../../src/agent/agent"
import { Truncate } from "@/tool/truncate"
import { Session } from "../../../src/session/session"
import { SessionID, MessageID } from "../../../src/session/schema"
import { HandsError } from "../../../src/hands/errors"
import { markUsed } from "../../../src/hands/access"
import { FILE_URL, type TestBrowser } from "../../../src/hands/local/backend"
import { mode, setMode } from "../../../src/hands/local/mode"
import { createRouter, HANDS_OFF, TEST_TAB_BASE } from "../../../src/hands/local/router"
import type { Event, Method } from "../../../src/hands/protocol"
import { BrowserReadTool } from "../../../src/tool/browser/read"
import { BrowserTabsTool } from "../../../src/tool/browser/tabs"
import { isTestTab, useHooks } from "../../../src/tool/browser/shared"
import { testEffect } from "../../lib/effect"

type Call = { session: string; method: string; params: Record<string, unknown>; opts: unknown }
type Answer = (method: string, params: Record<string, unknown>) => unknown

/** A backend that records its calls and lets the test emit its events. */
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

function fakeTestBrowser() {
  let running = false
  return Object.assign(fake(), {
    start: () => void (running = true),
    started: () => running,
    isTab: (id: number) => running && id >= TEST_TAB_BASE,
    close: async () => void (running = false),
  })
}

function setup() {
  const hands = fake()
  const tb = fakeTestBrowser()
  const router = createRouter({ hands: async () => hands as never, test: () => tb as unknown as TestBrowser })
  return { hands, tb, router }
}

const methods = (calls: Call[]) => calls.map((c) => c.method)
const listed = (tabs: { tabId: number; url?: string; selected?: boolean }[]) => ({
  tabs: tabs.map((t) => ({ url: "http://localhost:3000/", title: "Page", selected: false, ...t })),
})
const selectedIds = (r: unknown) => (r as { tabs: { tabId: number; selected: boolean }[] }).tabs.filter((t) => t.selected).map((t) => t.tabId)

afterEach(() => setMode({ hands: true, test: false }))

describe("hands.local.router", () => {
  test("the mode defaults to Hands on and the test browser off", () => {
    expect(mode()).toEqual({ hands: true, test: false })
  })

  test("with the test browser off everything goes to Hands untouched", async () => {
    setMode({ hands: true, test: false })
    const { hands, tb, router } = setup()
    tb.start()
    const opts = { timeoutMs: 1_000, title: "t" }
    const sent: [Method, Record<string, unknown>][] = [
      ["tabs.open", { url: "http://localhost:3000/" }],
      ["tabs.open", { url: "file:///etc/hosts" }],
      ["read", { tabId: TEST_TAB_BASE + 1, origin: "http://localhost:3000" }],
      ["tabs.select", { tabId: TEST_TAB_BASE }],
      ["tabs.list", {}],
      ["origins.allow", { origin: "http://localhost:3000" }],
      ["navigation.decide", { requestId: `${TEST_TAB_BASE}/1`, allow: true }],
      ["session.release", {}],
    ]
    for (const [method, params] of sent) {
      expect(router.side(method, params)).toBe("hands")
      await router.call("s", method, params, opts)
    }
    expect(hands.calls.map((c) => [c.method, c.params])).toEqual(sent)
    for (const c of hands.calls) expect(c.opts).toBe(opts) // the same options object, untouched
    expect(tb.calls).toEqual([])
  })

  test("tabs.open routes by address; file: fails with FILE_URL; non-local with Hands off fails with HANDS_OFF", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    for (const url of ["http://localhost:3000/", "http://127.0.0.1:8080/x", "http://app.localhost/", "http://[::1]:5173/"]) {
      expect(router.side("tabs.open", { url })).toBe("test")
      await router.call("s", "tabs.open", { url })
    }
    for (const url of ["https://example.com/", "http://localhost.evil.com/", "http://128.0.0.1/"]) {
      expect(router.side("tabs.open", { url })).toBe("hands")
      await router.call("s", "tabs.open", { url })
    }
    expect(tb.calls.map((c) => c.params.url)).toEqual([
      "http://localhost:3000/",
      "http://127.0.0.1:8080/x",
      "http://app.localhost/",
      "http://[::1]:5173/",
    ])
    expect(hands.calls.map((c) => c.params.url)).toEqual(["https://example.com/", "http://localhost.evil.com/", "http://128.0.0.1/"])

    await expect(router.call("s", "tabs.open", { url: "file:///etc/hosts" })).rejects.toThrow(FILE_URL)
    await expect(router.call("s", "tabs.open", { url: "FILE:///tmp/x.html" })).rejects.toThrow(FILE_URL)
    expect(router.side("tabs.open", { url: "file:///etc/hosts" })).toBe("test") // refused here: Hands is never touched

    setMode({ hands: false, test: true })
    expect(router.side("tabs.open", { url: "https://example.com/" })).toBe("test")
    const off = await router.call("s", "tabs.open", { url: "https://example.com/" }).catch((e: unknown) => e)
    expect(off).toBeInstanceOf(HandsError)
    expect((off as Error).message).toBe(HANDS_OFF)
    expect(HANDS_OFF).toBe("Only local addresses open here (the test browser). Your own Chrome needs Hands: run praex hands install.")
    expect(hands.calls).toHaveLength(3)
    expect(tb.calls).toHaveLength(4)
  })

  test("page calls route by tab id", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    const pages: Method[] = ["read", "scroll", "screenshot", "inspect", "click", "type", "key", "navigate", "tabs.select", "tabs.close"]
    for (const method of pages) {
      expect(router.side(method, { tabId: TEST_TAB_BASE + 2 })).toBe("test")
      expect(router.side(method, { tabId: 7 })).toBe("hands")
      await router.call("s", method, { tabId: TEST_TAB_BASE + 2 })
      await router.call("s", method, { tabId: 7 })
    }
    expect(methods(tb.calls)).toEqual(pages)
    expect(methods(hands.calls)).toEqual(pages)
    expect(tb.calls.every((c) => c.params.tabId === TEST_TAB_BASE + 2)).toBe(true)
    expect(hands.calls.every((c) => c.params.tabId === 7)).toBe(true)

    // A range rule: a tab from before an idle close still goes to the test backend (which says why it is gone).
    expect(tb.started()).toBe(false)
    await router.call("s", "read", { tabId: TEST_TAB_BASE + 900 })
    expect(tb.calls.at(-1)!.params.tabId).toBe(TEST_TAB_BASE + 900)
    expect(router.isTestTab(TEST_TAB_BASE)).toBe(true)
    expect(router.isTestTab(TEST_TAB_BASE - 1)).toBe(false)
    expect(isTestTab(TEST_TAB_BASE)).toBe(true)
    expect(isTestTab(12)).toBe(false)

    // hello and state belong to Hands.
    await router.call("", "state", {})
    expect(hands.calls.at(-1)!.method).toBe("state")

    // With Hands off a Hands tab fails without reaching Hands.
    setMode({ hands: false, test: true })
    await expect(router.call("s", "read", { tabId: 7 })).rejects.toThrow(HANDS_OFF)
    expect(hands.calls.at(-1)!.method).toBe("state")
  })

  test("a Chrome tab id just below 2^31 goes to Hands", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    // Chrome's tab ids are 32-bit signed and handed out at random up to 2^31 - 1 (1918153822 came from a real run).
    expect(TEST_TAB_BASE).toBe(2_147_483_648)
    for (const id of [2_147_483_647, 1_918_153_822, 7]) {
      expect(router.isTestTab(id)).toBe(false)
      expect(router.side("read", { tabId: id })).toBe("hands")
      await router.call("s", "read", { tabId: id })
    }
    expect(router.side("read", { tabId: 2_147_483_648 })).toBe("test")
    await router.call("s", "read", { tabId: 2_147_483_648 })
    expect(hands.calls.map((c) => c.params.tabId)).toEqual([2_147_483_647, 1_918_153_822, 7])
    expect(tb.calls.map((c) => c.params.tabId)).toEqual([2_147_483_648])
    // a held navigation's answer goes back by the same rule when no backend was recorded for it
    await router.call("s", "navigation.decide", { requestId: "2147483647/x", allow: true })
    await router.call("s", "navigation.decide", { requestId: "2147483648/x", allow: true })
    expect(hands.calls.at(-1)!.method).toBe("navigation.decide")
    expect(tb.calls.at(-1)!.method).toBe("navigation.decide")
  })

  test("origins.allow goes to the side of the origin; with Hands off a non-local one is skipped", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    await router.call("s", "origins.allow", { origin: "http://localhost:5173" })
    await router.call("s", "origins.allow", { origin: "https://a.test" })
    expect(tb.calls.map((c) => c.params.origin)).toEqual(["http://localhost:5173"])
    expect(hands.calls.map((c) => c.params.origin)).toEqual(["https://a.test"])
    setMode({ hands: false, test: true })
    await router.call("s", "origins.allow", { origin: "https://b.test" })
    expect(hands.calls).toHaveLength(1)
    expect(tb.calls).toHaveLength(1)
  })

  test("tabs.list merges, marks the last used side's tab selected, and leaves Hands out with hands:false", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    tb.answer((m) => (m === "tabs.list" ? listed([{ tabId: TEST_TAB_BASE, selected: true }]) : {}))
    hands.answer((m) => (m === "tabs.list" ? listed([{ tabId: 4, url: "https://a.test/", selected: true }]) : {}))
    expect(router.side("tabs.list", {})).toBe("both")

    // Before the test browser runs, the list is Hands' own.
    expect(selectedIds(await router.call("s", "tabs.list", {}))).toEqual([4])
    expect(tb.calls).toEqual([])

    tb.start()
    // The session used no side yet: Hands keeps its selected tab, as before the test browser.
    let list = (await router.call("s", "tabs.list", {})) as { tabs: { tabId: number }[] }
    expect(list.tabs.map((t) => t.tabId).sort()).toEqual([4, TEST_TAB_BASE].sort())
    expect(selectedIds(list)).toEqual([4])

    await router.call("s", "tabs.open", { url: "http://localhost:3000/" })
    expect(selectedIds(await router.call("s", "tabs.list", {}))).toEqual([TEST_TAB_BASE])
    expect(selectedIds(await router.call("other", "tabs.list", {}))).toEqual([4]) // per session

    await router.call("s", "read", { tabId: 4 })
    expect(selectedIds(await router.call("s", "tabs.list", {}))).toEqual([4])
    await router.call("s", "tabs.select", { tabId: TEST_TAB_BASE })
    expect(selectedIds(await router.call("s", "tabs.list", {}))).toEqual([TEST_TAB_BASE])

    // The last used side has no selected tab: the session has none. Hands' selected tab is listed, not selected.
    tb.answer((m) => (m === "tabs.list" ? listed([]) : {}))
    list = (await router.call("s", "tabs.list", {})) as { tabs: { tabId: number }[] }
    expect(list.tabs.map((t) => t.tabId)).toEqual([4])
    expect(selectedIds(list)).toEqual([])
    tb.answer((m) => (m === "tabs.list" ? listed([{ tabId: TEST_TAB_BASE, selected: true }]) : {}))

    const before = hands.calls.length
    list = (await router.call("s", "tabs.list", {}, { hands: false })) as { tabs: { tabId: number }[] }
    expect(list.tabs.map((t) => t.tabId)).toEqual([TEST_TAB_BASE])
    expect(selectedIds(list)).toEqual([TEST_TAB_BASE])
    expect(hands.calls).toHaveLength(before)

    setMode({ hands: false, test: true })
    list = (await router.call("s", "tabs.list", {})) as { tabs: { tabId: number }[] }
    expect(list.tabs.map((t) => t.tabId)).toEqual([TEST_TAB_BASE])
    expect(hands.calls).toHaveLength(before)
    // Hands gets no `hands` option and the test backend no title.
    expect(hands.calls.every((c) => !Object.hasOwn((c.opts ?? {}) as object, "hands"))).toBe(true)
    expect(tb.calls.every((c) => !Object.hasOwn((c.opts ?? {}) as object, "title"))).toBe(true)
  })

  test("a Hands error in tabs.list with test tabs present returns the test tabs", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    hands.answer(() => new HandsError("not_running"))
    tb.start()
    tb.answer((m) => (m === "tabs.list" ? listed([{ tabId: TEST_TAB_BASE, selected: true }]) : {}))
    const list = (await router.call("s", "tabs.list", {})) as { tabs: { tabId: number }[] }
    expect(list.tabs.map((t) => t.tabId)).toEqual([TEST_TAB_BASE])
    expect(selectedIds(list)).toEqual([TEST_TAB_BASE])

    tb.answer((m) => (m === "tabs.list" ? listed([]) : {}))
    await expect(router.call("s", "tabs.list", {})).rejects.toMatchObject({ code: "not_running" })
    await tb.close()
    await expect(router.call("s", "tabs.list", {})).rejects.toMatchObject({ code: "not_running" })
  })

  test("after an idle close of the test browser, Hands' selected tab does not become the session's", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    tb.start()
    tb.answer((m) => (m === "tabs.list" ? listed([{ tabId: TEST_TAB_BASE, selected: true }]) : {}))
    hands.answer((m) => (m === "tabs.list" ? listed([{ tabId: 4, url: "https://a.test/", selected: true }]) : {}))
    await router.call("s", "tabs.open", { url: "http://localhost:3000/" })
    expect(selectedIds(await router.call("s", "tabs.list", {}))).toEqual([TEST_TAB_BASE])
    await tb.close() // the idle close: its tabs are gone
    const list = (await router.call("s", "tabs.list", {})) as { tabs: { tabId: number }[] }
    expect(list.tabs.map((t) => t.tabId)).toEqual([4])
    expect(selectedIds(list)).toEqual([])
  })

  test("with Hands down, a session that last used Hands gets no selected test tab", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    tb.start()
    tb.answer((m) => (m === "tabs.list" ? listed([{ tabId: TEST_TAB_BASE, selected: true }]) : {}))
    await router.call("s", "read", { tabId: 4 })
    hands.answer(() => new HandsError("not_running"))
    const list = (await router.call("s", "tabs.list", {})) as { tabs: { tabId: number }[] }
    expect(list.tabs.map((t) => t.tabId)).toEqual([TEST_TAB_BASE])
    expect(selectedIds(list)).toEqual([])
  })

  test("a Hands event cannot claim to be from the test browser", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    const heard: Event[] = []
    router.on!("navigation.paused", (e) => heard.push(e))
    await router.call("", "state", {}) // the router has the Hands connection now
    hands.emit({
      event: "navigation.paused",
      session: "s",
      params: { requestId: "job-x", tabId: 4, url: "http://localhost:3000/", origin: "http://localhost:3000", backend: "test" },
    })
    expect(heard).toHaveLength(1)
    expect(Object.hasOwn(heard[0].params, "backend")).toBe(false)
    expect(heard[0].params).toEqual({ requestId: "job-x", tabId: 4, url: "http://localhost:3000/", origin: "http://localhost:3000" })
    // Its answer goes back to Hands, which held it.
    expect(router.side("navigation.decide", { requestId: "job-x" })).toBe("hands")
    await router.call("s", "navigation.decide", { requestId: "job-x", allow: false })
    expect(hands.calls.at(-1)!.method).toBe("navigation.decide")
    expect(tb.calls).toEqual([])
  })

  test("navigation.decide goes back to the backend that paused", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    const heard: Event[] = []
    router.on!("navigation.paused", (e) => heard.push(e))
    await router.call("", "state", {}) // the router has the Hands connection now
    tb.start()
    tb.emit({ event: "navigation.paused", session: "s", params: { requestId: "job-t", tabId: TEST_TAB_BASE, url: "http://localhost:5173/", origin: "http://localhost:5173" } })
    hands.emit({ event: "navigation.paused", session: "s", params: { requestId: "job-h", tabId: 4, url: "https://b.test/", origin: "https://b.test" } })
    expect(heard.map((e) => e.params.requestId)).toEqual(["job-t", "job-h"])
    expect(router.side("navigation.decide", { requestId: "job-t" })).toBe("test")
    expect(router.side("navigation.decide", { requestId: "job-h" })).toBe("hands")

    await router.call("s", "navigation.decide", { requestId: "job-t", allow: true })
    await router.call("s", "navigation.decide", { requestId: "job-h", allow: false })
    expect(tb.calls.map((c) => c.params)).toEqual([{ requestId: "job-t", allow: true }])
    expect(hands.calls.filter((c) => c.method === "navigation.decide").map((c) => c.params)).toEqual([{ requestId: "job-h", allow: false }])

    // An id the router did not see goes by the tab it names.
    await router.call("s", "navigation.decide", { requestId: `${TEST_TAB_BASE + 3}/7`, allow: false })
    expect(tb.calls).toHaveLength(2)
    await router.call("s", "navigation.decide", { requestId: "9/7", allow: false })
    expect(hands.calls.filter((c) => c.method === "navigation.decide")).toHaveLength(2)
  })

  test("test backend events carry backend: test, even for listeners added before it started", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    const heard: Event[] = []
    const off = router.on!("tab.closed", (e) => heard.push(e))
    expect(tb.started()).toBe(false)
    tb.start()
    tb.emit({ event: "tab.closed", session: "s", params: { tabId: TEST_TAB_BASE } })
    expect(heard).toEqual([{ event: "tab.closed", session: "s", params: { tabId: TEST_TAB_BASE, backend: "test" } }])

    // Hands events come through as they are.
    await router.call("", "state", {})
    hands.emit({ event: "tab.closed", session: "s", params: { tabId: 4 } })
    expect(heard[1]).toEqual({ event: "tab.closed", session: "s", params: { tabId: 4 } })

    // A listener added after the router has both still hears both, once each.
    const late: Event[] = []
    router.on!("navigation.blocked", (e) => late.push(e))
    tb.emit({ event: "navigation.blocked", session: "s", params: { origin: "https://x.test" } })
    hands.emit({ event: "navigation.blocked", session: "s", params: { origin: "https://y.test" } })
    expect(late.map((e) => [e.params.origin, e.params.backend])).toEqual([
      ["https://x.test", "test"],
      ["https://y.test", undefined],
    ])

    off()
    tb.emit({ event: "tab.closed", session: "s", params: { tabId: TEST_TAB_BASE } })
    expect(heard).toHaveLength(2)
  })

  test("session.release goes to both started backends", async () => {
    setMode({ hands: true, test: true })
    const { hands, tb, router } = setup()
    expect(router.side("session.release", {})).toBe("both")
    await router.call("s", "session.release", {})
    expect(tb.calls).toEqual([])
    expect(methods(hands.calls)).toEqual(["session.release"])
    tb.start()
    await router.call("s", "session.release", {})
    expect(methods(tb.calls)).toEqual(["session.release"])
    expect(methods(hands.calls)).toEqual(["session.release", "session.release"])
  })
})

// ---------------------------------------------------------------- the shared tool layer over the router

type Asked = { permission: string; patterns: readonly string[]; metadata: Record<string, any>; quiet?: boolean }

let interactive = true
const hands = fake()
const tb = fakeTestBrowser()

beforeAll(() =>
  useHooks({ client: async () => hands as never, test: () => tb as unknown as TestBrowser, installed: () => true }),
)
afterAll(() => useHooks())

const sessions = Layer.succeed(
  Session.Service,
  Session.Service.of({
    get: () =>
      Effect.succeed({
        title: "Test session",
        permission: interactive ? [{ permission: "destructive", pattern: "*", action: "ask" }] : [],
      }),
  } as unknown as Session.Interface),
)

const it = testEffect(Layer.mergeAll(Truncate.defaultLayer, Agent.defaultLayer, sessions))

let counter = 0
const fakeCtx = () => {
  const asked: Asked[] = []
  const sessionID = SessionID.make(`ses_router_${++counter}`)
  return {
    asked,
    sessionID,
    ctx: {
      sessionID,
      messageID: MessageID.make("msg_message"),
      callID: "",
      agent: "build",
      abort: new AbortController().signal,
      messages: [],
      metadata: () => Effect.void,
      ask: (input: Asked) => Effect.sync(() => void asked.push(input)),
    },
  }
}

const tools = { BrowserReadTool, BrowserTabsTool }
const exec = <K extends keyof typeof tools>(name: K, args: Record<string, unknown>, ctx: ReturnType<typeof fakeCtx>["ctx"]) =>
  Effect.gen(function* () {
    const info = yield* (tools[name] as any)
    const def = yield* info.init()
    return yield* def.execute(args, ctx)
  }) as Effect.Effect<{ output: string }, never, never>

const failure = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) throw new Error("expected a failure")
  return String((Cause.squash(exit.cause) as Error).message)
}

const testTab = (url = "http://localhost:3000/") => listed([{ tabId: TEST_TAB_BASE, url, selected: true }])
const until = (done: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 100 && !done(); i++) yield* Effect.sleep("20 millis")
  })

describe("tool.browser over the router", () => {
  afterEach(async () => {
    interactive = true
    hands.calls.length = 0
    tb.calls.length = 0
    hands.answer(() => ({}))
    tb.answer(() => ({}))
    await tb.close()
  })

  it.instance("a test tab needs no interactive session, and the list leaves Hands out for one", () =>
    Effect.gen(function* () {
      setMode({ hands: true, test: true })
      interactive = false
      tb.start()
      tb.answer((m) => (m === "tabs.list" ? testTab() : { text: "local page" }))
      const { ctx } = fakeCtx()
      const result = yield* exec("BrowserReadTool", {}, ctx)
      expect(result.output).toBe("local page")
      // The approved local origin goes to the test browser, not to Hands.
      expect(methods(tb.calls)).toEqual(["tabs.list", "origins.allow", "read"])
      expect(tb.calls[1].params).toEqual({ origin: "http://localhost:3000" })
      expect(tb.calls[2].params).toMatchObject({ tabId: TEST_TAB_BASE, origin: "http://localhost:3000" })
      expect(hands.calls).toEqual([])
    }),
  )

  it.instance("with the test browser on, a Hands tab still needs an interactive session", () =>
    Effect.gen(function* () {
      setMode({ hands: true, test: true })
      interactive = false
      hands.answer((m) => (m === "tabs.list" ? listed([{ tabId: 4, url: "https://a.test/", selected: true }]) : {}))
      const exit = yield* Effect.exit(exec("BrowserTabsTool", { action: "select", tabId: 4 }, fakeCtx().ctx))
      expect(failure(exit)).toContain("interactive")
      expect(hands.calls).toEqual([])
    }),
  )

  it.instance("the session title waits for the first call that reaches Hands", () =>
    Effect.gen(function* () {
      setMode({ hands: true, test: true })
      tb.start()
      tb.answer((m) => (m === "tabs.list" ? testTab() : { text: "local page" }))
      hands.answer((m) => (m === "tabs.list" ? listed([]) : {}))
      const { ctx } = fakeCtx()
      interactive = false
      yield* exec("BrowserReadTool", {}, ctx) // test browser only
      interactive = true
      yield* exec("BrowserTabsTool", { action: "list" }, ctx)
      yield* exec("BrowserTabsTool", { action: "list" }, ctx)
      const lists = hands.calls.filter((c) => c.method === "tabs.list")
      expect(lists).toHaveLength(2)
      expect((lists[0].opts as { title?: string }).title).toBe("Test session")
      expect((lists[1].opts as { title?: string }).title).toBeUndefined()
    }),
  )

  it.instance("approved origins and opened tabs go to the side of the address", () =>
    Effect.gen(function* () {
      setMode({ hands: true, test: true })
      tb.answer((m) => (m === "tabs.open" ? { tabId: TEST_TAB_BASE, url: "http://localhost:3000/", title: "App" } : {}))
      const { ctx } = fakeCtx()
      const result = yield* exec("BrowserTabsTool", { action: "open", url: "http://localhost:3000/" }, ctx)
      expect(result.output).toContain(`Opened tab ${TEST_TAB_BASE}`)
      expect(tb.calls.map((c) => [c.method, c.params])).toEqual([
        ["origins.allow", { origin: "http://localhost:3000" }],
        ["tabs.open", { url: "http://localhost:3000/" }],
      ])
      expect(hands.calls).toEqual([])

      setMode({ hands: false, test: true })
      const exit = yield* Effect.exit(exec("BrowserTabsTool", { action: "open", url: "https://a.test/" }, fakeCtx().ctx))
      expect(failure(exit)).toBe(HANDS_OFF)
      expect(hands.calls).toEqual([])
    }),
  )

  it.instance("a held local navigation in the test browser is allowed without a question", () =>
    Effect.gen(function* () {
      setMode({ hands: true, test: true })
      interactive = false
      tb.start()
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      tb.answer((m) => (m === "tabs.list" ? testTab() : m === "read" ? gate.then(() => ({ text: "page" })) : {}))
      const { ctx, asked, sessionID } = fakeCtx()
      markUsed(sessionID, "http://localhost:3000")
      const reading = yield* Effect.forkChild(exec("BrowserReadTool", {}, ctx))
      yield* until(() => tb.calls.some((c) => c.method === "read"))
      tb.emit({
        event: "navigation.paused",
        session: sessionID,
        params: { requestId: `${TEST_TAB_BASE}/r1`, tabId: TEST_TAB_BASE, url: "http://localhost:5173/login", origin: "http://localhost:5173" },
      })
      yield* until(() => tb.calls.some((c) => c.method === "navigation.decide"))
      release()
      const result = yield* Fiber.join(reading)
      expect(tb.calls.filter((c) => c.method === "navigation.decide").map((c) => c.params)).toEqual([
        { requestId: `${TEST_TAB_BASE}/r1`, allow: true },
      ])
      // It goes through the quiet check (a deny rule would still stop it), which asks nobody.
      expect(asked.filter((a) => a.patterns.includes("http://localhost:5173")).map((a) => a.quiet)).toEqual([true])
      expect(result.output).toBe("page")
      expect(hands.calls).toEqual([])
    }),
  )

  it.instance("a held non-local navigation in the test browser is refused with HELD_NONLOCAL", () =>
    Effect.gen(function* () {
      tb.start()
      for (const handsOn of [true, false]) {
        setMode({ hands: handsOn, test: true })
        tb.calls.length = 0
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
        tb.answer((m) => (m === "tabs.list" ? testTab() : m === "read" ? gate.then(() => ({ text: "page" })) : {}))
        hands.answer((m) => (m === "tabs.list" ? listed([]) : {}))
        const { ctx, asked, sessionID } = fakeCtx()
        markUsed(sessionID, "http://localhost:3000")
        const reading = yield* Effect.forkChild(exec("BrowserReadTool", {}, ctx))
        yield* until(() => tb.calls.some((c) => c.method === "read"))
        tb.emit({
          event: "navigation.paused",
          session: sessionID,
          params: { requestId: `${TEST_TAB_BASE}/e${handsOn}`, tabId: TEST_TAB_BASE, url: "https://evil.test/x", origin: "https://evil.test" },
        })
        yield* until(() => tb.calls.some((c) => c.method === "navigation.decide"))
        release()
        const result = yield* Fiber.join(reading)
        expect(tb.calls.filter((c) => c.method === "navigation.decide").map((c) => c.params)).toEqual([
          { requestId: `${TEST_TAB_BASE}/e${handsOn}`, allow: false },
        ])
        const note =
          "The test browser only opens local addresses. It stopped the page from opening https://evil.test." +
          (handsOn ? " Open it in your own Chrome with browser_tabs." : "")
        expect(result.output).toBe(`${note}\npage`)
        expect(asked.some((a) => a.patterns.includes("https://evil.test"))).toBe(false)
        expect(hands.calls.some((c) => c.method === "navigation.decide")).toBe(false)
      }
    }),
  )
})
