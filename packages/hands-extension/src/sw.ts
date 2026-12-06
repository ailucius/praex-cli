import { PAGE_METHODS, PROTOCOL_VERSION, type Method, type Request } from "../../opencode/src/hands/protocol"
import * as control from "./control"
import { loadState } from "./state"
import { saveTitle, session, sessions, state } from "./state"
import * as input from "./input"
import * as navigation from "./navigation"
import * as tabs from "./tabs"

const HOST = "com.praex.hands"
const RECONNECT_ALARM = "hands-reconnect"

type Handler = (req: Request) => Promise<unknown>
type Failure = Error & { code: "failed" }

const failure = (message: string): Failure => Object.assign(new Error(message), { code: "failed" as const })
const extensionVersion = () => chrome.runtime.getManifest().version

/** One entry per protocol method. */
export const handlers: Record<Method, Handler> = {
  hello: async () => ({ version: PROTOCOL_VERSION, extension: extensionVersion() }),
  "session.release": tabs.release,
  "tabs.list": tabs.tabsList,
  "tabs.open": tabs.tabsOpen,
  "tabs.close": tabs.tabsClose,
  "tabs.select": tabs.tabsSelect,
  navigate: tabs.navigate,
  read: tabs.read,
  scroll: tabs.scroll,
  screenshot: tabs.screenshot,
  inspect: input.inspect,
  click: input.click,
  type: input.type,
  key: input.key,
  "origins.allow": navigation.allowOrigin,
  "navigation.decide": navigation.decide,
  state: async () => snapshot(),
}

// Every page request runs only while the tab shows the site it names (tabs.onSite). Done here once, so no method can skip it.
for (const method of PAGE_METHODS) {
  const handle = handlers[method]
  handlers[method] = async (req) => {
    await tabs.onSite(req)
    return handle(req)
  }
}

let port: chrome.runtime.Port | undefined
let busy = false
/** The native host is not registered with this browser: `praex hands install` has not been run. */
let notInstalled = false

/** The praex processes connected to the host, as the host last reported. */
let clients = 0

/** The reply to the praex side's `state` call and what the popup draws: one snapshot serves both. */
function snapshot() {
  return {
    connected: port !== undefined && !busy && clients > 0,
    version: extensionVersion(),
    stopped: state.stopped,
    sessions: control.rows(),
    busy,
    notInstalled,
  }
}

/** The host is gone, so nobody can answer for any session: release them all, as the host does when a praex process ends. */
async function releaseAll() {
  for (const id of [...sessions.keys()]) await tabs.release({ id: 0, session: id, method: "session.release", params: {} })
}

/** Sends an event to the host, which routes it to the praex process that owns the session. */
export function emit(event: string, params: Record<string, unknown>, session?: string) {
  try {
    port?.postMessage(session === undefined ? { event, params } : { event, session, params })
  } catch {} // the port disconnected meanwhile
}

/** Replies only on the port that received the request; a port that is gone drops the reply. */
async function dispatch(req: Request, from: chrome.runtime.Port) {
  const handler = Object.hasOwn(handlers, req.method) ? handlers[req.method] : undefined
  // Requests without a client come from the host itself (session.release): never answer those.
  const reply = (body: object) => {
    if (typeof req.client !== "string" || port !== from) return
    try {
      from.postMessage({ id: req.id, client: req.client, ...body })
    } catch {} // the port disconnected meanwhile
  }
  navigation.callStarted(req)
  try {
    if (!handler) throw failure(`Unknown browser method ${String(req.method)}.`)
    if (state.stopped && !control.allowedWhileStopped(req.method)) throw control.stoppedError()
    if (typeof req.session === "string" && req.method !== "hello" && req.method !== "state" && req.method !== "session.release") {
      const s = session(req.session)
      s.touched = Date.now()
      if (typeof req.title === "string" && req.title && req.title !== s.title) void saveTitle(req.session, req.title)
    }
    const result = await control.untilStopped(handler(req))
    reply({ result: result ?? null })
  } catch (error) {
    const code = (error as { code?: string }).code ?? "failed"
    reply({ error: { code, message: error instanceof Error ? error.message : String(error) } })
  } finally {
    navigation.callEnded(req)
  }
}

