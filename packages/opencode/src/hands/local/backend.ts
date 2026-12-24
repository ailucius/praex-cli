/// <reference types="chrome" />
import fs from "node:fs"
import * as control from "../../../../hands-extension/src/control"
import * as input from "../../../../hands-extension/src/input"
import * as navigation from "../../../../hands-extension/src/navigation"
import { session, sessions, state } from "../../../../hands-extension/src/state"
import * as tabs from "../../../../hands-extension/src/tabs"
import { HandsError, message as errorText, type HandsErrorCode } from "../errors"
import { PAGE_METHODS, type Event, type Method, type Request } from "../protocol"
import { isFileUrl } from "./address"
import { createChrome, PHONE, type PageEvent } from "./chrome"
import { launch, makeProfileDir, sweepProfiles, type Launched } from "./launch"
import { measure } from "./speed"

/**
 * The test browser: a headless browser Praex starts itself on first use, driven by the Hands extension's own page
 * modules (tabs, input, navigation, control, state), unchanged, over the chrome.* stand-in. The wiring is the extension
 * service worker's (sw.ts), which cannot be imported: it connects to the native host when it loads.
 */

export const IDLE_TAB = "That tab closed when the test browser stopped after 15 minutes without use. Open the page again."
export const FILE_URL = "The test browser does not open file:// pages. Serve the folder and open its localhost address."

/** The browser closes after this long without a call. Its profile stays, so a reopened page keeps persistent cookies and storage, while session cookies end at the idle close. */
export const IDLE_MS = 15 * 60_000
const CALL_MS = 30_000
/** Per heading in a read: at most this many lines, each cut to LINE_MAX characters. */
const LIST_MAX = 10
const LINE_MAX = 200
/** Request addresses kept per tab while their requests run, for Network.loadingFailed (which carries no address). */
const URLS_MAX = 1_000

type Handler = (req: Request) => Promise<unknown>
type Stand = ReturnType<typeof createChrome>

// ---------------------------------------------------------------- the extension's handler table (sw.ts)

/** sw.ts's table without hello and state: those belong to the extension's own connection to the host. */
const handlers: Partial<Record<Method, Handler>> = {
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
}

// Every page request runs only while the tab shows the site it names, as in sw.ts.
for (const method of PAGE_METHODS) {
  const handle = handlers[method]!
  handlers[method] = async (req) => {
    await tabs.onSite(req)
    return handle(req)
  }
}

/** Answered from the modules' own state while no browser runs: none of them needs a page. */
const WITHOUT_BROWSER = new Set<Method>(["origins.allow", "navigation.decide", "session.release", "tabs.list"])

// ---------------------------------------------------------------- one chrome for the modules

/** A chrome.events.Event the modules subscribe to once; each browser's stand-in feeds it while that browser runs. */
class Relay {
  private fns = new Set<(...args: any[]) => unknown>()
  addListener(fn: (...args: any[]) => unknown) {
    this.fns.add(fn)
  }
  removeListener(fn: (...args: any[]) => unknown) {
    this.fns.delete(fn)
  }
  hasListener(fn: (...args: any[]) => unknown) {
    return this.fns.has(fn)
  }
  hasListeners() {
    return this.fns.size > 0
  }
  emit(...args: unknown[]) {
    for (const fn of [...this.fns]) {
      try {
        const out = fn(...args) as { catch?: (f: () => void) => void } | undefined
        out?.catch?.(() => {})
      } catch {}
    }
  }
}

/**
 * The modules keep state for the whole process (sessions, approvals, document numbers) and register their listeners
 * once. So `globalThis.chrome` is one object for the process, and its calls go to the stand-in of the browser running
 * now. After that browser closed they go to its disposed stand-in, which answers as Chrome does for closed tabs.
 */
let stand: Stand | undefined
const relays = new Map<string, Relay>()
let facade: typeof chrome | undefined

