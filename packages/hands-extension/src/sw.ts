import { PROTOCOL_VERSION, type Method, type Request } from "../../opencode/src/hands/protocol"
import { loadState } from "./state"
import * as input from "./input"
import * as navigation from "./navigation"
import * as tabs from "./tabs"

const HOST = "com.praex.hands"
const RECONNECT_ALARM = "hands-reconnect"

type Handler = (req: Request) => Promise<unknown>
type Failure = Error & { code: "failed" }

const failure = (message: string): Failure => Object.assign(new Error(message), { code: "failed" as const })
const notYet = (method: string): Handler => async () => {
  throw failure(`The browser method ${method} is not available in this extension version.`)
}

const extensionVersion = () => chrome.runtime.getManifest().version

/** One entry per protocol method. Later tasks replace the stubs. */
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
  state: notYet("state"),
}

let port: chrome.runtime.Port | undefined
let busy = false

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
    const result = await handler(req)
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
    void chrome.alarms.clear(RECONNECT_ALARM)
    if (typeof msg.event === "string") {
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
    void chrome.runtime.lastError // read it so Chrome does not log it as unchecked
    if (port === p) port = undefined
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

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) connect()
})

void (async () => {
  await loadState()
  busy = (await chrome.storage.session.get("busy")).busy === true
  connect()
})()
