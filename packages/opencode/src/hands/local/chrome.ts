/// <reference types="chrome" />
import type { Cdp, CdpEvent } from "./cdp"

/**
 * A stand-in for the `chrome.*` APIs the Hands extension's page modules use (tabs.ts, input.ts, navigation.ts,
 * control.ts, state.ts), over a debugging pipe to a headless browser Praex started. The modules run on it unchanged, so
 * it follows what real Chrome does where they depend on it: tab events, debugger sessions and their errors.
 */

export type PageEvent = { tabId: number; method: string; params: Record<string, any> }

/**
 * The test browser's first tab id. Chrome's tab ids are 32-bit signed (at most 2^31 - 1, handed out at random up to
 * there), so the test browser's start at 2^31 and the two never meet.
 */
export const TEST_TAB_BASE = 2 ** 31

/** Tab ids are above any id real Chrome hands out, and never reused while Praex runs (also across browser restarts). */
let nextTabId = TEST_TAB_BASE

const WINDOW_ID = 1
const WINDOW_ID_NONE = -1
const WINDOW_ID_CURRENT = -2
const GROUP_ID = 1
const NO_GROUP = -1
const WIDTH = 1280
const HEIGHT = 800
/** A phone's screen in CSS pixels. One image pixel per CSS pixel, so a place in a screenshot is a place to click. */
export const PHONE = { width: 390, height: 844 }
/** How long tabs.create waits for its new target to be attached, and tabs.remove for the tab to be gone. */
const TARGET_WAIT_MS = 10_000
/** How long tabs.update and its kin wait for the navigation they asked for to start before they answer anyway. */
const START_WAIT_MS = 2_000

const METRICS = new Set(["Emulation.setDeviceMetricsOverride", "Emulation.clearDeviceMetricsOverride"])

type Status = "loading" | "complete"
type TargetInfo = { targetId: string; type: string; subtype?: string; title: string; url: string; attached: boolean; openerId?: string }

type Tab = {
  id: number
  targetId: string
  /** The stand-in's own session on the target: status, address and title, and onPageEvent. */
  session: string
  /** The session chrome.debugger.attach opened, while attached. */
  dbg?: string
  attaching?: boolean
  /** The tab shows its pages as a phone does. */
  phone?: boolean
  url: string
  title: string
  status: Status
  pendingUrl?: string
  openerTabId?: number
  mainFrame: string
  groupId: number
  lastAccessed: number
  /** Bumped by every navigation start, so a late "complete" for an earlier one is dropped. */
  seq: number
  /** Told when the next navigation starts. */
  starts: Set<() => void>
  /** The own session's domains are on and the target runs. */
  ready: Promise<void>
  /** Resolves when the tab is gone. */
  gone: Promise<void>
  done: () => void
}

/** A chrome.events.Event: listeners run in order; one that throws or rejects does not stop the others. */
class Hub<F extends (...args: any[]) => unknown> {
  private fns = new Set<F>()
  addListener(fn: F) {
    this.fns.add(fn)
  }
  removeListener(fn: F) {
    this.fns.delete(fn)
  }
  hasListener(fn: F) {
    return this.fns.has(fn)
  }
  hasListeners() {
    return this.fns.size > 0
  }
  emit(...args: Parameters<F>) {
    for (const fn of [...this.fns]) {
      try {
        const out = fn(...args) as { catch?: (f: () => void) => void } | undefined
        out?.catch?.(() => {})
      } catch {}
    }
  }
}

// Chrome's own wording, so code that reads the messages behaves as it does in Chrome.
const noTab = (id: unknown) => new Error(`No tab with id: ${id}.`)
const noDebuggee = (id: unknown) => new Error(`No tab with given id ${id}.`)
const notAttached = (id: unknown) => new Error(`Debugger is not attached to the tab with id: ${id}.`)
const alreadyAttached = (id: unknown) => new Error(`Another debugger is already attached to the tab with id: ${id}.`)
const noWindow = (id: unknown) => new Error(`No window with id: ${id}.`)
const closedError = () => new Error("The test browser is closed.")

