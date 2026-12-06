import { PROTOCOL_VERSION, type Method, type Request } from "../../opencode/src/hands/protocol"
import { loadState, sessions } from "./state"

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
  "session.release": async (req) => {
    sessions.delete(req.session)
    return undefined
  },
  "tabs.list": notYet("tabs.list"),
  "tabs.open": notYet("tabs.open"),
  "tabs.close": notYet("tabs.close"),
  "tabs.select": notYet("tabs.select"),
  navigate: notYet("navigate"),
  read: notYet("read"),
  scroll: notYet("scroll"),
  screenshot: notYet("screenshot"),
  inspect: notYet("inspect"),
  click: notYet("click"),
  type: notYet("type"),
  key: notYet("key"),
  "origins.allow": notYet("origins.allow"),
  "navigation.decide": notYet("navigation.decide"),
  state: notYet("state"),
}

let port: chrome.runtime.Port | undefined
let busy = false

/** Sends an event to the host, which routes it to the praex process that owns the session. */
export function emit(event: string, params: Record<string, unknown>, session?: string) {
  port?.postMessage(session === undefined ? { event, params } : { event, session, params })
}

async function dispatch(req: Request) {
  const handler = Object.hasOwn(handlers, req.method) ? handlers[req.method] : undefined
  // Requests without a client come from the host itself (session.release): never answer those.
  const reply = (body: object) => {
    if (typeof req.client === "string") port?.postMessage({ id: req.id, client: req.client, ...body })
  }
  try {
    if (!handler) throw failure(`Unknown browser method ${String(req.method)}.`)
    const result = await handler(req)
    reply({ result: result ?? null })
  } catch (error) {
    const code = (error as { code?: string }).code ?? "failed"
    reply({ error: { code, message: error instanceof Error ? error.message : String(error) } })
  }
}

function connect() {
  if (port || busy) return
  const p = chrome.runtime.connectNative(HOST)
  port = p
  p.onMessage.addListener((msg: Partial<Request> & { event?: string }) => {
    if (typeof msg.event === "string") {
      if (msg.event === "busy_profile") {
        busy = true
        void chrome.alarms.clear(RECONNECT_ALARM)
        void chrome.storage.session.set({ busy: true })
      }
      return
    }
    if (typeof msg.id === "number" && typeof msg.method === "string") void dispatch(msg as Request)
  })
  p.onDisconnect.addListener(() => {
    void chrome.runtime.lastError // read it so Chrome does not log it as unchecked
    if (port === p) port = undefined
    if (!busy) void chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 })
  })
  p.postMessage({ method: "hello", params: { version: PROTOCOL_VERSION, extension: extensionVersion() } })
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) connect()
})

void (async () => {
  await loadState()
  busy = (await chrome.storage.session.get("busy")).busy === true
  connect()
})()