function connect() {
  if (port || busy) return
  const p = chrome.runtime.connectNative(HOST)
  port = p
  p.onMessage.addListener((msg: Partial<Request> & { event?: string }) => {
    // The first message from the host proves the connection works: stop the reconnect ticks.
    notInstalled = false
    void chrome.alarms.clear(RECONNECT_ALARM)
    if (typeof msg.event === "string") {
      if (msg.event === "clients") clients = Number((msg as { params?: { count?: unknown } }).params?.count) || 0
      if (msg.event === "busy_profile") {
        busy = true
        void chrome.alarms.clear(RECONNECT_ALARM)
        void chrome.storage.session.set({ busy: true })
      }
      return
    }
    if (typeof msg.id === "number" && typeof msg.method === "string") void dispatch(msg as Request, p)
  })
  p.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message ?? "" // read it so Chrome does not log it as unchecked
    notInstalled = /not found|forbidden/i.test(reason)
    if (port === p) {
      port = undefined
      clients = 0
      // Detaches every tab and answers every held navigation and open question with no. Tabs stay open and grouped.
      void releaseAll()
    }
    if (!busy) void chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 })
  })
  p.postMessage({ method: "hello", params: { version: PROTOCOL_VERSION, extension: extensionVersion() } })
}

chrome.tabs.onRemoved.addListener((tabId) => {
  input.onTabGone(tabId)
  tabs.onTabRemoved(tabId, emit)
})
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return
  // The user's Cancel on Chrome's debugging bar is a stop. It goes first so in-flight calls end as stopped, not failed.
  void control.onDebuggerDetach(reason)
  input.onDetached(source.tabId, reason)
  tabs.onDebuggerDetached(source.tabId)
})
chrome.tabs.onCreated.addListener((tab) => void navigation.onTabCreated(tab))
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined || source.sessionId !== undefined) return
  const body = (params ?? {}) as Record<string, any>
  input.onEvent(source.tabId, method, body)
  navigation.onEvent(source.tabId, method, body)
})
navigation.install(emit)
control.install(emit)

/** The user's controls. The popup reaches the same functions through runtime messages. */
const praexHands = {
  stop: control.stop,
  resume: control.resume,
  share: control.share,
  unshare: control.unshare,
}
;(self as unknown as { praexHands: typeof praexHands }).praexHands = praexHands

/** Clears the busy mark (it otherwise lasts the browser session) and connects again. */
function tryAgain() {
  busy = false
  void chrome.storage.session.set({ busy: false })
  connect()
}

type PopupMessage =
  | { type: "hands.state" }
  | { type: "hands.stop" }
  | { type: "hands.resume" }
  | { type: "hands.share"; tabId: number; session: string }
  | { type: "hands.unshare"; tabId: number }
  | { type: "hands.retry" }

/** Messages from the extension's own popup (the browser delivers only this extension's pages here). */
chrome.runtime.onMessage.addListener((message: PopupMessage, _sender, reply) => {
  const run = async () => {
    switch (message?.type) {
      case "hands.stop":
        return praexHands.stop()
      case "hands.resume":
        return praexHands.resume()
      case "hands.share":
        return praexHands.share(message.tabId, message.session)
      case "hands.unshare":
        return praexHands.unshare(message.tabId)
      case "hands.retry":
        return tryAgain()
    }
  }
  if (!String(message?.type).startsWith("hands.")) return false
  run().then(
    () => reply({ ok: true, state: snapshot() }),
    (error) => reply({ ok: false, error: error instanceof Error ? error.message : String(error), state: snapshot() }),
  )
  return true // the reply is sent after the work
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) connect()
})

void (async () => {
  await loadState()
  busy = (await chrome.storage.session.get("busy")).busy === true
  connect()
})()
