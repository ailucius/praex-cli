import type { HandsClient } from "../client"
import { HandsError } from "../errors"
import type { Event, Method } from "../protocol"
import { isFileUrl, isLocalOrigin, isLocalUrl } from "./address"
import { FILE_URL, type TestBrowser } from "./backend"
import { TEST_TAB_BASE } from "./chrome"
import { mode } from "./mode"

/** What the browser tools call: the Hands client, or the router in front of it and the test browser. */
export type Caller = Pick<HandsClient, "call"> & Partial<Pick<HandsClient, "on">>

type CallOptions = NonNullable<Parameters<HandsClient["call"]>[3]>
/**
 * `hands: false` keeps Hands out of the call: a list of both sides leaves it out, a call only Hands answers fails.
 * `side` (origins.allow only) names the browser an approval was given for: "test" for a quiet check on the test
 * browser, which never reaches Hands; "hands" for one the user answered, which goes to Hands whatever the site.
 */
export type RouterCallOptions = CallOptions & { hands?: boolean; side?: "test" | "hands" }

/** Where a call goes. `both` lists or releases on each side. */
export type Side = "test" | "hands" | "both"

export type Router = Caller & {
  call<T = unknown>(session: string, method: Method, params: Record<string, unknown>, opts?: RouterCallOptions): Promise<T>
  on(event: Event["event"], fn: (e: Event) => void): () => void
  side(method: Method, params: Record<string, unknown>): Side
  isTestTab(id: number): boolean
  /** Stops forwarding the backends' events (the router is being replaced). */
  dispose(): void
}

/** The test browser's first tab id (2^31, defined beside its counter). Its ids only go up; Chrome's stay below it. */
export { TEST_TAB_BASE }

/** A range rule: a tab of a test browser that has since stopped still belongs to it, which then says why it is gone. */
export const isTestTab = (id: number): boolean => id >= TEST_TAB_BASE

export const HANDS_OFF = "Only local addresses open here (the test browser). Your own Chrome needs Hands: run praex hands install."

/** For a navigation the test browser held and refused because its site is not local. */
export const heldNonLocal = (origin: string, handsOn: boolean): string =>
  `The test browser only opens local addresses. It stopped the page from opening ${origin}.` +
  (handsOn ? " Open it in your own Chrome with browser_tabs." : "")

type Backend = "test" | "hands"
type Listener = (e: Event) => void
type ListedTab = { tabId: number; url: string; title: string; selected: boolean }

/** A held navigation is let go by its browser within two minutes; who held it is kept a little longer. */
const PAUSED_MS = 300_000

const tabsOf = (result: { tabs?: ListedTab[] } | null | undefined): ListedTab[] => result?.tabs ?? []

/** The options as the test backend takes them: no title (that is for the Hands popup) and no `hands`. */
function testOptions(opts: RouterCallOptions | undefined): { signal?: AbortSignal; timeoutMs?: number } {
  return {
    ...(opts?.signal ? { signal: opts.signal } : {}),
    ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  }
}

/** The options as Hands takes them: the caller's own object, unless it carries the router's `hands` or `side`. */
function handsOptions(opts: RouterCallOptions | undefined): CallOptions | undefined {
  if (!opts || (!Object.hasOwn(opts, "hands") && !Object.hasOwn(opts, "side"))) return opts
  const { hands: _, side: __, ...rest } = opts
  return rest
}

/**
 * Sends each browser call to Hands (the user's own Chrome, through the extension) or to the test browser (a headless
 * browser Praex starts itself), by the address it opens or the tab it names. With the test browser off, every call goes
 * to Hands as it is.
 */
