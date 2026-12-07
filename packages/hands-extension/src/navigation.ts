import type { Request } from "../../opencode/src/hands/protocol"
import { sessions, session, type SessionState } from "./state"
import { adopt, fail, onAttach } from "./tabs"

/** How a refused load ends. */
const REFUSED = "Aborted"

/** A held navigation fails after this long without an answer. */
export const HOLD_MS = 120_000
/** A destination the praex side just approved for a history step may load for this long without a second question. */
const PERMIT_MS = 15_000

type Emit = (event: string, params: Record<string, unknown>, session?: string) => void
let emit: Emit = () => {}

export type Verdict = { kind: "pass" } | { kind: "hold"; origin: string }

/** Only top-frame document loads to an http(s) origin outside `approved` are held. Everything else goes through. */
export function verdict(url: string, approved: ReadonlySet<string>): Verdict {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { kind: "pass" }
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { kind: "pass" }
  return approved.has(parsed.origin) ? { kind: "pass" } : { kind: "hold", origin: parsed.origin }
}

export const webOrigin = (url: string): string | undefined => {
  try {
    const u = new URL(url)
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------- what is running

/** Requests in flight per session. A held navigation can ask the user only while one of them runs. */
const inflight = new Map<string, number>()
const UNTRACKED = new Set(["hello", "origins.allow", "navigation.decide", "session.release", "state"])

export function callStarted(req: Request) {
  if (UNTRACKED.has(req.method)) return
  inflight.set(req.session, (inflight.get(req.session) ?? 0) + 1)
}

export function callEnded(req: Request) {
  if (UNTRACKED.has(req.method)) return
  const n = (inflight.get(req.session) ?? 0) - 1
  if (n > 0) inflight.set(req.session, n)
  else inflight.delete(req.session)
}

/** No call of the session runs, so nobody can be asked about a navigation. */
const idle = (sid: string) => (inflight.get(sid) ?? 0) === 0

/** Navigations being decided per tab, so an action does not call the page quiet while one waits for an answer. */
const deciding = new Map<number, number>()
const begin = (tabId: number) => void deciding.set(tabId, (deciding.get(tabId) ?? 0) + 1)
const end = (tabId: number) => {
  const n = (deciding.get(tabId) ?? 0) - 1
  if (n > 0) deciding.set(tabId, n)
  else deciding.delete(tabId)
}
export const holding = (tabId: number) => deciding.has(tabId)

// ---------------------------------------------------------------- the hold

type Held = { tabId: number; session: string; release: (allow: boolean) => Promise<void> }
const held = new Map<string, Held>()
const permits = new Map<string, number>()
let steps = 0

const permitKey = (tabId: number, origin: string) => `${tabId}|${origin}`
const approved = (s: SessionState, tabId: number): ReadonlySet<string> => {
  const now = Date.now()
  const set = new Set(s.origins)
  for (const [key, until] of permits) if (until > now && key.startsWith(`${tabId}|`)) set.add(key.slice(`${tabId}|`.length))
  return set
}

/** True when `origin` may load in the tab with no question: a site the session approved, or a history step's own destination. */
export const approvedFor = (s: SessionState, tabId: number, origin: string) => approved(s, tabId).has(origin)

function owner(tabId: number): { id: string; s: SessionState } | undefined {
  for (const [id, s] of sessions) if (s.tabs.has(tabId)) return { id, s }
}

/**
 * Asks the praex side whether `origin` may open. With no request of that session running nobody can answer, so it is
 * refused at once and reported as blocked. `apply` runs when the answer arrives, before the answering request returns.
 */
async function gate(
  sid: string,
  tabId: number,
  url: string,
  origin: string,
  key: string,
  apply?: (allow: boolean) => Promise<void>,
): Promise<boolean> {
  if (idle(sid)) {
    emit("navigation.blocked", { url, origin }, sid)
    return false
  }
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => void release(false), HOLD_MS)
    const release = async (allow: boolean) => {
      if (!held.delete(key)) return
      clearTimeout(timer)
      try {
        await apply?.(allow)
      } catch {} // the tab went away meanwhile
      resolve(allow)
    }
    held.set(key, { tabId, session: sid, release })
    emit("navigation.paused", { requestId: key, tabId, url, origin }, sid)
  })
}

export const decide = async (req: Request) => {
  const entry = held.get(String(req.params.requestId))
  if (entry && entry.session === req.session) await entry.release(req.params.allow === true)
  return {}
}

