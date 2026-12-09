import os from "node:os"
import { Effect, type Context } from "effect"
import { Session } from "@/session/session"
import * as Access from "../../hands/access"
import { getClient } from "../../hands/client"
import { HandsError } from "../../hands/errors"
import { isInstalled } from "../../hands/install"
import { isLocalOrigin } from "../../hands/local/address"
import { getTestBrowser, type TestBrowser } from "../../hands/local/backend"
import { mode } from "../../hands/local/mode"
import { createRouter, heldNonLocal, type Caller, type Router } from "../../hands/local/router"
import type { Method, PageMethod } from "../../hands/protocol"
import type * as Tool from "../tool"

/** Every call goes through the router: to Hands, or to the test browser for local addresses and its tabs. */
let router: Router = createRouter({ hands: getClient, test: getTestBrowser })
const provider = async (): Promise<Router> => router
let installed = () => isInstalled({ platform: process.platform, home: os.homedir() })

/** Test hook: replaces the Hands connection, the test browser and the installed check. Call with no argument to restore. */
export function useHooks(hooks: { client?: () => Promise<Caller>; installed?: () => boolean; test?: () => TestBrowser } = {}) {
  router.dispose()
  router = createRouter({ hands: hooks.client ?? getClient, test: hooks.test ?? getTestBrowser })
  installed = hooks.installed ?? (() => isInstalled({ platform: process.platform, home: os.homedir() }))
}

/**
 * True for a tab of the test browser (also one that closed when it stopped), and only while the test browser is on.
 * With it off every call goes to Hands, and Chrome's own tab ids can be as high as the test browser's, so the range
 * alone must never make a check quiet: the quiet checks follow where the router sends the call.
 */
export const isTestTab = (tabId: number): boolean => mode().test && router.isTestTab(tabId)

// Approved origins go to their browser as soon as a check passes, before the action that could navigate there: a quiet
// check's to the test browser only, one the user answered to Hands.
Access.setOriginSink(async (sessionID, origin, signal, opts) =>
  (await provider()).call(
    sessionID,
    "origins.allow",
    { origin },
    { timeoutMs: 5_000, side: opts?.test ? "test" : "hands", ...(signal ? { signal } : {}) },
  ),
)

// Sessions whose title the host has already been told about, in this process.
const titled = new Set<string>()

/** Things the page did that the next tool result of the session has to say first. Said once. */
const notes = new Map<string, string[]>()

function addNote(sessionID: string, text: string) {
  const list = notes.get(sessionID) ?? []
  if (!list.includes(text)) list.push(text)
  notes.set(sessionID, list)
}

const takeNotes = (sessionID: string): string[] => {
  const list = notes.get(sessionID) ?? []
  notes.delete(sessionID)
  return list
}

/**
 * Runs a tool body with the session service captured at init, and turns failures into tool errors (defects the runner reports).
 * With `ctx`, pending notes (blocked navigations) go in front of the tool's output.
 */
export const settle =
  (sessions: Session.Interface, ctx?: Pick<Tool.Context, "sessionID">) =>
  <A>(self: Effect.Effect<A, Error, Session.Service>): Effect.Effect<A> =>
    self.pipe(
      Effect.provideService(Session.Service, sessions),
      Effect.orDie,
      Effect.map((result) => {
        const said = ctx ? takeNotes(ctx.sessionID) : []
        const output = (result as { output?: unknown } | undefined)?.output
        if (!said.length || typeof output !== "string") return result
        return { ...result, output: `${said.join("\n")}\n${output}` }
      }),
    )

export type Ctx = Pick<Tool.Context, "sessionID" | "abort" | "ask">

function toError(error: unknown): Error {
  if (error instanceof HandsError && error.code === "not_running" && !installed()) return new HandsError("not_installed")
  return error instanceof Error ? error : new Error(String(error))
}

// A held navigation fails in the extension after 120 s; a call that may be holding one waits a little longer than that.
const HOLDS = new Set<Method>(["navigate", "tabs.open", "click", "type", "key"])
const HOLD_CALL_MS = 130_000

const watched = new WeakSet<object>()

/** Navigations the extension refused while no call of the session was running become notes for its next result. */
function watchBlocked(client: Caller) {
  if (!client.on || watched.has(client)) return
  watched.add(client)
  client.on("navigation.blocked", (e) => {
    if (typeof e.session === "string" && typeof e.params.origin === "string")
      addNote(e.session, `The page tried to open ${e.params.origin} while no action was running. Blocked.`)
  })
}

// Several calls of one session can be pending at once and each one hears every `navigation.paused` of the session.
// A navigation is answered by the first listener only, and one origin is asked about once at a time per session.
const claimed = new Set<string>()
const asking = new Map<string, Promise<boolean>>()

/**
 * Answers one `navigation.paused`: the first-use question for the site, then the browser's decide. A hold of the test
 * browser (only the router marks one so) asks nothing: a local site goes through the quiet check, where only a deny
 * rule stops it, and any other site stays out of it.
 */