/** A wait that can be stopped early, so a call that finished first leaves no timer behind; it never keeps Praex running. */
function delay(ms: number): { done: Promise<void>; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const done = new Promise<void>((r) => {
    timer = setTimeout(r, ms)
    timer.unref?.()
  })
  return { done, stop: () => clearTimeout(timer) }
}
const frameUrl = (f: { url?: string; urlFragment?: string; unreachableUrl?: string }) =>
  f.unreachableUrl || `${f.url ?? ""}${f.urlFragment ?? ""}`

function storageArea() {
  const data = new Map<string, unknown>()
  return {
    async get(keys?: string | string[] | Record<string, unknown> | null) {
      const out: Record<string, unknown> = {}
      if (keys === undefined || keys === null) {
        for (const [k, v] of data) out[k] = structuredClone(v)
        return out
      }
      const list = typeof keys === "string" ? [keys] : keys
      if (Array.isArray(list)) {
        for (const k of list) if (data.has(k)) out[k] = structuredClone(data.get(k))
        return out
      }
      for (const [k, fallback] of Object.entries(list)) out[k] = data.has(k) ? structuredClone(data.get(k)) : fallback
      return out
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) if (v !== undefined) data.set(k, structuredClone(v))
    },
  }
}

export function createChrome(
  cdp: Cdp,
  opts: { onPageEvent?: (e: PageEvent) => void } = {},
): {
  chrome: typeof globalThis.chrome
  isTab(id: number): boolean
  tabIds(): number[]
  /** True while chrome.debugger is attached to the tab. */
  isAttached(tabId: number): boolean
  isPhone(tabId: number): boolean
  /** Shows the tab's pages at a phone's size with touch, or as before. It stays over navigations and screenshots. */
  setPhone(tabId: number, on: boolean): Promise<void>
  /** A command on the stand-in's own session for the tab (not the debugger's): it works with or without an attachment. */
  pageSend<T = any>(tabId: number, method: string, params?: object): Promise<T>
  dispose(): void
} {
  const tabs = new Map<number, Tab>()
  const byTarget = new Map<string, Tab>()
  const bySession = new Map<string, Tab>()
  const byDebugger = new Map<string, Tab>()
  /** Pages that were open before the stand-in (the browser's first blank page): not tabs. */
  const hidden = new Set<string>()
  /** tabs.create waiting for its target to be attached. */
  const arriving = new Map<string, Set<(t: Tab | undefined) => void>>()
  /** Tab ids by when they were created or activated, latest last. The last one is the active tab. */
  let order: number[] = []
  let disposed = false

  const on = {
    created: new Hub<(tab: chrome.tabs.Tab) => void>(),
    updated: new Hub<(tabId: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void>(),
    activated: new Hub<(info: chrome.tabs.OnActivatedInfo) => void>(),
    removed: new Hub<(tabId: number, info: chrome.tabs.OnRemovedInfo) => void>(),
    windowRemoved: new Hub<(windowId: number) => void>(),
    focusChanged: new Hub<(windowId: number) => void>(),
    navigationTarget: new Hub<(details: chrome.webNavigation.WebNavigationSourceCallbackDetails) => void>(),
    debuggerEvent: new Hub<(source: chrome.debugger.DebuggerSession, method: string, params?: { [key: string]: unknown }) => void>(),
    debuggerDetach: new Hub<(source: chrome.debugger.Debuggee, reason: `${chrome.debugger.DetachReason}`) => void>(),
  }

  const send = <T = any>(t: Tab, method: string, params: object = {}) => cdp.send<T>(method, params, t.session)

  const phoneMetrics = (t: Tab) => send(t, "Emulation.setDeviceMetricsOverride", { ...PHONE, deviceScaleFactor: 1, mobile: true })

  const ready = (async () => {
    const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets")
    for (const t of targetInfos) if (t.type === "page") hidden.add(t.targetId)
    await cdp.send("Target.setDiscoverTargets", { discover: true })
    // Every new page is attached and held before it runs, so the own session sees its first load from the start.
    await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }] })
  })()
  ready.catch(() => {}) // each call reports it

  const live = async () => {
    await ready
    if (disposed) throw closedError()
  }
  const tab = async (id: number) => {
    await ready
    const t = tabs.get(id)
    if (!t) throw noTab(id)
    return t
  }

  const snap = (t: Tab): chrome.tabs.Tab => {
    const active = order.at(-1) === t.id
    return {
      id: t.id,
      index: [...tabs.keys()].indexOf(t.id),
      windowId: WINDOW_ID,
      ...(t.openerTabId === undefined ? {} : { openerTabId: t.openerTabId }),
      url: t.url,
      ...(t.pendingUrl === undefined ? {} : { pendingUrl: t.pendingUrl }),
      title: t.title,
      status: t.status,
      active,
      highlighted: active,
      selected: active,
      pinned: false,
      discarded: false,
      autoDiscardable: true,
      frozen: false,
      incognito: false,
      groupId: t.groupId,
      width: WIDTH,
      height: HEIGHT,
      lastAccessed: t.lastAccessed,
    }
  }

  /** Applies what changed and reports it in one tabs.onUpdated. `again` reports a status even when it did not change. */
  function change(t: Tab, next: { status?: Status; url?: string; title?: string }, again = false) {
    const info: chrome.tabs.OnUpdatedInfo = {}
    if (next.status !== undefined && (next.status !== t.status || again)) info.status = t.status = next.status
    if (next.url !== undefined && next.url !== t.url) info.url = t.url = next.url
    if (next.title !== undefined && next.title !== t.title) info.title = t.title = next.title
    if (Object.keys(info).length && tabs.get(t.id) === t) on.updated.emit(t.id, info, snap(t))
  }

  function activate(t: Tab) {
    t.lastAccessed = Date.now()
    if (order.at(-1) === t.id) return
    order = [...order.filter((id) => id !== t.id), t.id]
    on.activated.emit({ tabId: t.id, windowId: WINDOW_ID })
  }

  /** A navigation of the main frame started. With its address it is a new load, reported even while one was running. */
  function started(t: Tab, url?: string) {
    t.seq++
    if (url !== undefined) t.pendingUrl = url
    change(t, { status: "loading" }, url !== undefined)
    for (const wake of [...t.starts]) wake()
  }

  /** The main frame stopped loading. The title is read first, so "complete" carries the page's own title. */
  function stopped(t: Tab) {
    const seq = t.seq
    void cdp
      .send<{ targetInfo: TargetInfo }>("Target.getTargetInfo", { targetId: t.targetId })
      .then((r) => r.targetInfo, () => undefined)
      .then((info) => {
        if (t.seq !== seq || tabs.get(t.id) !== t) return
        t.pendingUrl = undefined
        change(t, { status: "complete", ...(info ? { url: info.url, title: info.title } : {}) })
      })
  }

  function onOwn(t: Tab, e: CdpEvent) {
    const p = e.params
    switch (e.method) {
      case "Page.frameStartedNavigating":
        if (p.frameId !== t.mainFrame) break
        if (/sameDocument/i.test(String(p.navigationType))) started(t)
        else started(t, String(p.url))
        break
      case "Page.frameStartedLoading":
        if (p.frameId === t.mainFrame) started(t)
        break
      case "Network.requestWillBeSent": {
        // The address of a new load, for a browser that has no Page.frameStartedNavigating.
        if (p.type !== "Document" || p.frameId !== t.mainFrame || p.requestId !== p.loaderId) break
        const url = String(p.request?.url ?? "")
        if (p.redirectResponse) t.pendingUrl = url
        else if (t.pendingUrl !== url) started(t, url)
        break
      }
      case "Page.frameNavigated":
        if (p.frame?.parentId) break
        t.mainFrame = String(p.frame.id)
        t.pendingUrl = undefined
        change(t, { url: frameUrl(p.frame) })
        break
      case "Page.navigatedWithinDocument":
        if (p.frameId === t.mainFrame) change(t, { url: String(p.url) })
        break
      case "Page.loadEventFired":
        stopped(t)
        break
      case "Page.frameStoppedLoading":
        if (p.frameId === t.mainFrame) stopped(t)
        break
    }
    try {
      opts.onPageEvent?.({ tabId: t.id, method: e.method, params: p })
    } catch {}
  }

  function onAttached(sessionId: string, info: TargetInfo, waiting: boolean) {
    // chrome.debugger.attach's own session is announced here too: the tab is already known then.
    if (byTarget.has(info.targetId)) return
    if (info.type !== "page" || info.subtype || hidden.has(info.targetId)) {
      if (waiting) void cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {})
      void cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {})
      return
    }
    let done!: () => void
    const gone = new Promise<void>((r) => (done = r))
    const t: Tab = {
      id: nextTabId++,
      targetId: info.targetId,
      session: sessionId,
      url: info.url,
      title: info.title,
      status: "complete",
      ...(info.openerId && byTarget.has(info.openerId) ? { openerTabId: byTarget.get(info.openerId)!.id } : {}),
      mainFrame: info.targetId, // a page's main frame has the target's id
      groupId: NO_GROUP,
      lastAccessed: Date.now(),
      seq: 0,
      starts: new Set(),
      ready: Promise.resolve(),
      gone,
      done,
    }
    byTarget.set(t.targetId, t)
    bySession.set(sessionId, t)
    // Sent before the page is let go: a held page answers them only once it runs, so they are not awaited first.
    const enabled = [
      send(t, "Page.enable"),
      send(t, "Page.setLifecycleEventsEnabled", { enabled: true }),
      send(t, "Runtime.enable"),
      send(t, "Log.enable"),
      send(t, "Network.enable"),
      waiting ? send(t, "Runtime.runIfWaitingForDebugger") : Promise.resolve(),
    ]
    t.ready = Promise.all(enabled).then(
      () => {},
      () => {},
    )
    tabs.set(t.id, t)
    on.created.emit(snap(t))
    activate(t)
    if (t.openerTabId !== undefined)
      on.navigationTarget.emit({ sourceTabId: t.openerTabId, sourceProcessId: 0, sourceFrameId: 0, tabId: t.id, url: info.url, timeStamp: Date.now() })
    for (const wake of [...(arriving.get(t.targetId) ?? [])]) wake(t)
  }

  /** The tab is gone. `report` tells the listeners, as the browser closing it does; dispose does not. */
  function drop(t: Tab, report: boolean) {
    byTarget.delete(t.targetId)
    bySession.delete(t.session)
    const dbg = t.dbg
    if (dbg !== undefined) {
      byDebugger.delete(dbg)
      t.dbg = undefined
    }
    const wasActive = order.at(-1) === t.id
    order = order.filter((id) => id !== t.id)
    tabs.delete(t.id)
    for (const wake of [...t.starts]) wake()
    t.done()
    if (!report) return
    if (dbg !== undefined) on.debuggerDetach.emit({ tabId: t.id }, "target_closed")
    on.removed.emit(t.id, { windowId: WINDOW_ID, isWindowClosing: false })
    const next = order.at(-1)
    if (wasActive && next !== undefined) on.activated.emit({ tabId: next, windowId: WINDOW_ID })
  }

  const off = cdp.on((e) => {
    if (disposed) return
    if (e.sessionId !== undefined) {
      const own = bySession.get(e.sessionId)
      if (own) return onOwn(own, e)
      const debugged = byDebugger.get(e.sessionId)
      // Events of the attachment itself only; a session it opens on its own (an iframe) is not passed on.
      if (debugged) on.debuggerEvent.emit({ tabId: debugged.id }, e.method, e.params)
      return
    }
    const p = e.params
    switch (e.method) {
      case "Target.attachedToTarget":
        return onAttached(String(p.sessionId), p.targetInfo, p.waitingForDebugger === true)
      case "Target.detachedFromTarget": {
        const t = byDebugger.get(String(p.sessionId))
        if (!t) return
        // The browser ended the attachment (the tab is closing): tell the listeners before the tab's removal.
        byDebugger.delete(String(p.sessionId))
        t.dbg = undefined
        return on.debuggerDetach.emit({ tabId: t.id }, "target_closed")
      }
      case "Target.targetInfoChanged": {
        const t = byTarget.get(String(p.targetInfo?.targetId))
        if (t) change(t, { url: p.targetInfo.url, title: p.targetInfo.title })
        return
      }
      case "Target.targetDestroyed": {
        const id = String(p.targetId)
        hidden.delete(id)
        const t = byTarget.get(id)
        if (t) return drop(t, true)
        for (const wake of [...(arriving.get(id) ?? [])]) wake(undefined)
        return
      }
    }
  })

  /** tabs.create calls waiting for a tab that will not come now. */
  const giveUp = () => {
    for (const waiters of [...arriving.values()]) for (const wake of [...waiters]) wake(undefined)
  }

  // The browser went away on its own: every tab is gone, as when Chrome closes them, and no new one comes.
  void cdp.closed.then(() => {
    if (disposed) return
    for (const t of [...tabs.values()]) drop(t, true)
    disposed = true
    giveUp()
  })

  function arrival(targetId: string): Promise<Tab> {
    const known = byTarget.get(targetId)
    if (known) return Promise.resolve(known)
    return new Promise((resolve, reject) => {
      const waiters = arriving.get(targetId) ?? new Set()
      arriving.set(targetId, waiters)
      const finish = (t: Tab | undefined) => {
        clearTimeout(timer)
        waiters.delete(finish)
        if (!waiters.size) arriving.delete(targetId)
        if (t) resolve(t)
        else reject(new Error("The new tab closed before it opened."))
      }
      const timer = setTimeout(() => finish(undefined), TARGET_WAIT_MS)
      waiters.add(finish)
    })
  }

  /**
   * Starts a navigation and answers once it started, like Chrome's own calls. Not when it ends: a load the debugger
   * holds (navigation.ts pauses top-frame requests) answers only when it commits or fails.
   */
  async function navigate(t: Tab, start: () => Promise<unknown>, pending?: string): Promise<chrome.tabs.Tab> {
    if (pending !== undefined) t.pendingUrl = pending
    let wake!: (tab: chrome.tabs.Tab) => void
    const begun = new Promise<chrome.tabs.Tab>((r) => (wake = r))
    const onStart = () => wake(snap(t))
    t.starts.add(onStart)
    const wait = delay(START_WAIT_MS)
    try {
      const reply = start()
      reply.catch(() => {
        if (pending !== undefined && t.pendingUrl === pending && t.status === "complete") t.pendingUrl = undefined
      })
      return await Promise.race([begun, reply.then(() => snap(t)), wait.done.then(() => snap(t))])
    } finally {
      wait.stop()
      t.starts.delete(onStart)
    }
  }

  const windowOf = (populate?: boolean): chrome.windows.Window => ({
    id: WINDOW_ID,
    type: "normal",
    state: "normal",
    focused: true,
    alwaysOnTop: false,
    incognito: false,
    top: 0,
    left: 0,
    width: WIDTH,
    height: HEIGHT,
    ...(populate ? { tabs: [...tabs.values()].map(snap) } : {}),
  })
  const isWindow = (id: number | undefined) => id === undefined || id === WINDOW_ID || id === WINDOW_ID_CURRENT
  const normal = (o?: chrome.windows.QueryOptions) => !o?.windowTypes || o.windowTypes.includes("normal")

  const debuggee = async (target: chrome.debugger.Debuggee) => {
    await ready
    const t = target.tabId === undefined ? undefined : tabs.get(target.tabId)
    if (!t) throw target.tabId === undefined ? new Error("The test browser debugs tabs only.") : noDebuggee(target.tabId)
    return t
  }

  const standIn = {
    tabs: {
      get: async (id: number) => snap(await tab(id)),
      async create(props: chrome.tabs.CreateProperties = {}) {
        await live()
        if (!isWindow(props.windowId)) throw noWindow(props.windowId)
        const url = props.url ?? "about:blank"
        if (!URL.canParse(url)) throw new Error(`Invalid url: "${url}".`)
        const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
        const t = await arrival(targetId)
        if (props.openerTabId !== undefined && tabs.has(props.openerTabId)) t.openerTabId = props.openerTabId
        await t.ready
        if (url === "about:blank") return snap(t)
        return navigate(t, () => send(t, "Page.navigate", { url }), url)
      },
      async update(a: number | chrome.tabs.UpdateProperties | undefined, b?: chrome.tabs.UpdateProperties) {
        const [id, props] = typeof a === "object" ? [order.at(-1), a] : [a, b ?? {}]
        const t = await tab(id ?? -1)
        if (props.active) activate(t)
        const url = props.url
        if (url === undefined) return snap(t)
        if (!URL.canParse(url)) throw new Error(`Invalid url: "${url}".`)
        return navigate(t, () => send(t, "Page.navigate", { url }), url)
      },
      async remove(ids: number | number[]) {
        const all = await Promise.all((Array.isArray(ids) ? ids : [ids]).map(tab))
        await Promise.all(
          all.map(async (t) => {
            await cdp.send("Target.closeTarget", { targetId: t.targetId }).catch(() => {})
            const wait = delay(TARGET_WAIT_MS)
            await Promise.race([t.gone, wait.done]).finally(wait.stop)
          }),
        )
      },
      async reload(id: number, props?: chrome.tabs.ReloadProperties) {
        const t = await tab(id)
        await navigate(t, () => send(t, "Page.reload", { ignoreCache: props?.bypassCache === true }))
      },
      async goBack(id: number) {
        const t = await tab(id)
        const history = await send<{ currentIndex: number; entries: { id: number }[] }>(t, "Page.getNavigationHistory")
        const entry = history.entries[history.currentIndex - 1]
        if (!entry) throw new Error("Cannot find a next page in history.")
        await navigate(t, () => send(t, "Page.navigateToHistoryEntry", { entryId: entry.id }))
      },
      async query(q: chrome.tabs.QueryInfo = {}) {
        await ready
        if (!isWindow(q.windowId) || q.currentWindow === false || q.lastFocusedWindow === false) return []
        return [...tabs.values()]
          .map(snap)
          .filter((t) => (q.active === undefined || t.active === q.active) && (q.status === undefined || t.status === q.status))
      },
      async group(o: chrome.tabs.GroupOptions) {
        const all = await Promise.all((Array.isArray(o.tabIds) ? o.tabIds : [o.tabIds]).map(tab))
        if (o.groupId !== undefined && o.groupId !== GROUP_ID) throw new Error(`No group with id: ${o.groupId}.`)
        if (!isWindow(o.createProperties?.windowId)) throw noWindow(o.createProperties?.windowId)
        for (const t of all) t.groupId = GROUP_ID
        return GROUP_ID
      },
      async ungroup(ids: number | number[]) {
        for (const t of await Promise.all((Array.isArray(ids) ? ids : [ids]).map(tab))) t.groupId = NO_GROUP
      },
      onUpdated: on.updated,
      onActivated: on.activated,
      onCreated: on.created,
      onRemoved: on.removed,
    },
    windows: {
      WINDOW_ID_NONE,
      async get(id: number, o?: chrome.windows.QueryOptions) {
        if (!isWindow(id)) throw noWindow(id)
        return windowOf(o?.populate)
      },
      getAll: async (o?: chrome.windows.QueryOptions) => (normal(o) ? [windowOf(o?.populate)] : []),
      async getLastFocused(o?: chrome.windows.QueryOptions) {
        if (!normal(o)) throw new Error("No last-focused window")
        return windowOf(o?.populate)
      },
      async update(id: number, _info: chrome.windows.UpdateInfo) {
        if (!isWindow(id)) throw noWindow(id)
        return windowOf()
      },
      onRemoved: on.windowRemoved,
      onFocusChanged: on.focusChanged,
    },
    tabGroups: {
      async update(groupId: number, props: chrome.tabGroups.UpdateProperties) {
        if (groupId !== GROUP_ID) throw new Error(`No group with id: ${groupId}.`)
        return { id: groupId, windowId: WINDOW_ID, collapsed: false, color: props.color ?? "purple", title: props.title ?? "" }
      },
    },
    webNavigation: {
      onCreatedNavigationTarget: on.navigationTarget,
    },
    debugger: {
      async attach(target: chrome.debugger.Debuggee, _version: string) {
        const t = await debuggee(target)
        if (t.dbg !== undefined || t.attaching) throw alreadyAttached(t.id)
        t.attaching = true
        try {
          const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: t.targetId, flatten: true })
          if (tabs.get(t.id) !== t) {
            void cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {})
            throw noDebuggee(t.id)
          }
          t.dbg = sessionId
          byDebugger.set(sessionId, t)
        } finally {
          t.attaching = false
        }
      },
      async detach(target: chrome.debugger.Debuggee) {
        const t = await debuggee(target)
        const sessionId = t.dbg
        if (sessionId === undefined) throw notAttached(t.id)
        // Forgotten first: a detach asked for here is not reported through onDetach, as in Chrome.
        t.dbg = undefined
        byDebugger.delete(sessionId)
        await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {})
      },
      async sendCommand(target: chrome.debugger.DebuggerSession, method: string, params?: object) {
        const t = await debuggee(target)
        if (t.dbg === undefined) throw notAttached(t.id)
        // A screenshot sets the page's size and clears it afterwards. In the phone view both mean: the phone's size.
        if (t.phone && METRICS.has(method)) return phoneMetrics(t)
        return cdp.send(method, params ?? {}, t.dbg)
      },
      async getTargets(): Promise<chrome.debugger.TargetInfo[]> {
        await live()
        const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets")
        const out: chrome.debugger.TargetInfo[] = []
        for (const i of targetInfos) {
          const base = { id: i.targetId, title: i.title, url: i.url }
          if (i.type === "page") {
            const t = byTarget.get(i.targetId)
            if (t) out.push({ ...base, type: "page", tabId: t.id, attached: t.dbg !== undefined })
          } else if (i.type !== "browser" && i.type !== "tab") {
            const type = /worker/.test(i.type) ? "worker" : i.type === "background_page" ? "background_page" : "other"
            out.push({ ...base, type, attached: i.attached })
          }
        }
        return out
      },
      onEvent: on.debuggerEvent,
      onDetach: on.debuggerDetach,
    },
    storage: {
      session: storageArea(),
      local: storageArea(),
    },
    runtime: {
      lastError: undefined,
    },
  }

  return {
    chrome: standIn as unknown as typeof globalThis.chrome,
    isTab: (id) => tabs.has(id),
    tabIds: () => [...tabs.keys()],
    isAttached: (tabId) => tabs.get(tabId)?.dbg !== undefined,
    isPhone: (tabId) => tabs.get(tabId)?.phone === true,
    async setPhone(tabId, on) {
      const t = await tab(tabId)
      if ((t.phone ?? false) === on) return
      t.phone = on
      await (on ? phoneMetrics(t) : send(t, "Emulation.clearDeviceMetricsOverride"))
      await send(t, "Emulation.setTouchEmulationEnabled", { enabled: on, maxTouchPoints: on ? 5 : 1 })
    },
    async pageSend(tabId, method, params) {
      return send(await tab(tabId), method, params ?? {})
    },
    dispose() {
      if (disposed) return
      disposed = true
      off()
      const sessions = [...bySession.keys(), ...byDebugger.keys()]
      for (const t of [...tabs.values()]) drop(t, false)
      giveUp()
      for (const sessionId of sessions) void cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {})
      void cdp.send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false }).catch(() => {})
      void cdp.send("Target.setDiscoverTargets", { discover: false }).catch(() => {})
    },
  }
}