export function createRouter(deps: { hands: () => Promise<Caller>; test: () => TestBrowser }): Router {
  const listeners = new Map<Event["event"], Set<Listener>>()
  /** Per backend object, the events already forwarded from it. */
  let heard = new WeakMap<object, Set<string>>()
  const offs: (() => void)[] = []
  /** The Hands connection of the last call, so a listener added later hears it too. */
  let handsClient: Caller | undefined
  /** The side each session used last: its selected tab is the session's selected tab. */
  const lastSide = new Map<string, Backend>()
  /** Which backend held each navigation, so the answer goes back to it. */
  const paused = new Map<string, Backend>()

  const dispatch = (name: Event["event"], e: Event) => {
    for (const fn of [...(listeners.get(name) ?? [])]) {
      try {
        fn(e)
      } catch {} // one listener's failure is not the others'
    }
  }

  function remember(requestId: string, from: Backend) {
    paused.set(requestId, from)
    setTimeout(() => paused.get(requestId) === from && paused.delete(requestId), PAUSED_MS).unref?.()
  }

  /** Hands' own event, with any `backend` it carries dropped: only the router says an event is the test browser's. */
  function untagged(e: Event): Event {
    if (!e.params || !Object.hasOwn(e.params, "backend")) return e
    const { backend: _, ...params } = e.params
    return { ...e, params }
  }

  /** Forwards one event of one backend to the router's listeners. The test backend's carry `backend: "test"`. */
  function hear(source: { on?: Caller["on"] }, name: Event["event"], from: Backend) {
    if (!source.on) return
    let names = heard.get(source)
    if (!names) heard.set(source, (names = new Set()))
    if (names.has(name)) return
    names.add(name)
    offs.push(
      source.on(name, (e) => {
        if (e.event === "navigation.paused" && e.params?.requestId !== undefined) remember(String(e.params.requestId), from)
        dispatch(name, from === "test" ? { ...e, params: { ...e.params, backend: "test" } } : untagged(e))
      }),
    )
  }

  async function hands(): Promise<Caller> {
    const client = await deps.hands()
    handsClient = client
    for (const name of listeners.keys()) hear(client, name, "hands")
    return client
  }

  function test(): TestBrowser {
    const browser = deps.test()
    for (const name of listeners.keys()) hear(browser, name, "test")
    return browser
  }

  function decider(requestId: string): Backend {
    const known = paused.get(requestId)
    if (known) return known
    // The browsers' request ids start with the tab id.
    const tab = Number(requestId.split("/")[0])
    return Number.isInteger(tab) && isTestTab(tab) ? "test" : "hands"
  }

  /** The backend a one-side call belongs to. */
  function owner(method: Method, params: Record<string, unknown>): Backend {
    if (method === "tabs.open") return isFileUrl(params.url) || (typeof params.url === "string" && isLocalUrl(params.url)) ? "test" : "hands"
    if (method === "origins.allow") return typeof params.origin === "string" && isLocalOrigin(params.origin) ? "test" : "hands"
    if (method === "navigation.decide") return decider(String(params.requestId))
    if (typeof params.tabId === "number") return isTestTab(params.tabId) ? "test" : "hands"
    return "hands" // hello, state
  }

  const used = (session: string, method: Method, params: Record<string, unknown>, side: Backend) => {
    if (method === "tabs.open" || method === "tabs.select" || typeof params.tabId === "number") lastSide.set(session, side)
  }

  async function list(session: string, opts: RouterCallOptions | undefined, handsOn: boolean) {
    const browser = test()
    const [fromTest, fromHands] = await Promise.allSettled([
      browser.started() ? browser.call<{ tabs?: ListedTab[] }>(session, "tabs.list", {}, testOptions(opts)).then(tabsOf) : [],
      handsOn ? hands().then((c) => c.call<{ tabs?: ListedTab[] }>(session, "tabs.list", {}, handsOptions(opts))).then(tabsOf) : [],
    ])
    // A side that fails is left out while the other has tabs to show; with nothing to show, its error is the answer.
    const none = (r: PromiseSettledResult<ListedTab[]>) => r.status === "rejected" || r.value.length === 0
    if (fromHands.status === "rejected" && none(fromTest)) throw fromHands.reason
    if (fromTest.status === "rejected" && none(fromHands)) throw fromTest.reason
    const own = fromHands.status === "fulfilled" ? fromHands.value : []
    const local = fromTest.status === "fulfilled" ? fromTest.value : []
    // At most one selected tab, on the side the session used last. Never the other side's: that would move the session
    // to the other browser without anyone choosing it. A session that used no side yet takes Hands', else the test one.
    const has = (tabs: ListedTab[]) => tabs.some((t) => t.selected)
    const keep: Backend | undefined = lastSide.get(session) ?? (has(own) ? "hands" : has(local) ? "test" : undefined)
    return {
      tabs: [
        ...own.map((t) => ({ ...t, selected: t.selected && keep === "hands" })),
        ...local.map((t) => ({ ...t, selected: t.selected && keep === "test" })),
      ],
    }
  }

  async function release(session: string, opts: RouterCallOptions | undefined, handsOn: boolean) {
    lastSide.delete(session)
    const browser = test()
    const results = await Promise.allSettled([
      ...(browser.started() ? [browser.call(session, "session.release", {}, testOptions(opts))] : []),
      ...(handsOn ? [hands().then((c) => c.call(session, "session.release", {}, handsOptions(opts)))] : []),
    ])
    const failed = results.find((r) => r.status === "rejected")
    if (failed && !results.some((r) => r.status === "fulfilled")) throw failed.reason
    return {}
  }

  /**
   * A quiet approval of the test browser. Hands never hears it, whatever the site; the test browser records it only
   * for a local site (a recorded site loads there with no hold), and the call does not start the browser.
   */
  async function allowTest(session: string, params: Record<string, unknown>, opts: RouterCallOptions): Promise<unknown> {
    if (!mode().test || typeof params.origin !== "string" || !isLocalOrigin(params.origin)) return {}
    return test().call(session, "origins.allow", params, testOptions(opts))
  }

  return {
    async call<T = unknown>(session: string, method: Method, params: Record<string, unknown>, opts?: RouterCallOptions): Promise<T> {
      if (method === "origins.allow" && opts?.side === "test") return (await allowTest(session, params, opts)) as T
      if (!mode().test) return (await hands()).call<T>(session, method, params, handsOptions(opts))
      const handsOn = mode().hands && opts?.hands !== false
      // An approval the user answered is for their own Chrome, local sites included: Hands then stops holding them.
      if (method === "origins.allow" && opts?.side === "hands")
        return (handsOn ? await (await hands()).call<T>(session, method, params, handsOptions(opts)) : {}) as T
      if (method === "tabs.list") return (await list(session, opts, handsOn)) as T
      if (method === "session.release") return (await release(session, opts, handsOn)) as T
      if (method === "tabs.open" && isFileUrl(params.url)) throw new HandsError("failed", FILE_URL)
      const to = owner(method, params)
      if (to === "test") {
        used(session, method, params, "test")
        if (method === "navigation.decide") paused.delete(String(params.requestId))
        return test().call<T>(session, method, params, testOptions(opts))
      }
      if (!handsOn) {
        if (method === "origins.allow") return {} as T // nothing to tell a browser this session does not use
        if (!mode().hands) throw new HandsError("failed", HANDS_OFF)
        throw new HandsError("not_interactive") // only a session that may not use Hands is kept from it
      }
      used(session, method, params, "hands")
      if (method === "navigation.decide") paused.delete(String(params.requestId))
      return (await hands()).call<T>(session, method, params, handsOptions(opts))
    },

    on(event: Event["event"], fn: Listener) {
      let set = listeners.get(event)
      if (!set) listeners.set(event, (set = new Set()))
      set.add(fn)
      // The test backend takes listeners before it starts, so they hear it once it runs.
      hear(deps.test(), event, "test")
      if (handsClient) hear(handsClient, event, "hands")
      return () => void set.delete(fn)
    },

    side(method: Method, params: Record<string, unknown>): Side {
      if (!mode().test) return "hands"
      if (method === "tabs.list" || method === "session.release") return "both"
      // A call the router refuses or skips itself (a file: page, or Hands off) touches nothing outside Praex.
      return owner(method, params) === "test" || !mode().hands ? "test" : "hands"
    },

    isTestTab,

    dispose() {
      for (const off of offs.splice(0)) off()
      heard = new WeakMap()
      listeners.clear()
    },
  }
}