export const allowOrigin = async (req: Request) => {
  const origin = webOrigin(String(req.params.origin))
  if (!origin) throw fail("failed", "Give a full http or https origin.")
  session(req.session).origins.add(origin)
  return {}
}

/** A history step is over: its approved destination stops being a free pass. */
export function endStep(tabId: number) {
  for (const key of [...permits.keys()]) if (key.startsWith(`${tabId}|`)) permits.delete(key)
}

/** A tab or session went away: its questions are answered with no. */
export function dropTab(tabId: number) {
  for (const entry of [...held.values()]) if (entry.tabId === tabId) void entry.release(false)
  for (const key of [...permits.keys()]) if (key.startsWith(`${tabId}|`)) permits.delete(key)
  mainFrames.delete(tabId)
  childFrames.delete(tabId)
  refusals.delete(tabId)
  committed.delete(tabId) // learned again from the frame tree when the debugger attaches
  land(tabId)
}

// ---------------------------------------------------------------- the site a page request names

/**
 * Per tab: the address of the document the main frame shows, from the page events. Those arrive before the tabs API
 * reports the new address (measured: about 1 ms before chrome.tabs.onUpdated), so they are the first word on a commit.
 */
const committed = new Map<number, string>()
const shownUrl = (frame: { url?: string; unreachableUrl?: string }) => String(frame.unreachableUrl || frame.url || "")

/** The origin of the page the tab shows now, by the page events. Undefined when it is not an http or https page. */
export const shownOrigin = (tabId: number) => webOrigin(committed.get(tabId) ?? "")

/** Per tab: a top-level navigation the extension let through that has neither committed nor failed yet. */
type Flight = { origin?: string; networkId?: string }
const flights = new Map<number, Flight>()
const landings = new Map<number, Set<() => void>>()

/** A page request waits at most this long for a navigation that is on its way to another site. */
export const FLIGHT_WAIT_MS = 5_000

/** The tab's navigation committed or failed (only the one with this network id, when given). Waiting requests go on. */
function land(tabId: number, networkId?: string) {
  const flight = flights.get(tabId)
  if (!flight || (networkId !== undefined && flight.networkId !== networkId)) return
  flights.delete(tabId)
  for (const wake of [...(landings.get(tabId) ?? [])]) wake()
}

/**
 * Waits while a navigation the extension let through is on its way to a site other than `origin`, at most
 * FLIGHT_WAIT_MS. False when it is still on its way then. One to the same site cannot take the tab elsewhere: a
 * redirect from it to another site is paused again, and while a request runs that pause is held and asked.
 */
export async function settled(tabId: number, origin: string): Promise<boolean> {
  const end = Date.now() + FLIGHT_WAIT_MS
  while (true) {
    const flight = flights.get(tabId)
    if (!flight || flight.origin === origin) return true
    const left = end - Date.now()
    if (left <= 0) {
      // Some navigations end without a page of their own (a download, an empty answer). Then nothing is pending in the tab.
      const tab = await chrome.tabs.get(tabId).catch(() => undefined)
      if (tab && !tab.pendingUrl && flights.get(tabId) === flight) {
        flights.delete(tabId)
        return true
      }
      return false
    }
    await new Promise<void>((resolve) => {
      const set = landings.get(tabId) ?? new Set<() => void>()
      landings.set(tabId, set)
      const wake = () => {
        clearTimeout(timer)
        set.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, left)
      set.add(wake)
    })
  }
}

/** True when, right now, the tab shows `origin` and no navigation to another site is on its way. */
export function stillOn(tabId: number, origin: string): boolean {
  const flight = flights.get(tabId)
  return shownOrigin(tabId) === origin && (!flight || flight.origin === origin)
}

export function dropSession(sid: string) {
  for (const entry of [...held.values()]) if (entry.session === sid) void entry.release(false)
  inflight.delete(sid)
}

// ---------------------------------------------------------------- document requests

const mainFrames = new Map<number, string>()
const childFrames = new Map<number, Set<string>>()

/** Loads a top frame refused during one call, so the call can say so (a new tab is closed on it). */
const refusals = new Map<number, string>()
export const takeRefusal = (tabId: number): string | undefined => {
  const origin = refusals.get(tabId)
  refusals.delete(tabId)
  return origin
}

/**
 * True when `frameId` is the tab's top frame. Known frames are answered from what the page events told us; an unknown
 * one asks the browser directly. This never attaches: a request that arrives after a detach must not re-attach the tab.
 */
