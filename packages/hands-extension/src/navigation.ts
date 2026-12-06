import type { Request } from "../../opencode/src/hands/protocol"
import { sessions, session, type SessionState } from "./state"
import { adopt, cdp, fail, onAttach } from "./tabs"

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
const permitted = (tabId: number, origin: string) => (permits.get(permitKey(tabId, origin)) ?? 0) > Date.now()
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
}

export function dropSession(sid: string) {
  for (const entry of [...held.values()]) if (entry.session === sid) void entry.release(false)
  inflight.delete(sid)
}

// ---------------------------------------------------------------- document requests

const mainFrames = new Map<number, string>()

async function mainFrame(tabId: number, refresh = false): Promise<string | undefined> {
  if (!refresh && mainFrames.has(tabId)) return mainFrames.get(tabId)
  const tree = await cdp<{ frameTree: { frame: { id: string } } }>(tabId, "Page.getFrameTree")
  mainFrames.set(tabId, tree.frameTree.frame.id)
  return tree.frameTree.frame.id
}

/** Run on each new attachment: pause document requests, and learn the tab's main frame id. */
async function enable(tabId: number) {
  await chrome.debugger.sendCommand({ tabId }, "Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Request" }] })
  const tree = (await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree")) as { frameTree: { frame: { id: string } } }
  mainFrames.set(tabId, tree.frameTree.frame.id)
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
    const top = p.frameId === undefined ? true : p.frameId === (await mainFrame(tabId)) || p.frameId === (await mainFrame(tabId, true))
    // Frames load third-party pages by the dozen. Acting inside one asks with that frame's own site, so only the top frame is held.
    if (!own || !top) return void (await send("Fetch.continueRequest"))
    const url = String(p.request?.url ?? "")
    const v = verdict(url, approved(own.s, tabId))
    if (v.kind === "pass") return void (await send("Fetch.continueRequest"))
    const allow = await gate(own.id, tabId, url, v.origin, `${tabId}/${requestId}`)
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

/** Lets an address the agent asked for load: the tool asked before the call, so this is not asked twice. */
export const implicitAllow = (s: SessionState, url: string) => {
  const origin = webOrigin(url)
  if (origin) s.origins.add(origin)
}

// ---------------------------------------------------------------- popups

/**
 * A window a page opens is announced twice: `Page.windowOpen` on the page that opened it (with the address and a
 * known opener), and `tabs.onCreated` for the new tab. Chrome's `openerTabId` is the active tab, not the page that
 * opened it, so it is no use for background tabs. The page's announcement carries the question, the tab's carries the
 * action: the new tab joins the session when the answer is yes and is closed when it is no.
 */
type Opened = { opener: number; session: string; at: number; taken: boolean; decision: Promise<boolean>; finish: () => void }
const opened: Opened[] = []
const OPENED_FOR_MS = 3_000
const TAB_WAIT_MS = 500
let creating = 0

/** Wraps the extension's own `chrome.tabs.create`, so its tab is not mistaken for a window a page opened. */
export async function creatingOwnTab<T>(work: () => Promise<T>): Promise<T> {
  creating++
  try {
    return await work()
  } finally {
    creating--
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
    at: Date.now(),
    taken: false,
    decision: v.kind === "pass" ? Promise.resolve(true) : gate(own.id, tabId, url, v.origin, `${tabId}/window-${++steps}`),
    finish,
  }
  opened.push(rec)
  setTimeout(() => rec.taken || finish(), OPENED_FOR_MS) // no tab came: the browser blocked the window
}

async function nextOpened(): Promise<Opened | undefined> {
  for (const end = Date.now() + TAB_WAIT_MS; ; ) {
    const rec = opened.find((o) => !o.taken && Date.now() - o.at < OPENED_FOR_MS)
    if (rec || Date.now() > end) return rec
    await new Promise((r) => setTimeout(r, 25))
  }
}

/** The new tab of a window a session tab opened: it joins the session once approved, and is closed if refused. */
export async function onTabCreated(tab: chrome.tabs.Tab) {
  const tabId = tab.id
  if (tabId === undefined || creating > 0) return
  const rec = await nextOpened()
  if (!rec) return // a tab the user opened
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