function buildFacade(shape: typeof chrome): typeof chrome {
  const api = () => stand!.chrome as unknown as Record<string, Record<string, any>>
  const out: Record<string, Record<string, unknown>> = {}
  for (const [ns, part] of Object.entries(shape as unknown as Record<string, Record<string, unknown>>)) {
    const face: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(part)) {
      if (typeof (value as { addListener?: unknown } | undefined)?.addListener === "function") {
        const relay = new Relay()
        relays.set(`${ns}.${key}`, relay)
        face[key] = relay
      } else if (typeof value === "function") face[key] = (...args: unknown[]) => api()[ns][key](...args)
      else Object.defineProperty(face, key, { enumerable: true, get: () => api()[ns][key] })
    }
    out[ns] = face
  }
  return out as unknown as typeof chrome
}

function useStand(next: Stand) {
  facade ??= buildFacade(next.chrome)
  stand = next
  const api = next.chrome as unknown as Record<string, Record<string, { addListener(fn: (...args: unknown[]) => void): void }>>
  for (const [name, relay] of relays) {
    const [ns, key] = name.split(".")
    api[ns][key].addListener((...args) => relay.emit(...args))
  }
  ;(globalThis as unknown as { chrome: typeof chrome }).chrome = facade
  wire()
}

/** The browser that started last: the modules' events go to its listeners. */
let owner: TestBrowser | undefined
const emit = (event: string, params: Record<string, unknown>, sessionId?: string) =>
  owner?.deliver({ event, ...(sessionId === undefined ? {} : { session: sessionId }), params } as Event)

let wired = false

/** sw.ts's listeners and installs, once per process. */
function wire() {
  if (wired) return
  wired = true
  chrome.tabs.onRemoved.addListener((tabId) => {
    input.onTabGone(tabId)
    tabs.onTabRemoved(tabId, emit)
  })
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (source.tabId === undefined) return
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
}

// ---------------------------------------------------------------- process exit

/** Instances with a profile dir: closed (or at least cleaned up) when Praex ends. */
const live = new Set<TestBrowser>()
let swept = false
let exitHooked = false
let signalsHooked = false

const SIGNALS = ["SIGINT", "SIGTERM"] as const

/**
 * A signal Praex handles itself (its run loop's Ctrl-C clears a draft; an open editor ignores it) is left to Praex: if
 * Praex then exits, the exit hook cleans up. Only as the signal's sole listener does this one close every test browser
 * and then let the signal end the process as it would without any listener.
 */
async function onSignal(signal: NodeJS.Signals) {
  if (process.listenerCount(signal) > 1) return
  for (const s of SIGNALS) process.removeListener(s, onSignal)
  signalsHooked = false
  await Promise.all([...live].map((b) => b.close().catch(() => {})))
  process.kill(process.pid, signal)
}

/**
 * Kills every test browser and removes its profile, synchronously. The exit hook runs it; so does the TUI's worker as it
 * shuts down, since a worker thread hears neither the process's exit nor its signals.
 */
export function exitTestBrowsers(): void {
  for (const b of live) b.exitNow()
}

/** Installed at the first launch only, so a process that never starts a test browser behaves as before. */
function hookProcess() {
  if (!exitHooked) {
    exitHooked = true
    process.once("exit", exitTestBrowsers)
  }
  if (!signalsHooked) {
    signalsHooked = true
    for (const s of SIGNALS) process.on(s, onSignal)
  }
}

// ---------------------------------------------------------------- errors and debug lines

const cancelled = () => new HandsError("failed", "Cancelled.")

/** A module error keeps its code (tab_closed, stale_ref, site_changed, ...); anything else is `failed`. */
function asHandsError(error: unknown): HandsError {
  if (error instanceof HandsError) return error
  const code = (error as { code?: unknown } | undefined)?.code
  const text = error instanceof Error ? error.message : String(error)
  const known = typeof code === "string" && errorText(code as HandsErrorCode) !== undefined
  return new HandsError(known ? (code as HandsErrorCode) : "failed", text)
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

/** A console argument as the console shows it: strings bare, other values by their description. */
function argText(arg: Record<string, any> | undefined): string {
  if (!arg) return ""
  if (arg.value !== undefined) return typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value)
  return String(arg.unserializableValue ?? arg.description ?? arg.type ?? "")
}

type Notes = { console: string[]; failed: string[]; dialogs: string[]; urls: Map<string, string> }
const HEADINGS = [
  ["console", "Console errors:"],
  ["failed", "Failed requests:"],
  ["dialogs", "Dialogs:"],
] as const