async function isTop(tabId: number, frameId: string | undefined): Promise<boolean> {
  if (frameId === undefined) return true
  if (frameId === mainFrames.get(tabId)) return true
  if (childFrames.get(tabId)?.has(frameId)) return false
  const tree = (await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree")) as { frameTree: { frame: { id: string } } }
  mainFrames.set(tabId, tree.frameTree.frame.id)
  return frameId === tree.frameTree.frame.id
}

/** Run on each new attachment: pause document requests, and learn the tab's main frame id. */
async function enable(tabId: number) {
  // A site's service worker can answer a navigation from its cache without a network request, which Fetch never sees.
  // The bypass only holds while the Network domain is on (measured: with the domain off the worker answered again), so
  // the domain stays on for as long as the tab is attached.
  await chrome.debugger.sendCommand({ tabId }, "Network.enable")
  await chrome.debugger.sendCommand({ tabId }, "Network.setBypassServiceWorker", { bypass: true })
  await chrome.debugger.sendCommand({ tabId }, "Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Request" }] })
  const tree = (await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree")) as {
    frameTree: { frame: { id: string; url?: string; unreachableUrl?: string } }
  }
  mainFrames.set(tabId, tree.frameTree.frame.id)
  childFrames.delete(tabId)
  committed.set(tabId, shownUrl(tree.frameTree.frame))
  // A navigation that started before the debugger came is on its way with nobody having seen it: the next request waits for it.
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (tab?.pendingUrl) flights.set(tabId, { origin: webOrigin(tab.pendingUrl) })
}

export function install(sendEvent: Emit) {
  emit = sendEvent
  onAttach.push(enable)
  chrome.webNavigation.onCreatedNavigationTarget.addListener(onNavigationTarget)
  trackFocus()
}

/**
 * While no call of the session runs, nobody can be asked. A navigation in a tab the user handed over then belongs to the
 * user (they are driving it) and loads. Praex's own first-use question still runs before the agent's next call on a new
 * site. In a tab Praex opened, every navigation to a new site is refused while idle: a paused request does not show
 * whether the page or the user started it (it carries no Sec-Fetch headers yet), so a typed address is refused too.
 */
function usersOwn(sid: string, s: SessionState, tabId: number): boolean {
  return idle(sid) && s.shared.has(tabId)
}

async function onRequestPaused(tabId: number, p: Record<string, any>) {
  const requestId = String(p.requestId)
  const send = (method: string, extra: object = {}) =>
    chrome.debugger.sendCommand({ tabId }, method, { requestId, ...extra }).catch(() => {}) // the request or tab is gone
  const networkId = typeof p.networkId === "string" ? p.networkId : undefined
  // A refused redirect hop also ends the navigation it belongs to.
  const refuse = () => {
    if (networkId) land(tabId, networkId)
    return send("Fetch.failRequest", { errorReason: REFUSED })
  }
  begin(tabId)
  try {
    const own = owner(tabId)
    if (!own) return void (await send("Fetch.continueRequest")) // not (or no longer) a tab of a session: nothing to judge, no frame lookup
    // Frames load third-party pages by the dozen. Acting inside one asks with that frame's own site, so only the top frame is held.
    if (!(await isTop(tabId, p.frameId))) return void (await send("Fetch.continueRequest"))
    const url = String(p.request?.url ?? "")
    // Set in the same step as the decision to let it go, so a request that starts after it sees the tab is moving.
    const go = () => {
      flights.set(tabId, { origin: webOrigin(url), networkId })
      return send("Fetch.continueRequest")
    }
    const v = verdict(url, approved(own.s, tabId))
    if (v.kind === "pass" || usersOwn(own.id, own.s, tabId)) return void (await go())
    const allow = await gate(own.id, tabId, url, v.origin, `${tabId}/${requestId}`)
    if (allow) return void (await go())
    refusals.set(tabId, v.origin)
    await refuse()
  } catch {
    await refuse() // a failure to decide is a no
  } finally {
    end(tabId)
  }
}

export function onEvent(tabId: number, method: string, params: Record<string, any>) {
  if (method === "Fetch.requestPaused") void onRequestPaused(tabId, params)
  else if (method === "Page.windowOpen") onWindowOpen(tabId, params)
  else if (method === "Page.frameNavigated" && !params.frame?.parentId) {
    mainFrames.set(tabId, String(params.frame.id))
    committed.set(tabId, shownUrl(params.frame))
    land(tabId)
  } else if (method === "Network.loadingFailed") land(tabId, String(params.requestId))
  else if (method === "Page.frameAttached") {
    const set = childFrames.get(tabId) ?? new Set<string>()
    set.add(String(params.frameId))
    childFrames.set(tabId, set)
  } else if (method === "Page.frameDetached") childFrames.get(tabId)?.delete(String(params.frameId))
}

