import { afterAll, afterEach, beforeAll, describe, expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { EventV2Bridge } from "../../../src/event-v2-bridge"
import { Truncate } from "../../../src/tool/truncate"
import { disposeAllInstances } from "../../fixture/fixture"
import { PERMISSION_MODE_RULES } from "@opencode-ai/core/permission/mode"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Agent } from "../../../src/agent/agent"
import { Config } from "../../../src/config/config"
import { RuntimeFlags } from "../../../src/effect/runtime-flags"
import { Permission } from "../../../src/permission"
import { MessageID } from "../../../src/session/schema"
import { Session } from "../../../src/session/session"
import { ToolRegistry } from "../../../src/tool/registry"
import { useHooks } from "../../../src/tool/browser/shared"
import { testEffect } from "../../lib/effect"
import { chromeBinary, startBrowser } from "./harness"
import { echoes, hits } from "./site"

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

afterEach(async () => {
  await disposeAllInstances()
})

type Seen = { permission: string; patterns: readonly string[]; guard?: unknown }
type Reply = "once" | "reject"
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe.skipIf(!chrome)(`e2e navigation holds (Chrome: ${chrome ?? "none found; set PRAEX_HANDS_CHROME"})`, () => {
  let browser: Awaited<ReturnType<typeof startBrowser>>
  const previousSocket = process.env.PRAEX_HANDS_SOCKET

  beforeAll(async () => {
    browser = await startBrowser()
    useHooks() // the real client, which finds the harness host through PRAEX_HANDS_SOCKET
    process.env.PRAEX_HANDS_SOCKET = browser.info.socket
  }, 60_000)

  afterAll(async () => {
    if (previousSocket === undefined) delete process.env.PRAEX_HANDS_SOCKET
    else process.env.PRAEX_HANDS_SOCKET = previousSocket
    await browser?.stop()
  }, 60_000)

  /** A fresh auto-mode session on the real registry. `drive` runs one tool call and answers the asks that stay pending. */
  const scenario = Effect.gen(function* () {
    const registry = yield* ToolRegistry.Service
    const permission = yield* Permission.Service
    const session = yield* (yield* Session.Service).create({
      title: "Navigation e2e",
      permission: [...(PERMISSION_MODE_RULES.auto as PermissionV1.Ruleset)],
    })
    const tools = new Map((yield* registry.all()).map((tool) => [tool.id, tool]))
    const ctxFor = () => ({
      sessionID: session.id,
      messageID: MessageID.make("msg_navigation_e2e"),
      callID: "",
      agent: "build",
      abort: new AbortController().signal,
      messages: [],
      metadata: () => Effect.void,
      ask: (input: Parameters<typeof permission.ask>[0] extends infer A ? Omit<A & {}, "id" | "sessionID" | "tool" | "ruleset"> : never) =>
        permission.ask({ ...(input as object), sessionID: session.id, ruleset: session.permission ?? [] } as never),
    })
    const drive = (
      id: string,
      args: Record<string, unknown>,
      answer: (request: { permission: string; patterns: readonly string[] }) => Reply | Promise<Reply> = () => "once",
    ) =>
      Effect.gen(function* () {
        const tool = tools.get(id)
        if (!tool) throw new Error(`tool ${id} is not registered`)
        const fiber = yield* Effect.forkChild(tool.execute(args, ctxFor() as never))
        const asks: Seen[] = []
        while (!fiber.pollUnsafe()) {
          for (const request of yield* permission.list()) {
            asks.push({ permission: request.permission, patterns: request.patterns, guard: request.metadata?.guard })
            const reply = yield* Effect.promise(async () => answer(request))
            yield* permission.reply({ requestID: request.id, reply })
          }
          yield* Effect.sleep("20 millis")
        }
        const result = yield* Fiber.join(fiber)
        return { asks, output: result.output as string }
      })
    const tabs = () => drive("browser_tabs", { action: "list" }).pipe(Effect.map((r) => r.output))
    return { session, drive, tabs }
  })

  const page = (path: string, origin: URL = browser.site.a) => new URL(path, origin).href
  const refOf = (text: string, line: RegExp) => new RegExp(`${line.source} \\[(e\\d+)\\]`).exec(text)![1]
  const firstUse = (url: URL) => `First time Praex uses ${url.host} in your browser this session`
  const otherSite = (asks: Seen[], url: URL) => asks.filter((a) => a.patterns.includes(url.origin))

  it.instance(
    "a link to a new site asks first-use for that site and lands there after approval",
    () =>
      Effect.gen(function* () {
        const { drive, tabs } = yield* scenario
        const a = browser.site.a
        const b = browser.site.b
        yield* drive("browser_tabs", { action: "open", url: page("link-b") })
        const read = yield* drive("browser_read", {})
        const clicked = yield* drive("browser_click", { ref: refOf(read.output, /link "Open site b"/) })
        const asks = otherSite(clicked.asks, b)
        expect(asks).toHaveLength(1)
        expect(asks[0]).toMatchObject({ permission: "browser", patterns: [b.origin] })
        expect(String(asks[0].guard)).toBe(firstUse(b))
        expect(clicked.asks.filter((x) => x.patterns.includes(a.origin))).toEqual([])
        expect(yield* tabs()).toContain(b.origin)
      }),
    { config: { hands: { enabled: true } } },
    90_000,
  )

  it.instance(
    "with the ask denied the tab stays on the page and the result says the site was blocked",
    () =>
      Effect.gen(function* () {
        const { drive, tabs } = yield* scenario
        const b = browser.site.b
        yield* drive("browser_tabs", { action: "open", url: page("link-b") })
        const read = yield* drive("browser_read", {})
        const denied = yield* drive("browser_click", { ref: refOf(read.output, /link "Open site b"/) }, (r) =>
          r.patterns.includes(b.origin) ? "reject" : "once",
        )
        expect(otherSite(denied.asks, b)).toHaveLength(1)
        expect(denied.output).toContain(`Blocked the page from opening ${b.origin}.`)
        const list = yield* tabs()
        expect(list).toContain(page("link-b"))
        expect(list).not.toContain(b.origin)
        // the tab still works after the refusal
        expect((yield* drive("browser_read", {})).output).toContain('link "Open site b"')
      }),
    { config: { hands: { enabled: true } } },
    90_000,
  )

  it.instance(
    "a script that sets location behaves the same, denied and approved",
    () =>
      Effect.gen(function* () {
        const { drive, tabs } = yield* scenario
        const b = browser.site.b
        yield* drive("browser_tabs", { action: "open", url: page("js-redirect-b") })
        const read = yield* drive("browser_read", {})
        const ref = refOf(read.output, /button "Go to b"/)
        const denied = yield* drive("browser_click", { ref }, (r) => (r.patterns.includes(b.origin) ? "reject" : "once"))
        expect(otherSite(denied.asks, b)).toHaveLength(1)
        expect(denied.output).toContain("Blocked the page from opening")
        expect(yield* tabs()).toContain(page("js-redirect-b"))
        const approved = yield* drive("browser_click", { ref })
        expect(otherSite(approved.asks, b)).toHaveLength(1)
        expect(yield* tabs()).toContain(b.origin)
      }),
    { config: { hands: { enabled: true } } },
    90_000,
  )

  it.instance(
    "a server redirect chain a, b, a asks once for b before b is approved and not at all after",
    () =>
      Effect.gen(function* () {
        const { drive, tabs } = yield* scenario
        const a = browser.site.a
        const b = browser.site.b
        yield* drive("browser_tabs", { action: "open", url: page("chain") })
        const read = yield* drive("browser_read", {})
        const start = refOf(read.output, /link "Start chain"/)
        const first = yield* drive("browser_click", { ref: start })
        expect(otherSite(first.asks, b)).toHaveLength(1)
        expect(yield* tabs()).toContain(page("chain-end"))
        // b is approved now: the same chain passes with no ask
        yield* drive("browser_navigate", { url: page("chain") })
        const again = yield* drive("browser_click", { ref: refOf((yield* drive("browser_read", {})).output, /link "Start chain"/) })
        expect(again.asks).toEqual([])
        expect(yield* tabs()).toContain(page("chain-end", a))
      }),
    { config: { hands: { enabled: true } } },
    90_000,
  )

  it.instance(
    "a page that sends itself to a new site while no tool runs is blocked, and the next result says so first",
    () =>
      Effect.gen(function* () {
        const { drive, tabs } = yield* scenario
        const b = browser.site.b
        yield* drive("browser_tabs", { action: "open", url: page("meta-refresh-b") })
        yield* Effect.promise(() => sleep(2500))
        const read = yield* drive("browser_read", {})
        expect(read.asks).toEqual([])
        expect(read.output.startsWith(`The page tried to open ${b.origin} while no action was running. Blocked.`)).toBe(true)
        expect(yield* tabs()).not.toContain(b.origin)
        // said once: the following result is clean
        expect((yield* drive("browser_read", {})).output).not.toContain("The page tried to open")
      }),
    { config: { hands: { enabled: true } } },
    90_000,
  )

  it.instance(
    "a popup to a new site joins the session only after approval",
    () =>
      Effect.gen(function* () {
        const { session, drive, tabs } = yield* scenario
        const b = browser.site.b
        yield* drive("browser_tabs", { action: "open", url: page("popup-b") })
        const ref = refOf((yield* drive("browser_read", {})).output, /button "Open popup"/)
        // denied: nothing joins
        const denied = yield* drive("browser_click", { ref }, (r) => (r.patterns.includes(b.origin) ? "reject" : "once"))
        expect(otherSite(denied.asks, b)).toHaveLength(1)
        expect(denied.output).toContain(`Blocked the page from opening ${b.origin}.`)
        expect((yield* tabs()).split("\n")).toHaveLength(1)
        // approved: while the question is open the popup is not listed, afterwards it is
        let during = ""
        const approved = yield* drive("browser_click", { ref }, async (r): Promise<Reply> => {
          if (r.patterns.includes(b.origin)) {
            during = JSON.stringify((await browser.client.call<{ tabs: unknown[] }>(session.id, "tabs.list", {})).tabs.length)
          }
          return "once"
        })
        expect(otherSite(approved.asks, b)).toHaveLength(1)
        expect(during).toBe("1")
        const list = (yield* tabs()).split("\n")
        expect(list).toHaveLength(2)
        expect(list.join("\n")).toContain(b.origin)
      }),
    { config: { hands: { enabled: true } } },
    90_000,
  )

  it.instance(
    "the agent's own browser_navigate to a new site is asked once, not again when the page loads",
    () =>
      Effect.gen(function* () {
        const { drive, tabs } = yield* scenario
        const b = browser.site.b
        yield* drive("browser_tabs", { action: "open", url: page("") })
        const moved = yield* drive("browser_navigate", { url: page("", b) })
        expect(moved.asks).toHaveLength(1)
        expect(moved.output).toContain(b.origin)
        expect(yield* tabs()).toContain(b.origin)
      }),
    { config: { hands: { enabled: true } } },
    90_000,
  )

  // Back and forward can come out of the back-forward cache with no document request, so the extension checks the
  // destination itself. The test plays the praex side by hand: it answers `navigation.paused` with `navigation.decide`
  // and never sends `origins.allow`, which keeps site b unapproved for this session while it sits in the tab's history.
  it.instance(
    "back and forward to a site the session has not approved ask first",
    () =>
      Effect.gen(function* () {
        const a = browser.site.a
        const b = browser.site.b
        const id = "ses_history"
        const call = <T>(method: Parameters<typeof browser.client.call>[1], params: Record<string, unknown> = {}) =>
          browser.client.call<T>(id, method, params, { timeoutMs: 40_000 })
        const paused: { url: string; origin: string }[] = []
        let answer = true
        const off = browser.client.on("navigation.paused", (e) => {
          if (e.session !== id) return
          paused.push({ url: String(e.params.url), origin: String(e.params.origin) })
          void browser.client.call(id, "navigation.decide", { requestId: e.params.requestId, allow: answer })
        })
        try {
          yield* Effect.promise(async () => {
            await call("origins.allow", { origin: a.origin })
            const tab = await call<{ tabId: number }>("tabs.open", { url: page("link-b") })
            const tabId = tab.tabId
            const ref = refOf((await call<{ text: string }>("read", { tabId })).text, /link "Open site b"/)
            await call("click", { tabId, ref })
            expect(paused.map((p) => p.origin)).toEqual([b.origin]) // the click itself was held and allowed once
            expect((await call<{ url: string }>("navigate", { tabId, action: "back" })).url).toStartWith(a.origin)
            expect(paused).toHaveLength(1) // back to a site the session approved: no question

            // forward to b: b is not approved, so this asks (cached page or not)
            expect((await call<{ url: string }>("navigate", { tabId, action: "forward" })).url).toStartWith(b.origin)
            expect(paused.map((p) => p.origin)).toEqual([b.origin, b.origin])
            await call("navigate", { tabId, action: "back" })

            // refused: the step fails with the plain message and the tab stays where it was
            answer = false
            const before = paused.length
            await expect(call("navigate", { tabId, action: "forward" })).rejects.toThrow(`Blocked the page from opening ${b.origin}.`)
            expect(paused).toHaveLength(before + 1)
            const listed = await call<{ tabs: { url: string }[] }>("tabs.list")
            expect(listed.tabs[0].url).toStartWith(a.origin)
          })
        } finally {
          off()
          yield* Effect.promise(() => browser.client.call(id, "session.release", {}).catch(() => {}))
        }
      }),
    { config: { hands: { enabled: true } } },
    120_000,
  )

  /** Extension-level driving: this test plays the praex side and answers `navigation.paused` with `onPaused`. */
  const raw = (id: string, onPaused: (p: { requestId: string; url: string; origin: string }) => Promise<boolean> | boolean) => {
    const call = <T>(method: Parameters<typeof browser.client.call>[1], params: Record<string, unknown> = {}) =>
      browser.client.call<T>(id, method, params, { timeoutMs: 40_000 })
    const paused: string[] = []
    const off = browser.client.on("navigation.paused", (e) => {
      if (e.session !== id) return
      const p = e.params as { requestId: string; url: string; origin: string }
      paused.push(p.origin)
      void Promise.resolve(onPaused(p)).then((allow) => browser.client.call(id, "navigation.decide", { requestId: p.requestId, allow }))
    })
    const done = async () => {
      off()
      await browser.client.call(id, "session.release", {}).catch(() => {})
    }
    return { call, paused, done }
  }
  const worker = (expression: string) => browser.evalInWorker(expression)

  // The first load of a new tab goes through the hold like any other: the page of the other site is never requested before the answer.
  it.instance(
    "a new tab whose address redirects to another site is held before that page loads, and closed when refused",
    () =>
      Effect.gen(function* () {
        const a = browser.site.a
        const b = browser.site.b
        let answer = false
        let hitsBeforeAnswer: string[] = []
        const start = hits.length // earlier tests in this file already visited b
        const ofB = () => hits.slice(start).filter((h) => h.startsWith(b.origin))
        const { call, paused, done } = raw("ses_open_redirect", async () => {
          await sleep(300)
          hitsBeforeAnswer = ofB()
          return answer
        })
        try {
          yield* Effect.promise(async () => {
            await call("origins.allow", { origin: a.origin })
            await expect(call("tabs.open", { url: page("to-b") })).rejects.toThrow(`Blocked the page from opening ${b.origin}.`)
            expect(paused).toEqual([b.origin])
            expect(hitsBeforeAnswer).toEqual([]) // b was not asked for its page while the question was open
            expect(ofB()).toEqual([]) // and never after a refusal
            expect((await call<{ tabs: unknown[] }>("tabs.list")).tabs).toEqual([]) // the tab is closed
            answer = true
            const tab = await call<{ url: string }>("tabs.open", { url: page("to-b") })
            expect(tab.url).toStartWith(b.origin)
            expect(ofB().length).toBeGreaterThan(0)
            // a, b, a (typical sign-in): b is asked about even though the chain ends on an approved site
            paused.length = 0
            const chain = await call<{ url: string }>("tabs.open", { url: page("chain-out") }).catch((e: Error) => e)
            expect(paused).toEqual([b.origin])
            expect(chain).not.toBeInstanceOf(Error)
          })
        } finally {
          yield* Effect.promise(done)
        }
      }),
    { config: { hands: { enabled: true } } },
    120_000,
  )

  // A page announces a window that the browser then refuses to open (no user activation left). Its record waits for a tab
  // that never comes; a tab the user opens meanwhile must not be taken for it.
  it.instance(
    "a tab opened by hand while a window announcement waits is neither closed nor listed in the session",
    () =>
      Effect.gen(function* () {
        const a = browser.site.a
        const manual = page("long")
        const tabUrls = async () =>
          JSON.parse((await worker(`chrome.tabs.query({}).then((t) => JSON.stringify(t.map((x) => x.url || x.pendingUrl)))`)) as string) as string[]
        const { call, done } = raw("ses_manual", async () => false)
        const blocked: string[] = []
        const off = browser.client.on("navigation.blocked", (e) => {
          if (e.session === "ses_manual") blocked.push(String(e.params.origin))
        })
        try {
          yield* Effect.promise(async () => {
            await call("origins.allow", { origin: a.origin })
            const tab = await call<{ tabId: number }>("tabs.open", { url: page("popup-late-b") })
            const ref = refOf((await call<{ text: string }>("read", { tabId: tab.tabId })).text, /button "Open popup later"/)
            await call("click", { tabId: tab.tabId, ref })
            for (let i = 0; i < 100 && blocked.length === 0; i++) await sleep(100) // the page's window.open announcement
            expect(blocked).toEqual([browser.site.b.origin])
            // the user opens a tab inside the window of that announcement
            await worker(`chrome.tabs.create({ url: ${JSON.stringify(manual)}, active: false }).then(() => 1)`)
            await sleep(1500)
            expect(await tabUrls()).toContain(manual) // still there
            expect((await call<{ tabs: { url: string }[] }>("tabs.list")).tabs.map((t) => t.url)).toEqual([page("popup-late-b")])
          })
        } finally {
          off()
          yield* Effect.promise(done)
        }
      }),
    { config: { hands: { enabled: true } } },
    120_000,
  )

  it.instance(
    "a popup-type window joins the session after approval even though it cannot be put in a tab group",
    () =>
      Effect.gen(function* () {
        const a = browser.site.a
        const { call, paused, done } = raw("ses_popup_window", async () => true)
        try {
          yield* Effect.promise(async () => {
            await call("origins.allow", { origin: a.origin })
            const tab = await call<{ tabId: number }>("tabs.open", { url: page("popup-features-b") })
            const ref = refOf((await call<{ text: string }>("read", { tabId: tab.tabId })).text, /button "Open popup window"/)
            await call("click", { tabId: tab.tabId, ref })
            expect(paused).toEqual([browser.site.b.origin])
            const listed = (await call<{ tabs: { tabId: number; url: string }[] }>("tabs.list")).tabs
            expect(listed).toHaveLength(2)
            const popup = listed.find((t) => t.url.startsWith(browser.site.b.origin))!
            expect((await call<{ text: string }>("read", { tabId: popup.tabId })).text).toContain(browser.site.b.origin)
            // the session's group was not disturbed: a tab opened afterwards joins the same group as the first one
            const next = await call<{ tabId: number }>("tabs.open", { url: page("long") })
            const groups = JSON.parse(
              (await worker(`Promise.all([${tab.tabId}, ${next.tabId}].map((id) => chrome.tabs.get(id))).then((t) => JSON.stringify(t.map((x) => x.groupId)))`)) as string,
            ) as number[]
            expect(groups[0]).toBeGreaterThan(-1)
            expect(groups[1]).toBe(groups[0])
          })
        } finally {
          yield* Effect.promise(done)
        }
      }),
    { config: { hands: { enabled: true } } },
    120_000,
  )

  it.instance(
    "a new session tab opens in the focused normal window, not the first one in the list",
    () =>
      Effect.gen(function* () {
        const a = browser.site.a
        const { call, done } = raw("ses_focused_window", async () => true)
        let second = -1
        try {
          yield* Effect.promise(async () => {
            second = (await worker(`chrome.windows.create({ focused: true, type: "normal", url: "about:blank" }).then((w) => w.id)`)) as number
            const focused = (await worker(`chrome.windows.getLastFocused({ windowTypes: ["normal"] }).then((w) => w.id)`)) as number
            expect(focused).toBe(second) // the premise: focus really moved, otherwise this test proves nothing
            await call("origins.allow", { origin: a.origin })
            const tab = await call<{ tabId: number }>("tabs.open", { url: page("long") })
            const windowId = (await worker(`chrome.tabs.get(${tab.tabId}).then((t) => t.windowId)`)) as number
            expect(windowId).toBe(second)
          })
        } finally {
          if (second > -1) yield* Effect.promise(() => worker(`chrome.windows.remove(${second}).then(() => true)`).catch(() => undefined))
          yield* Effect.promise(done)
        }
      }),
    { config: { hands: { enabled: true } } },
    120_000,
  )

  // Site b gets a service worker that answers navigations from its cache, visited in a scratch tab outside any session.
  // Then a session tab on site a follows a link to b (not approved in that session).
  it.instance(
    "a navigation that a service worker would answer is still held, and a refusal keeps the tab where it was",
    () =>
      Effect.gen(function* () {
        const a = browser.site.a
        const b = browser.site.b
        echoes.length = 0
        yield* Effect.promise(async () => {
          await worker(`chrome.tabs.create({ url: ${JSON.stringify(page("sw-register", b))}, active: false }).then((t) => t.id)`)
          for (let i = 0; i < 100 && !echoes.includes("sw-ready"); i++) await sleep(100)
          expect(echoes).toContain("sw-ready")
        })
        const { call, paused, done } = raw("ses_worker", async () => false)
        try {
          yield* Effect.promise(async () => {
            await call("origins.allow", { origin: a.origin })
            const tab = await call<{ tabId: number }>("tabs.open", { url: page("link-b") })
            const ref = refOf((await call<{ text: string }>("read", { tabId: tab.tabId })).text, /link "Open site b"/)
            await call("click", { tabId: tab.tabId, ref })
            expect(paused).toEqual([b.origin])
            const listed = (await call<{ tabs: { url: string }[] }>("tabs.list")).tabs
            expect(listed[0].url).toBe(page("link-b"))
            // after an action has come and gone (it turns the Network domain on and off), a page that goes to b on its own
            // timer, with no call running, is still blocked and not served from the worker
            const blocked: string[] = []
            const off = browser.client.on("navigation.blocked", (e) => {
              if (e.session === "ses_worker") blocked.push(String(e.params.origin))
            })
            const later = await call<{ tabId: number }>("tabs.open", { url: page("delayed-b") })
            const go = refOf((await call<{ text: string }>("read", { tabId: later.tabId })).text, /button "Go later"/)
            await call("click", { tabId: later.tabId, ref: go })
            await sleep(2500)
            off()
            expect(blocked).toEqual([b.origin])
            expect((await call<{ tabs: { tabId: number; url: string }[] }>("tabs.list")).tabs.find((t) => t.tabId === later.tabId)!.url).toBe(page("delayed-b"))
          })
        } finally {
          yield* Effect.promise(done)
        }
      }),
    { config: { hands: { enabled: true } } },
    120_000,
  )
})