async function answerPaused(
  ctx: Ctx,
  services: Context.Context<never>,
  client: Caller,
  params: Record<string, unknown>,
  denied: string[],
) {
  const requestId = String(params.requestId)
  if (claimed.has(requestId)) return
  claimed.add(requestId)
  setTimeout(() => claimed.delete(requestId), 300_000).unref?.()
  const origin = String(params.origin)
  const test = params.backend === "test"
  if (test && !isLocalOrigin(origin)) {
    addNote(ctx.sessionID, heldNonLocal(origin, mode().hands))
    await client.call(ctx.sessionID, "navigation.decide", { requestId: params.requestId, allow: false }).catch(() => {})
    return
  }
  // A quiet check never answers a hold of the user's own Chrome, nor the other way round.
  const key = `${ctx.sessionID}|${test ? "test|" : ""}${origin}`
  let question = asking.get(key)
  if (!question) {
    const ask = (async () => {
      try {
        // The ask needs the calling fiber's services (the project instance), so it runs with the ones the call has.
        const detail = `The page is opening ${short(String(params.url), 200)}`
        await Effect.runPromiseWith(services)(Access.askLook(ctx, origin, detail, { test }), {
          signal: ctx.abort,
        })
        return true
      } catch {
        if (!ctx.abort.aborted) denied.push(origin)
        return false
      }
    })()
    question = ask.finally(() => asking.delete(key))
    asking.set(key, question)
  }
  const allow = await question
  await client.call(ctx.sessionID, "navigation.decide", { requestId: params.requestId, allow }).catch(() => {})
}

/**
 * One call to the browser. Fails (typed, with the user-facing text) when the session is not interactive, when the
 * host is not set up or not running, or when the extension answers with an error. The title of the session goes
 * along on its first call only. While the call is pending, a page navigating to a site the session has not used asks
 * the first-use question here, and the answer goes back to the extension, which was holding the navigation.
 * Requests about a page's content go through `runOn`, which names the site.
 */
export const run = <T>(ctx: Ctx, method: Exclude<Method, PageMethod>, params: Record<string, unknown>) => send<T>(ctx, method, params)

/**
 * One request about the page in `tab`: it carries the tab and the site the tool saw there, the origin of the address
 * tabs.list gave. That is the site the tool asked about (for a click into a frame, the page that holds the frame). The
 * extension refuses the request when the tab shows another site by the time it runs.
 */
export const runOn = <T>(ctx: Ctx, tab: Tab, method: PageMethod, params: Record<string, unknown> = {}) =>
  send<T>(ctx, method, { ...params, tabId: tab.tabId, origin: originOf(tab.url) })

const send = <T>(ctx: Ctx, method: Method, params: Record<string, unknown>): Effect.Effect<T, Error, Session.Service> =>
  Effect.gen(function* () {
    // Hands drives the user's own Chrome: interactive sessions only. The test browser needs none, and a list of both
    // sides leaves Hands out for a session that may not use it.
    const side = router.side(method, params)
    let hands: boolean | undefined
    if (side === "hands") yield* Access.requireInteractive(ctx)
    else if (side === "both") hands = yield* Access.interactive(ctx.sessionID)
    // The title is for the Hands popup: it goes along on the session's first call that reaches Hands.
    const toHands = side === "hands" || (side === "both" && hands === true && mode().hands)
    const first = toHands && !titled.has(ctx.sessionID)
    let title: string | undefined
    if (first) {
      const sessions = yield* Session.Service
      title = (yield* sessions.get(ctx.sessionID).pipe(Effect.catchCause(() => Effect.succeed(undefined))))?.title
    }
    const denied: string[] = []
    const services = yield* Effect.context<never>()
    const result = yield* Effect.tryPromise({
      try: async () => {
        const client = await provider()
        watchBlocked(client)
        const answers: Promise<void>[] = []
        const off = client.on?.("navigation.paused", (e) => {
          if (e.session === ctx.sessionID) answers.push(answerPaused(ctx, services, client, e.params, denied))
        })
        try {
          return await client.call<T>(ctx.sessionID, method, params, {
            signal: ctx.abort,
            ...(HOLDS.has(method) ? { timeoutMs: HOLD_CALL_MS } : {}),
            ...(title ? { title } : {}),
            ...(hands === undefined ? {} : { hands }),
          })
        } finally {
          off?.()
          await Promise.all(answers) // a question the user is still answering is not cut off by the call ending
        }
      },
      catch: toError,
    })
    if (toHands) titled.add(ctx.sessionID)
    for (const origin of denied) addNote(ctx.sessionID, `Blocked the page from opening ${origin}.`)
    return result
  })

/** The origin of a URL, as the permission and first-use checks key on it. */
export const originOf = (url: string): string => new URL(url).origin

/** Origin of an http or https URL. Anything else fails with a plain message. */
export function webOrigin(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`Not a valid URL: ${url}`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("URL must start with http:// or https://")
  return parsed.origin
}

export type TabInfo = { tabId: number; url: string; title: string; selected: boolean }
/** A tab as the tool saw it: its id and the address tabs.list gave. */
export type Tab = { tabId: number; url: string }

