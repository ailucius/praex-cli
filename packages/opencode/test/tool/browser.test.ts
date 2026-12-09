import { afterAll, afterEach, beforeAll, describe, expect } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { Agent } from "../../src/agent/agent"
import { Truncate } from "@/tool/truncate"
import { Session } from "../../src/session/session"
import { SessionID, MessageID } from "../../src/session/schema"
import { Token } from "@/util/token"
import { HandsError } from "../../src/hands/errors"
import { markUsed } from "../../src/hands/access"
import { BrowserTabsTool } from "../../src/tool/browser/tabs"
import { BrowserNavigateTool } from "../../src/tool/browser/navigate"
import { BrowserReadTool } from "../../src/tool/browser/read"
import { BrowserScrollTool } from "../../src/tool/browser/scroll"
import { BrowserScreenshotTool } from "../../src/tool/browser/screenshot"
import { BrowserClickTool } from "../../src/tool/browser/click"
import { BrowserTypeTool } from "../../src/tool/browser/type"
import { BrowserKeyTool } from "../../src/tool/browser/key"
import { useHooks } from "../../src/tool/browser/shared"
import { testEffect } from "../lib/effect"

type Call = { session: string; method: string; params: any; opts: any }
type Asked = { permission: string; patterns: readonly string[]; always: readonly string[]; metadata: Record<string, any> }

let interactive = true
let installed = true
let calls: Call[] = []
let events: string[] = []
let handler: (method: string, params: any) => unknown = () => ({})
let listeners: ((e: { event: string; session?: string; params: Record<string, unknown> }) => void)[] = []

// The hooks are module-wide: set them for this file's tests only, so other test files in the process see the real client.
beforeAll(() =>
  useHooks({
    installed: () => installed,
    client: async () =>
      ({
        on: (_event: string, fn: (e: any) => void) => {
          listeners.push(fn)
          return () => void (listeners = listeners.filter((l) => l !== fn))
        },
        call: async (session: string, method: string, params: any, opts: any) => {
          calls.push({ session, method, params, opts })
          events.push(method)
          const result = handler(method, params)
          if (result instanceof Error) throw result
          return result as any
        },
      }) as any,
  }),
)
afterAll(() => useHooks())

afterEach(() => {
  interactive = true
  installed = true
  calls = []
  events = []
  listeners = []
  handler = () => ({})
})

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
  const sessionID = SessionID.make(`ses_browser_${++counter}`)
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
      ask: (input: Asked) =>
        Effect.sync(() => {
          asked.push(input)
          events.push(`ask:${input.permission}`)
        }),
    },
  }
}

const tab = (url = "https://a.test/page?q=1") => ({ tabs: [{ tabId: 4, url, title: "Page", selected: true }] })
const field = (over: Record<string, unknown> = {}) => ({
  role: "button",
  name: "Next",
  origin: "https://a.test",
  field: null,
  ...over,
})

const tools = { BrowserTabsTool, BrowserNavigateTool, BrowserReadTool, BrowserScrollTool, BrowserScreenshotTool, BrowserClickTool, BrowserTypeTool, BrowserKeyTool }

const exec = <K extends keyof typeof tools>(name: K, args: Record<string, unknown>, ctx: ReturnType<typeof fakeCtx>["ctx"]) =>
  Effect.gen(function* () {
    const info = yield* (tools[name] as any)
    const def = yield* info.init()
    return yield* def.execute(args, ctx)
  }) as Effect.Effect<{ output: string; attachments?: any[]; metadata: any }, never, never>

const initDef = (info: unknown) =>
  Effect.gen(function* () {
    const resolved = yield* info as Effect.Effect<{ init: () => Effect.Effect<{ description: string }> }>
    return yield* resolved.init()
  }) as Effect.Effect<{ description: string }, never, never>

const failure = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) throw new Error("expected a failure")
  return String((Cause.squash(exit.cause) as Error).message)
}