/**
 * Run in a page in the phone view: the width it is laid out at, the width of its content, and up to three elements that
 * stick out of it, the outermost ones. One inside something that clips or scrolls on its own does not widen the page.
 */
const PHONE_LAYOUT = `(() => {
  const root = document.documentElement, body = document.body, screen = root.clientWidth
  const own = (el) => getComputedStyle(el).overflowX !== "visible"
  if (!body || own(root) || own(body)) return { screen, content: screen, wide: [] }
  const out = (el) => el.getBoundingClientRect().right + scrollX > screen + 1
  const wide = []
  const visit = (el) => {
    for (const child of el.children)
      if (out(child)) wide.push(child)
      else if (!own(child)) visit(child)
  }
  if (root.scrollWidth > screen + 1) visit(body)
  const name = (el) => (el.localName + (el.id && "#" + el.id) + [...el.classList].slice(0, 3).map((c) => "." + c).join("")).slice(0, 60)
  return { screen, content: root.scrollWidth, wide: wide.slice(0, 3).map((el) => name(el) + " (" + Math.round(el.getBoundingClientRect().width) + " px)") }
})()`

type PhoneLayout = { screen: number; content: number; wide: string[] }

function phoneNote({ screen, content, wide }: PhoneLayout): string {
  if (screen > PHONE.width)
    return `Phones lay this page out ${screen} px wide and shrink it: it needs <meta name="viewport" content="width=device-width">.`
  if (content <= screen + 1) return "The page fits the width."
  return `The page is ${content} px wide, so it scrolls sideways.${wide.length ? ` Too wide: ${wide.join(", ")}.` : ""}`
}

// ---------------------------------------------------------------- the backend

export class TestBrowser {
  private readonly idleMs: number
  private readonly extraArgs?: string[]
  private readonly env?: Record<string, string | undefined>
  private launched?: Launched
  private standIn?: Stand
  private starting?: Promise<void>
  /** The browser is closing (idle or close()): a new one waits for it, as both use the same profile. */
  private closing?: Promise<void>
  /** The browser that is closing, until it has: an exit before then kills it. */
  private shutting?: Launched
  /** close() is running: a new browser waits until it removed the profile, then makes a new one. */
  private ending?: Promise<void>
  private profileDir?: string
  private idleTimer?: ReturnType<typeof setTimeout>
  private running = 0
  private nextId = 0
  private readonly listeners = new Map<Event["event"], Set<(e: Event) => void>>()
  /** Tabs that closed with an idle close. Tab ids are never reused, so this never names a later tab. */
  private readonly idleClosed = new Set<number>()
  private readonly notes = new Map<number, Notes>()

  constructor(opts: { idleMs?: number; extraArgs?: string[]; env?: Record<string, string | undefined> } = {}) {
    this.idleMs = opts.idleMs ?? IDLE_MS
    this.extraArgs = opts.extraArgs
    this.env = opts.env
  }

  /** True while the browser runs. */
  started(): boolean {
    return this.launched !== undefined
  }

  /** True when the tab is open in the running browser. */
  isTab(id: number): boolean {
    return this.launched !== undefined && this.standIn?.isTab(id) === true
  }

  /** @internal The profile folder, from the first launch until close() removes it. For tests. */
  profile(): string | undefined {
    return this.profileDir
  }

  on(event: Event["event"], fn: (e: Event) => void): () => void {
    const set = this.listeners.get(event) ?? new Set()
    set.add(fn)
    this.listeners.set(event, set)
    return () => void set.delete(fn)
  }

  /** @internal An event of the modules, for this backend's listeners. */
  deliver(e: Event) {
    for (const fn of [...(this.listeners.get(e.event) ?? [])]) {
      try {
        fn(e)
      } catch {} // one listener's failure is not the others'
    }
  }