/** The session's selected tab, if it has one. Never opens one. */
export const selectedTab = (ctx: Ctx) =>
  Effect.gen(function* () {
    const { tabs } = yield* run<{ tabs: TabInfo[] }>(ctx, "tabs.list", {})
    const tab = tabs.find((t) => t.selected)
    return tab ? ({ tabId: tab.tabId, url: tab.url } satisfies Tab) : undefined
  })

/** The session's selected tab. Never opens one. */
export const currentTab = (ctx: Ctx) =>
  Effect.gen(function* () {
    const tab = yield* selectedTab(ctx)
    if (!tab) return yield* Effect.fail(new Error("This session has no selected tab. Open one with browser_tabs (action open)."))
    return tab
  })

/** For a non-local address while the selected tab is the test browser's. */
export const navNonLocal = (origin: string) =>
  `The test browser only opens local addresses. To open ${origin} in your own Chrome, use browser_tabs with action open.`

/** For a click, typing or a key whose target, on a test-browser tab, is inside a frame of a site that is not local. */
export const frameNonLocal = (origin: string) =>
  `That element is inside an embedded ${origin} frame. The test browser only acts on local pages.`

/** On a test-browser tab, input lands on local sites only: a target in another site's frame fails. Other tabs pass. */
export const testSiteCheck = (tab: Tab, site: string): Effect.Effect<void, Error> =>
  isTestTab(tab.tabId) && !isLocalOrigin(site) ? Effect.fail(new HandsError("failed", frameNonLocal(site))) : Effect.void

export type Inspect = {
  role: string
  name: string
  origin: string
  field: "password" | "card" | "captcha" | "frame" | null
  submitName?: string
}

const KIND: Record<NonNullable<Inspect["field"]>, string> = {
  password: "a password field",
  card: "a card number field",
  captcha: "a CAPTCHA",
  frame: "an embedded frame Praex cannot check",
}

export const refusal = (field: NonNullable<Inspect["field"]>) =>
  new HandsError("refused_field", `That is ${KIND[field]}. Praex does not act on it. Ask the user to do this step.`)

/** What the extension says about the element an action would hit. A target with no ref or x, y means the focused element. */
export const inspect = (ctx: Ctx, tab: Tab, target: { ref?: string; x?: number; y?: number }) =>
  runOn<Inspect>(ctx, tab, "inspect", defined(target))

/**
 * The site an input's question was about, as the input request names it: `frameOrigin` when that is a frame's own site
 * (the extension then refuses the input if the frame under the point is on another site by then). Nothing when it is the
 * page's own site, which the request already names as `origin`.
 */
export const frameSite = (tab: Tab, site: string): { frameOrigin?: string } => (site === originOf(tab.url) ? {} : { frameOrigin: site })

/** Like `inspect`, but a password, card, CAPTCHA or unchecked frame target fails with `refused_field`. */
export const inspectChecked = (ctx: Ctx, tab: Tab, target: { ref?: string; x?: number; y?: number }) =>
  Effect.flatMap(inspect(ctx, tab, target), (seen) => (seen.field ? Effect.fail(refusal(seen.field)) : Effect.succeed(seen)))

/** The type and text of a JS dialog, when this error is the extension saying one is open. */
export function openDialog(error: unknown): { type: string; message: string } | undefined {
  const match = /^A (\w+) dialog is open: ("(?:[^"\\]|\\.)*")/s.exec(error instanceof Error ? error.message : "")
  if (!match) return undefined
  try {
    return { type: match[1], message: JSON.parse(match[2]) as string }
  } catch {
    return { type: match[1], message: "" }
  }
}

export type Action = { text?: string; next?: number; dialog?: { type: string; message: string } }

export const nextHint = (next: number) =>
  `The page text continues. Call browser_read with from set to ${next} to read more.`

/** One line on what happened, then the dialog notice or the follow-up read the extension attached. */
export function actionOutput(summary: string, result: Action | undefined, snapshot: boolean): string {
  const parts = [summary]
  if (result?.dialog) {
    parts.push(
      `A ${result.dialog.type} dialog opened: ${JSON.stringify(result.dialog.message)}. Answer it with browser_key: Enter accepts, Escape dismisses.`,
    )
  }
  if (snapshot && result?.text) parts.push(result.text)
  if (snapshot && result?.next !== undefined) parts.push(nextHint(result.next))
  return parts.join("\n")
}

export const short = (text: string, max = 80) => (text.length > max ? `${text.slice(0, max)}...` : text)

/** Drops undefined values so optional tool parameters stay out of the request. */
export function defined<T extends Record<string, unknown>>(input: T): Partial<T> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as Partial<T>
}

export const SNAPSHOT = {
  description: "Include the page text after the action. Defaults to true. Set false to skip it.",
}

/** With `snapshot: false` the extension skips the follow-up read instead of reading a page nobody sees. */
export const quiet = (snapshot: boolean | undefined): { snapshot?: false } => (snapshot === false ? { snapshot: false } : {})