describe("tool.browser", () => {
  it.instance("a password ref is refused before any ask or click", () =>
    Effect.gen(function* () {
      const { ctx, asked } = fakeCtx()
      handler = (m) => (m === "tabs.list" ? tab() : field({ role: "textbox", name: "Secret", field: "password" }))
      const exit = yield* Effect.exit(exec("BrowserClickTool", { ref: "e3" }, ctx))
      expect(failure(exit)).toContain("password field")
      expect(failure(exit)).toContain("Ask the user")
      expect(asked).toEqual([])
      expect(calls.map((c) => c.method)).toEqual(["tabs.list", "inspect"])
    }),
  )

  it.instance("every non-null field kind is refused and named truthfully", () =>
    Effect.gen(function* () {
      const kinds: [string, string][] = [
        ["password", "password field"],
        ["card", "card number field"],
        ["captcha", "CAPTCHA"],
        ["frame", "embedded frame Praex cannot check"],
      ]
      for (const [kind, text] of kinds) {
        const { ctx, asked } = fakeCtx()
        handler = (m) => (m === "tabs.list" ? tab() : field({ field: kind }))
        const exit = yield* Effect.exit(exec("BrowserTypeTool", { ref: "e1", text: "x" }, ctx))
        expect(failure(exit)).toContain(text)
        expect(asked).toEqual([])
        expect(calls.some((c) => c.method === "type")).toBe(false)
        calls = []
      }
    }),
  )

  it.instance("clicking Place order asks browser_act with a final-control risk, before the click", () =>
    Effect.gen(function* () {
      const { ctx, asked, sessionID } = fakeCtx()
      markUsed(sessionID, "https://a.test")
      handler = (m) => (m === "tabs.list" ? tab() : m === "inspect" ? field({ name: "Place order" }) : { text: "after" })
      const result = yield* exec("BrowserClickTool", { ref: "e9" }, ctx)
      expect(asked).toHaveLength(1)
      expect(asked[0].permission).toBe("browser_act")
      expect(asked[0].patterns).toEqual(["https://a.test"])
      expect(asked[0].metadata.risk).toBe('Clicks "Place order" on a.test')
      expect(events.indexOf("ask:browser_act")).toBeLessThan(events.indexOf("click"))
      expect(result.output).toContain("after")
    }),
  )

  it.instance("a normal button on a used site asks without a risk; the ask uses the origin, not the full URL", () =>
    Effect.gen(function* () {
      const { ctx, asked, sessionID } = fakeCtx()
      markUsed(sessionID, "https://a.test")
      handler = (m) => (m === "tabs.list" ? tab("https://a.test/deep/path?x=1#h") : m === "inspect" ? field() : {})
      yield* exec("BrowserClickTool", { x: 10, y: 20, button: "right", double: true }, ctx)
      expect(asked[0].metadata.risk).toBeUndefined()
      expect(asked[0].patterns).toEqual(["https://a.test"])
      const click = calls.find((c) => c.method === "click")!
      expect(click.params).toEqual({ tabId: 4, origin: "https://a.test", x: 10, y: 20, button: "right", double: true })
      expect(calls.find((c) => c.method === "inspect")!.params).toEqual({ tabId: 4, origin: "https://a.test", x: 10, y: 20 })
    }),
  )

  it.instance("an action asks for the origin inspect reports (a frame's own site), not the tab's", () =>
    Effect.gen(function* () {
      const { ctx, asked } = fakeCtx()
      handler = (m) => (m === "tabs.list" ? tab("https://a.test/") : m === "inspect" ? field({ origin: "https://b.test" }) : {})
      yield* exec("BrowserClickTool", { x: 1, y: 2 }, ctx)
      expect(asked[0].patterns).toEqual(["https://b.test"])
      expect(String(asked[0].metadata.risk)).toStartWith("First time Praex uses b.test")
    }),
  )

  it.instance("an input into a frame also names the frame's site the question was about; one on the page's own site does not", () =>
    Effect.gen(function* () {
      const { ctx } = fakeCtx()
      let origin = "https://frame.test"
      handler = (m) => (m === "tabs.list" ? tab("https://a.test/") : m === "inspect" ? field({ origin }) : {})
      yield* exec("BrowserClickTool", { x: 1, y: 2 }, ctx)
      yield* exec("BrowserTypeTool", { ref: "e1-2", text: "x" }, ctx)
      yield* exec("BrowserKeyTool", { keys: "Escape" }, ctx)
      origin = "https://a.test"
      yield* exec("BrowserClickTool", { x: 1, y: 2 }, ctx)
      const inputs = calls.filter((c) => c.method === "click" || c.method === "type" || c.method === "key")
      expect(inputs.map((c) => c.params.frameOrigin)).toEqual(["https://frame.test", "https://frame.test", "https://frame.test", undefined])
      expect(inputs.map((c) => c.params.origin)).toEqual(Array(4).fill("https://a.test"))
    }),
  )

  it.instance("an action whose tab moved on afterwards is reported as done, with the extension's note in place of the page", () =>
    Effect.gen(function* () {
      const { ctx, sessionID } = fakeCtx()
      markUsed(sessionID, "https://a.test")
      handler = (m) =>
        m === "tabs.list" ? tab() : m === "inspect" ? field() : { text: "The tab then moved to another site. List the tabs again." }
      const result = yield* exec("BrowserClickTool", { ref: "e1-2" }, ctx)
      expect(result.output).toBe('Clicked button "Next".\nThe tab then moved to another site. List the tabs again.')
    }),
  )

  it.instance("every page request names the site of the tab the tool saw, the page's own site even for a click into a frame", () =>
    Effect.gen(function* () {
      const { ctx } = fakeCtx()
      handler = (m) =>
        m === "tabs.list"
          ? tab()
          : m === "inspect"
            ? field({ origin: "https://frame.test" })
            : m === "read"
              ? { text: "page text" }
              : m === "screenshot"
                ? { png: "AAAA" }
                : {}
      yield* exec("BrowserReadTool", {}, ctx)
      yield* exec("BrowserScrollTool", { direction: "down" }, ctx)
      yield* exec("BrowserScreenshotTool", {}, ctx)
      yield* exec("BrowserClickTool", { x: 1, y: 2 }, ctx)
      yield* exec("BrowserTypeTool", { ref: "e1-2", text: "x" }, ctx)
      yield* exec("BrowserKeyTool", { keys: "Escape" }, ctx)
      const page = calls.filter((c) => c.method !== "tabs.list" && c.method !== "origins.allow")
      expect(page.map((c) => c.method)).toEqual(["read", "scroll", "screenshot", "inspect", "click", "inspect", "type", "inspect", "key"])
      expect(page.map((c) => c.params.origin)).toEqual(Array(9).fill("https://a.test"))
    }),
  )

  it.instance("a tab that moved to another site fails the tool with the plain refusal", () =>
    Effect.gen(function* () {
      const { ctx, sessionID } = fakeCtx()
      markUsed(sessionID, "https://a.test")
      handler = (m) => (m === "tabs.list" ? tab() : new HandsError("site_changed"))
      const exit = yield* Effect.exit(exec("BrowserReadTool", {}, ctx))
      expect(failure(exit)).toBe("The tab moved to another site. List the tabs again.")
    }),
  )

  it.instance("a session without the guard rule gets the not_interactive message and no client call", () =>
    Effect.gen(function* () {
      interactive = false
      const { ctx, asked } = fakeCtx()
      const exit = yield* Effect.exit(exec("BrowserReadTool", {}, ctx))
      expect(failure(exit)).toContain("interactive Praex sessions only")
      expect(calls).toEqual([])
      expect(asked).toEqual([])
      const open = yield* Effect.exit(exec("BrowserTabsTool", { action: "open", url: "https://a.test/" }, ctx))
      expect(failure(open)).toContain("interactive Praex sessions only")
      expect(calls).toEqual([])
      expect(asked).toEqual([])
    }),
  )

  it.instance("browser_screenshot returns one PNG attachment and the sentence", () =>
    Effect.gen(function* () {
      const { ctx, asked } = fakeCtx()
      handler = (m) => (m === "tabs.list" ? tab() : { png: "AAAA" })
      const result = yield* exec("BrowserScreenshotTool", {}, ctx)
      expect(result.output).toBe("Screenshot taken. If you cannot see images, use browser_read instead.")
      expect(result.attachments).toEqual([{ type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" }])
      expect(asked[0].permission).toBe("browser")
    }),
  )

  it.instance("the eight descriptions together are under 1,500 tokens", () =>
    Effect.gen(function* () {
      let total = 0
      for (const info of Object.values(tools)) {
        const def = yield* initDef(info)
        expect(def.description.length).toBeGreaterThan(40)
        expect(def.description).not.toMatch(/[–—]/)
        total += Token.estimate(def.description)
      }
      expect(total, `descriptions total ${total} tokens (characters / 4)`).toBeLessThan(1500)
    }),
  )

  it.instance("browser_navigate and browser_tabs share one line on local addresses, which says to open a local page to see it", () =>
    Effect.gen(function* () {
      const local = (description: string) => description.split("\n").filter((l) => l.startsWith("Local addresses"))
      const navigate = local((yield* initDef(BrowserNavigateTool)).description)
      const tabs = local((yield* initDef(BrowserTabsTool)).description)
      expect(navigate).toHaveLength(1)
      expect(tabs).toEqual(navigate)
      expect(navigate[0]).toContain(
        "To see what a local page shows after its scripts run (rendered text, layout, errors), open it in the test browser and read it, rather than reading its source or calling its API by hand.",
      )
    }),
  )

  it.instance("two calls in flight hear one held navigation: one question, no false note", () =>
    Effect.gen(function* () {
      const { ctx, asked, sessionID } = fakeCtx()
      markUsed(sessionID, "https://a.test")
      // the second question about b (if there were one) is refused: that would show up as a false note
      let questions = 0
      const refusing = {
        ...ctx,
        ask: (input: Asked) =>
          input.patterns.some((p) => p === "https://b.test") && ++questions > 1 ? Effect.die(new Error("rejected")) : ctx.ask(input),
      }
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      handler = (m) => (m === "tabs.list" ? tab() : m === "read" ? gate.then(() => ({ text: "page" })) : {})
      const first = yield* Effect.forkChild(exec("BrowserReadTool", {}, refusing as never))
      const second = yield* Effect.forkChild(exec("BrowserReadTool", {}, refusing as never))
      for (let i = 0; i < 100 && calls.filter((c) => c.method === "read").length < 2; i++) yield* Effect.sleep("20 millis")
      expect(calls.filter((c) => c.method === "read")).toHaveLength(2)
      const event = { event: "navigation.paused", session: sessionID, params: { requestId: "4/job-1", tabId: 4, url: "https://b.test/", origin: "https://b.test" } }
      for (const listener of [...listeners]) listener(event as never)
      for (let i = 0; i < 100 && !calls.some((c) => c.method === "navigation.decide"); i++) yield* Effect.sleep("20 millis")
      release()
      const outputs = [(yield* Fiber.join(first)).output, (yield* Fiber.join(second)).output]
      expect(asked.filter((a) => a.patterns.some((p) => p === "https://b.test"))).toHaveLength(1)
      expect(calls.filter((c) => c.method === "navigation.decide")).toHaveLength(1)
      expect(calls.find((c) => c.method === "navigation.decide")!.params).toEqual({ requestId: "4/job-1", allow: true })
      for (const output of outputs) expect(output).not.toContain("Blocked the page")
    }),
  )

  it.instance("the session title goes along on the first call only", () =>
    Effect.gen(function* () {
      const { ctx } = fakeCtx()
      handler = (m) => (m === "tabs.list" ? tab() : { text: "t" })
      yield* exec("BrowserReadTool", {}, ctx)
      yield* exec("BrowserReadTool", {}, ctx)
      expect(calls[0].opts.title).toBe("Test session")
      expect(calls.slice(1).every((c) => c.opts.title === undefined)).toBe(true)
      expect(calls.every((c) => c.opts.signal === ctx.abort)).toBe(true)
    }),
  )

  it.instance("not_running becomes not_installed when the host is not set up", () =>
    Effect.gen(function* () {
      installed = false
      handler = () => new HandsError("not_running")
      const exit = yield* Effect.exit(exec("BrowserReadTool", {}, fakeCtx().ctx))
      expect(failure(exit)).toContain("praex hands install")
      installed = true
      const again = yield* Effect.exit(exec("BrowserReadTool", {}, fakeCtx().ctx))
      expect(failure(again)).toContain("Open Chrome")
    }),
  )

  it.instance("with no selected tab the tool says to open one and never opens one", () =>
    Effect.gen(function* () {
      handler = () => ({ tabs: [{ tabId: 1, url: "https://a.test/", title: "x", selected: false }] })
      const exit = yield* Effect.exit(exec("BrowserReadTool", {}, fakeCtx().ctx))
      expect(failure(exit)).toContain("browser_tabs")
      expect(calls.some((c) => c.method === "tabs.open")).toBe(false)
    }),
  )

  it.instance("open asks for the target origin before opening, navigate asks for its target", () =>
    Effect.gen(function* () {
      const { ctx, asked } = fakeCtx()
      handler = (m) => (m === "tabs.open" ? { tabId: 9, url: "https://shop.test/x", title: "Shop" } : m === "tabs.list" ? tab() : m === "navigate" ? { url: "https://c.test/", title: "C" } : {})
      const opened = yield* exec("BrowserTabsTool", { action: "open", url: "https://shop.test/x" }, ctx)
      expect(asked[0].permission).toBe("browser")
      expect(asked[0].patterns).toEqual(["https://shop.test"])
      expect(String(asked[0].metadata.risk)).toStartWith("First time Praex uses shop.test")
      expect(events.indexOf("ask:browser")).toBeLessThan(events.indexOf("tabs.open"))
      expect(opened.output).toContain("tab 9")
      yield* exec("BrowserNavigateTool", { url: "https://c.test/" }, ctx)
      expect(asked[1].patterns).toEqual(["https://c.test"])
      expect(String(asked[1].metadata.risk)).toStartWith("First time Praex uses c.test")
      yield* exec("BrowserNavigateTool", { action: "back" }, ctx)
      expect(asked[2].patterns).toEqual(["https://a.test"])
      const bad = yield* Effect.exit(exec("BrowserTabsTool", { action: "open", url: "file:///etc/passwd" }, ctx))
      expect(failure(bad)).toContain("http")
    }),
  )

  it.instance("list, close and select act on tab ids with no ask", () =>
    Effect.gen(function* () {
      const { ctx, asked } = fakeCtx()
      handler = (m) => (m === "tabs.list" ? tab() : {})
      const listed = yield* exec("BrowserTabsTool", { action: "list" }, ctx)
      expect(listed.output).toContain("tab 4 (selected)")
      yield* exec("BrowserTabsTool", { action: "close", tabId: 4 }, ctx)
      yield* exec("BrowserTabsTool", { action: "select", tabId: 4 }, ctx)
      expect(calls.filter((c) => c.method === "tabs.close" || c.method === "tabs.select").map((c) => c.params)).toEqual([{ tabId: 4 }, { tabId: 4 }])
      expect(asked).toEqual([])
      expect(failure(yield* Effect.exit(exec("BrowserTabsTool", { action: "close" }, ctx)))).toContain("tabId")
    }),
  )

  it.instance("read pages with next, and an action result with next, dialog and file picker text", () =>
    Effect.gen(function* () {
      const { ctx, sessionID } = fakeCtx()
      markUsed(sessionID, "https://a.test")
      handler = (m, p) =>
        m === "tabs.list"
          ? tab()
          : m === "read"
            ? { text: "page text", next: 41 }
            : m === "inspect"
              ? field()
              : { text: "A file picker opened. Ask the user to choose the file.\nafter", next: 7, dialog: { type: "confirm", message: "Sure?" } }
      const read = yield* exec("BrowserReadTool", { query: "x", from: 12 }, ctx)
      expect(read.output).toContain("browser_read with from set to 41")
      expect(calls.find((c) => c.method === "read")!.params).toEqual({ tabId: 4, origin: "https://a.test", query: "x", from: 12 })
      const click = yield* exec("BrowserClickTool", { ref: "e1" }, ctx)
      expect(click.output).toContain("A file picker opened. Ask the user to choose the file.")
      expect(click.output).toContain("from set to 7")
      expect(click.output).toContain('A confirm dialog opened: "Sure?"')
      expect(click.output).toContain("Enter accepts, Escape dismisses")
      const quiet = yield* exec("BrowserClickTool", { ref: "e1", snapshot: false }, ctx)
      expect(quiet.output).not.toContain("file picker")
      expect(quiet.output).not.toContain("from set to")
      // the extension is told, so it skips the follow-up read instead of reading a page nobody sees
      expect(calls.filter((c) => c.method === "click").map((c) => c.params)).toEqual([
        { tabId: 4, origin: "https://a.test", ref: "e1" },
        { tabId: 4, origin: "https://a.test", ref: "e1", snapshot: false },
      ])
    }),
  )

  it.instance("type: the field's own name is not a final step, Enter through a final submit button is", () =>
    Effect.gen(function* () {
      const { ctx, asked, sessionID } = fakeCtx()
      markUsed(sessionID, "https://a.test")
      handler = (m) => (m === "tabs.list" ? tab() : m === "inspect" ? field({ role: "textbox", name: "Post title", submitName: "Place order" }) : { text: "t" })
      yield* exec("BrowserTypeTool", { ref: "e2", text: "Zdravo, ćevapi 😀" }, ctx)
      expect(asked[0].metadata.risk).toBeUndefined()
      yield* exec("BrowserTypeTool", { ref: "e2", text: "Ana", clear: true, submit: true }, ctx)
      expect(asked[1].metadata.risk).toBe('Clicks "Place order" on a.test')
      expect(calls.filter((c) => c.method === "type").map((c) => c.params)).toEqual([
        { tabId: 4, origin: "https://a.test", ref: "e2", text: "Zdravo, ćevapi 😀" },
        { tabId: 4, origin: "https://a.test", ref: "e2", text: "Ana", clear: true, submit: true },
      ])
    }),
  )

  describe("browser_key", () => {
    const dialogOpen = (type: string) => new HandsError("failed", `A ${type} dialog is open: "Delete everything?". Answer it with the key tool: Enter accepts, Escape dismisses.`)
    const withDialog = (type: string) => (m: string) =>
      m === "tabs.list" ? tab() : m === "inspect" ? dialogOpen(type) : { text: "closed" }

    it.instance("Enter on an open confirm does not inspect the page and asks as a final step", () =>
      Effect.gen(function* () {
        const { ctx, asked, sessionID } = fakeCtx()
        markUsed(sessionID, "https://a.test")
        handler = withDialog("confirm")
        const result = yield* exec("BrowserKeyTool", { keys: "Enter" }, ctx)
        expect(asked[0].permission).toBe("browser_act")
        expect(String(asked[0].metadata.risk)).toStartWith("Clicks ")
        expect(calls.some((c) => c.method === "key")).toBe(true)
        expect(result.output).toContain("closed")
      }),
    )

    it.instance("Escape on a confirm, and Enter on an alert, are not final steps", () =>
      Effect.gen(function* () {
        const { ctx, asked, sessionID } = fakeCtx()
        markUsed(sessionID, "https://a.test")
        handler = withDialog("confirm")
        yield* exec("BrowserKeyTool", { keys: "Escape" }, ctx)
        handler = withDialog("alert")
        yield* exec("BrowserKeyTool", { keys: "Enter" }, ctx)
        expect(asked).toHaveLength(2)
        expect(asked[0].metadata.risk).toBeUndefined()
        expect(asked[1].metadata.risk).toBeUndefined()
      }),
    )

    it.instance("other keys while a dialog is open surface the extension's message and ask nothing", () =>
      Effect.gen(function* () {
        const { ctx, asked } = fakeCtx()
        handler = withDialog("confirm")
        const exit = yield* Effect.exit(exec("BrowserKeyTool", { keys: "Tab" }, ctx))
        expect(failure(exit)).toContain("dialog is open")
        expect(asked).toEqual([])
      }),
    )

    it.instance("Enter or Space anywhere but first in a key sequence is refused before any ask or call; other sequences still work", () =>
      Effect.gen(function* () {
        const { ctx, asked, sessionID } = fakeCtx()
        markUsed(sessionID, "https://a.test")
        handler = (m) => (m === "tabs.list" ? tab() : m === "inspect" ? field() : { text: "t" })
        for (const keys of ["Tab Tab Enter", "Tab Space", "Shift+Tab Enter", "ArrowDown Enter", "Tab Control+Space", "Enter Enter", "Space Enter", "Escape Enter", "Escape Space", "a b Enter", "Tab Control+Enter", "  tab   ENTER "]) {
          const exit = yield* Effect.exit(exec("BrowserKeyTool", { keys }, ctx))
          expect(failure(exit)).toContain("in its own browser_key call")
          expect(asked).toEqual([])
          expect(calls).toEqual([])
        }
        yield* exec("BrowserKeyTool", { keys: "Tab Tab" }, ctx)
        yield* exec("BrowserKeyTool", { keys: "Enter" }, ctx)
        yield* exec("BrowserKeyTool", { keys: "Enter Tab" }, ctx)
        yield* exec("BrowserKeyTool", { keys: "Space" }, ctx)
        expect(calls.filter((c) => c.method === "key").map((c) => c.params.keys)).toEqual(["Tab Tab", "Enter", "Enter Tab", "Space"])
      }),
    )

    it.instance("a key into a password field is refused; Enter in a form uses the submit button's name", () =>
      Effect.gen(function* () {
        const { ctx, asked, sessionID } = fakeCtx()
        markUsed(sessionID, "https://a.test")
        handler = (m) => (m === "tabs.list" ? tab() : m === "inspect" ? field({ role: "textbox", name: "Secret", field: "password" }) : {})
        expect(failure(yield* Effect.exit(exec("BrowserKeyTool", { keys: "a" }, ctx)))).toContain("password field")
        handler = (m) => (m === "tabs.list" ? tab() : m === "inspect" ? field({ role: "textbox", name: "Order number", submitName: "Pay now" }) : { text: "t" })
        yield* exec("BrowserKeyTool", { keys: "Enter" }, ctx)
        yield* exec("BrowserKeyTool", { keys: "a" }, ctx)
        expect(asked).toHaveLength(2)
        expect(asked[0].metadata.risk).toBe('Clicks "Pay now" on a.test')
        expect(asked[1].metadata.risk).toBeUndefined()
      }),
    )
  })
})