  async call<T>(
    sessionId: string,
    method: Method,
    params: Record<string, unknown>,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<T> {
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined
    if (!handler) throw new HandsError("failed", `Unknown browser method ${String(method)}.`)
    if (typeof params.tabId === "number" && this.idleClosed.has(params.tabId)) throw new HandsError("tab_closed", IDLE_TAB)
    if ((method === "tabs.open" || method === "navigate") && isFileUrl(params.url)) throw new HandsError("failed", FILE_URL)
    if (opts.signal?.aborted) throw cancelled()
    this.running++
    clearTimeout(this.idleTimer)
    try {
      return await bounded(this.run<T>(handler, sessionId, method, params), opts)
    } finally {
      this.running--
      this.arm()
    }
  }

  /** sw.ts's dispatch: the call counts as running (a held navigation can be asked about), and a stop ends it. */
  private async run<T>(handler: Handler, sessionId: string, method: Method, params: Record<string, unknown>): Promise<T> {
    // These touch no page while no browser runs (a session then has no open tabs), so they do not start one.
    if (!WITHOUT_BROWSER.has(method) || this.launched) await this.start()
    const req: Request = { id: ++this.nextId, session: sessionId, method, params }
    navigation.callStarted(req)
    try {
      if (state.stopped && !control.allowedWhileStopped(method)) throw control.stoppedError()
      if (method !== "session.release") session(sessionId).touched = Date.now()
      const phone = params.view === undefined ? undefined : params.view === "phone"
      // Before the page loads, so it loads once, at the new size. A tab of another session is refused by the handler.
      if (phone !== undefined && method === "navigate" && session(sessionId).tabs.has(params.tabId as number))
        await this.standIn!.setPhone(params.tabId as number, phone)
      let result = await control.untilStopped(handler(req))
      const speed = params.speed === true
      if ((phone && method === "tabs.open") || speed) {
        const tabId = method === "tabs.open" ? (result as { tabId: number }).tabId : (params.tabId as number)
        const own = this.standIn!
        if (phone && method === "tabs.open") await own.setPhone(tabId, true)
        this.notes.delete(tabId) // what the page said before the load that counts
        const load = async () => {
          const again = await control.untilStopped(tabs.navigate({ ...req, method: "navigate", params: { tabId, action: "reload" } }))
          result = { ...(result as object), ...(again as object) }
        }
        if (speed) {
          const text = await control.untilStopped(measure((m, p) => own.pageSend(tabId, m, p), own.isPhone(tabId), load))
          result = { ...(result as object), speed: text }
        } else await load()
      }
      if (method === "read" && typeof params.tabId === "number") {
        const whole = params.from === undefined && params.query === undefined
        return this.withNotes(params.tabId, whole ? await this.withPhone(params.tabId, result) : result) as T
      }
      return (result ?? null) as T
    } catch (error) {
      throw asHandsError(error)
    } finally {
      navigation.callEnded(req)
    }
  }

  private start(): Promise<void> {
    if (this.launched) return Promise.resolve()
    this.starting ??= this.boot().finally(() => (this.starting = undefined))
    return this.starting
  }

  private async boot() {
    await this.ending
    await this.closing // the profile is free once the last browser on it has exited
    if (owner && owner !== this && owner.started()) throw new HandsError("failed", "Another test browser runs in this process.")
    if (!swept) {
      swept = true
      sweepProfiles()
    }
    this.profileDir ??= makeProfileDir()
    live.add(this)
    hookProcess()
    let launched: Launched
    try {
      launched = await launch({ profileDir: this.profileDir, extraArgs: this.extraArgs, env: this.env })
    } catch (error) {
      throw asHandsError(error)
    }
    const next: Stand = createChrome(launched.cdp, { onPageEvent: (e) => this.onPage(next, e) })
    next.chrome.tabs.onRemoved.addListener((tabId) => void this.notes.delete(tabId))
    this.launched = launched
    this.standIn = next
    owner = this
    useStand(next)
    void launched.exited.then(() => this.exitedOnItsOwn(launched))
    this.arm()
  }

  /**
   * The browser ended without being asked (a crash): the stand-in reported its tabs closed. The next call starts it again,
   * once the crashed browser's helpers have ended (killed if they do not), as after a close: none stays on the profile
   * beside the next browser or after close() removes it.
   */
  private exitedOnItsOwn(launched: Launched) {
    if (this.launched !== launched) return
    this.launched = undefined
    clearTimeout(this.idleTimer)
    this.notes.clear()
    this.shutting = launched
    const closing = launched.close().finally(() => {
      if (this.closing === closing) this.closing = undefined
      if (this.shutting === launched) this.shutting = undefined
    })
    this.closing = closing
  }

  private arm() {
    clearTimeout(this.idleTimer)
    if (!this.launched || this.running > 0) return
    this.idleTimer = setTimeout(() => void this.shut(true), this.idleMs)
    this.idleTimer.unref?.()
  }

  /**
   * Closes the browser and keeps the profile. The modules forget its tabs quietly (no tab.closed events: nobody closed
   * them); an idle close also remembers them, so a later call on one says why it is gone.
   */
  private shut(idle: boolean): Promise<void> {
    const launched = this.launched
    const current = this.standIn
    if (!launched || !current) return this.closing ?? Promise.resolve()
    this.launched = undefined
    clearTimeout(this.idleTimer)
    const ids = current.tabIds()
    if (idle) for (const id of ids) this.idleClosed.add(id)
    current.dispose()
    for (const id of ids) {
      input.onTabGone(id)
      tabs.onTabRemoved(id, () => {})
    }
    this.notes.clear()
    this.shutting = launched
    const closing = launched.close().finally(() => {
      if (this.closing === closing) this.closing = undefined
      if (this.shutting === launched) this.shutting = undefined
    })
    this.closing = closing
    return closing
  }

  /** Closes the browser, removes the profile, and ends every session's state. A later call starts afresh. */
  close(): Promise<void> {
    this.ending ??= this.end().finally(() => (this.ending = undefined))
    return this.ending
  }

  private async end() {
    clearTimeout(this.idleTimer)
    await this.starting?.catch(() => {})
    await this.shut(false)
    if (owner === this && stand) {
      // As the extension does when the host goes away: every held navigation is refused, every session dropped.
      for (const id of [...sessions.keys()]) await tabs.release(fake(id, "session.release", {})).catch(() => {})
    }
    if (this.profileDir) {
      try {
        fs.rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 3 })
      } catch {} // a folder that will not go is left to the next start's sweep; close() still ends every state
    }
    this.profileDir = undefined
    live.delete(this)
  }

  /** @internal At process exit, synchronously: the browser (also one still closing) and its helpers are killed and the profile removed. */
  exitNow() {
    const launched = this.launched ?? this.shutting
    launched?.kill()
    launched?.removeSocket()
    if (this.profileDir) removeNow(this.profileDir, launched && process.platform === "win32" ? EXIT_RM_WAIT_MS : 0)
  }

  // ---------------------------------------------------------------- debug lines

  private notesOf(tabId: number): Notes {
    let n = this.notes.get(tabId)
    if (!n) this.notes.set(tabId, (n = { console: [], failed: [], dialogs: [], urls: new Map() }))
    return n
  }

  private note(tabId: number, kind: "console" | "failed" | "dialogs", text: string) {
    const list = this.notesOf(tabId)[kind]
    if (text && list.length < LIST_MAX) list.push(text)
  }

  private onPage(own: Stand, e: PageEvent) {
    const p = e.params
    switch (e.method) {
      case "Page.javascriptDialogOpening": {
        // With no debugger on the tab nobody else answers it, and a later attach would wait for it forever.
        if (own.isAttached(e.tabId)) return
        const type = String(p.type)
        void own.pageSend(e.tabId, "Page.handleJavaScriptDialog", { accept: type === "alert" }).catch(() => {})
        return this.note(e.tabId, "dialogs", `${type} "${oneLine(String(p.message ?? "")).slice(0, LINE_MAX)}" closed by the test browser`)
      }
      case "Runtime.exceptionThrown": {
        const d = (p.exceptionDetails ?? {}) as Record<string, any>
        const thrown = d.exception?.description ?? (d.exception?.value === undefined ? "" : String(d.exception.value))
        return this.note(e.tabId, "console", cut([d.text, thrown].filter(Boolean).join(" ")))
      }
      case "Runtime.consoleAPICalled":
        if (p.type === "error") this.note(e.tabId, "console", cut((p.args ?? []).map(argText).join(" ")))
        return
      case "Log.entryAdded":
        // A failed load is also a "network" log entry; it is listed once, under the failed requests.
        if (p.entry?.level === "error" && p.entry.source !== "network") this.note(e.tabId, "console", cut(String(p.entry.text ?? "")))
        return
      case "Network.requestWillBeSent": {
        const urls = this.notesOf(e.tabId).urls
        urls.set(String(p.requestId), String(p.request?.url ?? ""))
        if (urls.size > URLS_MAX) urls.delete(urls.keys().next().value!)
        return
      }
      case "Network.responseReceived":
        if (Number(p.response?.status) >= 400) this.note(e.tabId, "failed", cut(`${p.response.status} ${p.response.url}`))
        return
      case "Network.loadingFinished":
        this.notes.get(e.tabId)?.urls.delete(String(p.requestId))
        return
      case "Network.loadingFailed": {
        const urls = this.notesOf(e.tabId).urls
        const url = urls.get(String(p.requestId)) ?? ""
        urls.delete(String(p.requestId))
        // Navigations cancel requests all the time; a refused navigation ends the same way and is reported by the call.
        if (p.errorText !== "net::ERR_ABORTED") this.note(e.tabId, "failed", cut(`${p.errorText} ${url}`))
        return
      }
    }
  }

  /** In the phone view, what the text of a page cannot show: whether it fits the screen. */
  private async withPhone(tabId: number, result: unknown) {
    const own = this.standIn
    const r = result as { text?: unknown } | undefined
    if (!own?.isPhone(tabId) || typeof r?.text !== "string") return result
    const seen = await own
      .pageSend<{ result?: { value?: PhoneLayout } }>(tabId, "Runtime.evaluate", { expression: PHONE_LAYOUT, returnByValue: true })
      .catch(() => undefined)
    const layout = seen?.result?.value
    if (!layout) return result
    return { ...r, text: `${r.text}\n\nPhone view (${PHONE.width}x${PHONE.height}):\n- ${cut(phoneNote(layout))}` }
  }

  /** A read's page text, then what the page logged and failed since the last read of the tab. Said once. */
  private withNotes(tabId: number, result: unknown) {
    const n = this.notes.get(tabId)
    const r = result as { text?: unknown } | undefined
    if (!n || typeof r?.text !== "string") return result ?? null
    let extra = ""
    for (const [kind, heading] of HEADINGS) {
      if (n[kind].length) extra += `\n\n${heading}\n${n[kind].map((l) => `- ${l}`).join("\n")}`
      n[kind] = []
    }
    return extra ? { ...r, text: r.text + extra } : r
  }
}