// ---------------------------------------------------------------- history steps

/**
 * Back and forward can restore a page from the back-forward cache, which makes no document request. So the extension
 * reads where the step goes and asks the same question before taking it.
 */
export async function checkStep(req: Request, tabId: number, url: string) {
  const own = sessions.get(req.session)
  if (!own) return
  const v = verdict(url, approved(own, tabId))
  if (v.kind === "pass") return
  begin(tabId)
  try {
    const allow = await gate(req.session, tabId, url, v.origin, `${tabId}/step-${++steps}`)
    if (!allow) throw fail("failed", `Blocked the page from opening ${v.origin}.`)
    permits.set(permitKey(tabId, v.origin), Date.now() + PERMIT_MS)
  } finally {
    end(tabId)
  }
}

// ---------------------------------------------------------------- popups

/**
 * A window a page opens is announced three times: `Page.windowOpen` on the page that opened it (with the address),
 * `tabs.onCreated` for the new tab, and `webNavigation.onCreatedNavigationTarget`, which names the tab whose page opened
 * it. Chrome's `openerTabId` names the active tab instead (measured: a background session tab's window.open gets the
 * user's tab), so it cannot carry that link. The page's announcement carries the question, the tab's carries the action:
 * a new tab that a session tab opened, at the address that tab announced, joins the session when the answer is yes and is
 * closed when it is no. Any other new tab (one the user opened, even at the same address) is left alone.
 */
type Opened = { opener: number; session: string; url: string; at: number; taken: boolean; decision: Promise<boolean>; finish: () => void }
const opened: Opened[] = []
const OPENED_FOR_MS = 5_000
const URL_WAIT_MS = 3_000
let creating = 0

/** Wraps the extension's own `chrome.tabs.create`: a blank tab it makes is never matched to a window a page opened. */
export async function creatingOwnTab<T>(work: () => Promise<T>): Promise<T> {
  creating++
  try {
    return await work()
  } finally {
    creating--
  }
}

const same = (a: string, b: string) => {
  const blank = (u: string) => u === "" || u === "about:blank"
  if (blank(a) || blank(b)) return blank(a) && blank(b)
  try {
    return new URL(a).href === new URL(b).href
  } catch {
    return a === b
  }
}

/** New tab id to the tab whose page opened it, for a few seconds after it opened. */
const sources = new Map<number, number>()
function onNavigationTarget(details: { tabId: number; sourceTabId: number }) {
  sources.set(details.tabId, details.sourceTabId)
  setTimeout(() => sources.delete(details.tabId), OPENED_FOR_MS)
}

function onWindowOpen(tabId: number, params: Record<string, any>) {
  const own = owner(tabId)
  if (!own) return
  // A window a handed-over tab opens while no call runs is the user's: it stays theirs, outside the session.
  if (idle(own.id) && own.s.shared.has(tabId)) return
  const url = String(params.url ?? "")
  const v = verdict(url, approved(own.s, tabId))
  begin(tabId) // an action on the opener must not call the page quiet while this window waits for its answer
  let over = false
  const finish = () => {
    if (over) return
    over = true
    end(tabId)
    const at = opened.indexOf(rec)
    if (at >= 0) opened.splice(at, 1)
  }
  const rec: Opened = {
    opener: tabId,
    session: own.id,
    url,
    at: Date.now(),
    taken: false,
    decision: v.kind === "pass" ? Promise.resolve(true) : gate(own.id, tabId, url, v.origin, `${tabId}/window-${++steps}`),
    finish,
  }
  opened.push(rec)
  setTimeout(() => rec.taken || finish(), OPENED_FOR_MS) // no tab came: the browser blocked the window
}

/** The address a new tab shows first: Chrome reports it empty at creation, so wait for the first one (or for blank). */
function firstUrl(tab: chrome.tabs.Tab): Promise<string> {
  const known = tab.pendingUrl || tab.url
  if (known) return Promise.resolve(known)
  return new Promise((resolve) => {
    const finish = (url: string) => {
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(listener)
      resolve(url)
    }
    const listener = (id: number, info: chrome.tabs.OnUpdatedInfo, now: chrome.tabs.Tab) => {
      const url = info.url ?? now.pendingUrl
      if (id === tab.id && url) finish(url)
    }
    const timer = setTimeout(() => finish(""), URL_WAIT_MS)
    chrome.tabs.onUpdated.addListener(listener)
  })
}

