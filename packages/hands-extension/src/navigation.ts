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
  if ((inflight.get(sid) ?? 0) === 0) {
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
  const tree = (await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree")) as { frameTree: { frame: { id: string } } }
  mainFrames.set(tabId, tree.frameTree.frame.id)
  childFrames.delete(tabId)
}

export function install(sendEvent: Emit) {
  emit = sendEvent
  onAttach.push(enable)
}

async function onRequestPaused(tabId: number, p: Record<string, any>) {
  const requestId = String(p.requestId)
  const send = (method: string, extra: object = {}) =>
    chrome.debugger.sendCommand({ tabId }, method, { requestId, ...extra }).catch(() => {}) // the request or tab is gone
  begin(tabId)
  try {
    const own = owner(tabId)
    if (!own) return void (await send("Fetch.continueRequest")) // not (or no longer) a tab of a session: nothing to judge, no frame lookup
    // Frames load third-party pages by the dozen. Acting inside one asks with that frame's own site, so only the top frame is held.
    if (!(await isTop(tabId, p.frameId))) return void (await send("Fetch.continueRequest"))
    const url = String(p.request?.url ?? "")
    const v = verdict(url, approved(own.s, tabId))
    if (v.kind === "pass") return void (await send("Fetch.continueRequest"))
    const allow = await gate(own.id, tabId, url, v.origin, `${tabId}/${requestId}`)
    if (!allow) refusals.set(tabId, v.origin)
    await send(allow ? "Fetch.continueRequest" : "Fetch.failRequest", allow ? {} : { errorReason: REFUSED })
  } catch {
    await send("Fetch.failRequest", { errorReason: REFUSED }) // a failure to decide is a no
  } finally {
    end(tabId)
  }
}

export function onEvent(tabId: number, method: string, params: Record<string, any>) {
  if (method === "Fetch.requestPaused") void onRequestPaused(tabId, params)
  else if (method === "Page.windowOpen") onWindowOpen(tabId, params)
  else if (method === "Page.frameNavigated" && !params.frame?.parentId) mainFrames.set(tabId, String(params.frame.id))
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
 * A window a page opens is announced twice: `Page.windowOpen` on the page that opened it (with the address and a
 * known opener), and `tabs.onCreated` for the new tab. Chrome's `openerTabId` is the active tab, not the page that
 * opened it, so it is no use for background tabs. The page's announcement carries the question, the tab's carries the
 * action: a new tab whose address is the one the page announced joins the session when the answer is yes and is closed
 * when it is no. Any other new tab (one the user opened) is left alone.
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

function onWindowOpen(tabId: number, params: Record<string, any>) {
  const own = owner(tabId)
  if (!own) return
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

/** The new tab of a window a session tab opened: it joins the session once approved, and is closed if refused. */
export async function onTabCreated(tab: chrome.tabs.Tab) {
  const tabId = tab.id
  if (tabId === undefined) return
  const url = await firstUrl(tab)
  const blank = url === "" || url === "about:blank"
  if (blank && creating > 0) return // the extension's own blank tab
  // The page's announcement may land a moment after the tab's: give it a short while.
  let rec: Opened | undefined
  for (const stop = Date.now() + 300; ; await new Promise((r) => setTimeout(r, 25))) {
    rec = opened.findLast((o) => !o.taken && Date.now() - o.at < OPENED_FOR_MS && same(o.url, url)) // newest: an older one is a window that never came
    if (rec || Date.now() > stop) break
  }
  if (!rec) return // not the window a page opened: a tab the user opened or restored
  rec.taken = true
  try {
    const own = sessions.get(rec.session)
    if (!own) return void (await chrome.tabs.remove(tabId).catch(() => {}))
    if (await rec.decision) await adopt(own, tabId).catch(() => {})
    else await chrome.tabs.remove(tabId).catch(() => {})
  } finally {
    rec.finish()
  }
}