const cut = (text: string) => oneLine(text).slice(0, LINE_MAX)

/** Windows keeps a killed process's files open for a moment after it ended, so their folder cannot go at once. */
const EXIT_RM_WAIT_MS = 3_000

/**
 * Removes `dir` now, trying again for up to `waitMs` while it will not go. Synchronous, for the exit hook: nothing after it
 * gets to run. A folder that still will not go is left to the next start's sweep.
 */
function removeNow(dir: string, waitMs: number) {
  const end = Date.now() + waitMs
  while (true) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
    if (!fs.existsSync(dir) || Date.now() >= end) return
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  }
}

/** A request for a module call the backend makes itself, or answers with no browser. */
const fake = (sessionId: string, method: Method, params: Record<string, unknown>): Request => ({ id: 0, session: sessionId, method, params })

/** The work, unless the caller's signal or time limit ends the wait first. The work itself may go on, as in the extension. */
function bounded<T>(work: Promise<T>, opts: { signal?: AbortSignal; timeoutMs?: number }): Promise<T> {
  work.catch(() => {}) // a loss to the signal or the clock is not an unhandled rejection
  return new Promise<T>((resolve, reject) => {
    const finish = (fn: () => void) => {
      clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onAbort)
      fn()
    }
    const onAbort = () => finish(() => reject(cancelled()))
    const timer = setTimeout(() => finish(() => reject(new HandsError("timeout"))), opts.timeoutMs ?? CALL_MS)
    opts.signal?.addEventListener("abort", onAbort, { once: true })
    work.then(
      (v) => finish(() => resolve(v)),
      (e) => finish(() => reject(e)),
    )
  })
}

let shared: TestBrowser | undefined

/** The process's test browser. It starts on its first call and is closed when Praex exits. */
export function getTestBrowser(): TestBrowser {
  return (shared ??= new TestBrowser())
}