/**
 * The new tab of a window a session tab opened: it joins the session once approved, and is closed if refused. Either way
 * it does not keep the focus: the user's tab and window get it back at once. When the opener is no longer a tab of the
 * session by the time of the answer (the user took it back), the new tab is the user's too: neither adopted nor closed.
 */
export async function onTabCreated(tab: chrome.tabs.Tab) {
  const tabId = tab.id
  if (tabId === undefined) return
  const url = await firstUrl(tab)
  const blank = url === "" || url === "about:blank"
  if (blank && creating > 0) return // the extension's own blank tab
  // The page's announcement and the link to its tab may land a moment after the tab itself: give them a short while.
  let rec: Opened | undefined
  for (const stop = Date.now() + 300; ; await new Promise((r) => setTimeout(r, 25))) {
    const source = sources.get(tabId)
    // newest: an older one is a window that never came
    rec = source === undefined ? undefined : opened.findLast((o) => !o.taken && Date.now() - o.at < OPENED_FOR_MS && o.opener === source && same(o.url, url))
    if (rec || Date.now() > stop) break
  }
  if (!rec) return // not opened by a session tab's page: a tab the user opened or restored
  rec.taken = true
  const before = await focusBefore(tab)
  try {
    await giveBack(tabId, before)
    const allow = await rec.decision
    const own = sessions.get(rec.session)
    if (!own || !own.tabs.has(rec.opener)) return
    if (allow) await adopt(own, tabId).catch(() => {})
    else await chrome.tabs.remove(tabId).catch(() => {})
    await giveBack(tabId, before)
  } finally {
    rec.finish()
  }
}

// ---------------------------------------------------------------- focus

/** Per window, the tabs that were active in it, and the windows that had focus: latest first. */
const activeTabs = new Map<number, number[]>()
const focusedWindows: number[] = []
const toFront = (list: number[], id: number) => {
  const at = list.indexOf(id)
  if (at >= 0) list.splice(at, 1)
  list.unshift(id)
  list.length = Math.min(list.length, 8)
}

function trackFocus() {
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    const list = activeTabs.get(windowId) ?? []
    toFront(list, tabId)
    activeTabs.set(windowId, list)
  })
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId !== chrome.windows.WINDOW_ID_NONE) toFront(focusedWindows, windowId)
  })
  chrome.windows.onRemoved.addListener((windowId) => {
    activeTabs.delete(windowId)
    const at = focusedWindows.indexOf(windowId)
    if (at >= 0) focusedWindows.splice(at, 1)
  })
  // A restarted worker starts from what is active and focused now.
  void chrome.tabs.query({ active: true }).then((tabs) => {
    for (const t of tabs) if (t.id !== undefined && !activeTabs.has(t.windowId)) activeTabs.set(t.windowId, [t.id])
  })
  void chrome.windows.getLastFocused().then(
    (w) => void (w.id !== undefined && !focusedWindows.length && focusedWindows.push(w.id)),
    () => {},
  )
}

/** What had the focus before a page's new tab came. A window made just for it means the user's window lost the focus. */
type Focus = { windowId: number; ownWindow: boolean; tabs: number[]; windows: number[] }
async function focusBefore(tab: chrome.tabs.Tab): Promise<Focus> {
  const window = await chrome.windows.get(tab.windowId, { populate: true }).catch(() => undefined)
  return {
    windowId: tab.windowId,
    ownWindow: (window?.tabs?.length ?? 0) <= 1,
    tabs: (activeTabs.get(tab.windowId) ?? []).filter((id) => id !== tab.id),
    windows: focusedWindows.filter((id) => id !== tab.windowId),
  }
}

/** Makes the user's tab active again in the new tab's window, or gives the focus back to the user's window. */
async function giveBack(tabId: number, before: Focus) {
  if (before.ownWindow) {
    const focused = await chrome.windows.getLastFocused().catch(() => undefined)
    if (focused?.id !== before.windowId) return
    for (const id of before.windows) if (await chrome.windows.update(id, { focused: true }).then(() => true, () => false)) return
    return
  }
  // Only while the active tab is the new one, or another Praex tab (Chrome activates the opener when a refused tab closes).
  const [active] = await chrome.tabs.query({ active: true, windowId: before.windowId }).catch(() => [] as chrome.tabs.Tab[])
  if (active?.id === undefined || (active.id !== tabId && !owner(active.id))) return
  for (const id of before.tabs) {
    if (id === active.id) return
    if (await chrome.tabs.update(id, { active: true }).then(() => true, () => false)) return
  }
}
