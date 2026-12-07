import type { Request } from "../../opencode/src/hands/protocol"
import { format, type AXNode } from "./snapshot"
import { message as errorText } from "../../opencode/src/hands/errors"
import { dropPage, dropTitle, keepRefs, newPage, pageOf, refNode, session, sessions, state, type SessionState } from "./state"
import { checkStep, creatingOwnTab, dropSession, dropTab, endStep, holding, settled, shownOrigin, takeRefusal, webOrigin } from "./navigation"

export const READ_CAP = 24_000
export const SETTLE_MS = 10_000
const CDP_VERSION = "1.3"

export const fail = (code: string, message: string) => Object.assign(new Error(message), { code })
const tabClosed = () => fail("tab_closed", "The tab was closed.")

/** Tabs this worker has attached the debugger to. Chrome drops attachments when the worker restarts. */
const attached = new Set<number>()
const attaching = new Map<number, Promise<void>>()

/** The tab id from a request, only if the caller's session owns it. A foreign or unknown tab looks the same. */
export function owned(req: Request): { s: SessionState; tabId: number } {
  const tabId = req.params.tabId
  const s = sessions.get(req.session)
  if (typeof tabId !== "number" || !s || !s.tabs.has(tabId)) throw tabClosed()
  return { s, tabId }
}

export const siteChanged = () => fail("site_changed", errorText("site_changed"))

/** True when the tab shows a site `ok` accepts: by the page events (the first word on a commit) and by the tabs API, as tabs.list reports. */
async function showsSite(tabId: number, ok: (origin: string) => boolean): Promise<boolean> {
  const shown = shownOrigin(tabId)
  if (shown === undefined || !ok(shown)) return false
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (!tab) throw tabClosed()
  return webOrigin(tab.url ?? "") === shown
}

/** True when the tab shows `origin`. */
export const shows = (tabId: number, origin: string) => showsSite(tabId, (o) => o === origin)

/**
 * The check after a page method has collected what it returns from the page (text, a picture, facts about an element),
 * right before it returns them: true while the tab still shows the site the request names, and its main frame has
 * committed no document since `page` (the tab's document number, `pageOf`, read before the collection started). A page
 * can come back with no request the extension could pause (a restore from the back-forward cache), and the tab can be
 * back on the asked site by the time of the check, so the site alone does not say where the result came from. `also`
 * accepts more sites: an action's follow-up read passes the ones the session approved.
 */
export async function stillShows(req: Request, page: number, also?: (origin: string) => boolean): Promise<boolean> {
  const { tabId } = owned(req)
  const origin = String(req.params.origin)
  if (pageOf(tabId) !== page) return false
  return (await showsSite(tabId, (o) => o === origin || also?.(o) === true)) && pageOf(tabId) === page
}

/**
 * Runs before every page request (read, scroll, screenshot, inspect, click, type, key). The request names the site the
 * tool layer asked about; it goes ahead only while the tab shows that site. A navigation the extension let through to
 * another site is waited for first, a few seconds at most. A request that names no site is from another version.
 */
export async function onSite(req: Request): Promise<void> {
  const { tabId } = owned(req)
  const origin = req.params.origin
  if (typeof origin !== "string") throw fail("protocol_mismatch", errorText("protocol_mismatch"))
  await attach(tabId)
  if (!(await settled(tabId, origin)) || !(await shows(tabId, origin))) throw siteChanged()
}

export function forget(s: SessionState, tabId: number) {
  s.tabs.delete(tabId)
  s.refs.delete(tabId)
  s.shared.delete(tabId)
  if (s.selected === tabId) s.selected = [...s.tabs].at(-1)
}

/** Run after each new attachment, before it counts as attached. input.ts registers its page events here. */
export const onAttach: ((tabId: number) => Promise<void>)[] = []

export async function attach(tabId: number): Promise<void> {
  // Work that was running when the user stopped must not put the debugger back on a tab.
  if (state.stopped) throw fail("stopped", errorText("stopped"))
  // Nor onto a tab the user took back: work still running for a session must not re-attach a tab it no longer owns.
  if (![...sessions.values()].some((s) => s.tabs.has(tabId))) throw tabClosed()
  if (attached.has(tabId)) return
  let pending = attaching.get(tabId)
  if (!pending) {
    pending = (async () => {
      try {
        await chrome.debugger.attach({ tabId }, CDP_VERSION)
      } catch (error) {
        // Left attached by an earlier worker: the attachment is still ours to use.
        if (!/already attached/i.test(String(error instanceof Error ? error.message : error))) throw error
      }
      // Background tabs behave as focused, so pages render and run timers like a visible tab.
      await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true })
      // With the domain on, Chrome keeps the tree up to date, so the first read does not pay to build it.
      await chrome.debugger.sendCommand({ tabId }, "Accessibility.enable")
      for (const hook of onAttach) await hook(tabId)
      newPage(tabId) // nothing reported what the tab did before: refs from then are stale
      attached.add(tabId)
    })().finally(() => attaching.delete(tabId))
    attaching.set(tabId, pending)
  }
  try {
    await pending
  } catch (error) {
    if (!(await chrome.tabs.get(tabId).catch(() => undefined))) throw tabClosed()
    throw fail("failed", `Could not attach to the tab: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function cdp<T = any>(tabId: number, method: string, params?: object): Promise<T> {
  await attach(tabId)
  try {
    return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T
  } catch (error) {
    if (!(await chrome.tabs.get(tabId).catch(() => undefined))) throw tabClosed()
    throw fail("failed", `Browser command ${method} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function detach(tabId: number) {
  attached.delete(tabId)
  newPage(tabId) // while detached nothing reports what the tab does
  await chrome.debugger.detach({ tabId }).catch(() => {}) // not attached, or the tab is gone
}

/** Detaches every tab this worker is attached to, and every tab of a session (a restarted worker lost its own list). */
export async function detachAll() {
  const ids = new Set(attached)
  for (const s of sessions.values()) for (const id of s.tabs) ids.add(id)
  await Promise.all([...ids].map(detach))
}

/** Waits for a load that `start` triggers, at most SETTLE_MS. */
async function loaded(tabId: number, start: () => Promise<unknown>): Promise<void> {
  let sawLoading = false
  let done!: () => void
  const finished = new Promise<void>((r) => (done = r))
  const onUpdated = (id: number, info: chrome.tabs.OnUpdatedInfo) => {
    if (id !== tabId) return
    if (info.status === "loading") sawLoading = true
    if (info.status === "complete" && sawLoading) done()
  }
  chrome.tabs.onUpdated.addListener(onUpdated)
  const started = Date.now()
  const poll = setInterval(async () => {
    const t = await chrome.tabs.get(tabId).catch(() => undefined)
    if (!t) return done()
    if (t.status === "loading") sawLoading = true
    // Nothing started loading (same-document change, or an instant load): do not wait out the clock.
    if (t.status === "complete" && (sawLoading || Date.now() - started > 600) && !holding(tabId)) done()
  }, 100)
  // A navigation waiting for the user's answer is not slow: the clock runs only while nothing is being decided.
  let wasHeld = false
  let timer = setTimeout(function tick() {
    if (holding(tabId)) {
      wasHeld = true
      timer = setTimeout(tick, 250)
    } else if (wasHeld) {
      wasHeld = false // answered: the page gets a fresh settle window to load
      timer = setTimeout(tick, SETTLE_MS)
    } else done()
  }, SETTLE_MS)
  try {
    await start()
    await finished
  } finally {
    clearTimeout(timer)
    clearInterval(poll)
    chrome.tabs.onUpdated.removeListener(onUpdated)
  }
}

async function group(s: SessionState, tabId: number) {
  if (s.groupId !== undefined) {
    try {
      await chrome.tabs.group({ tabIds: [tabId], groupId: s.groupId })
      return
    } catch {
      s.groupId = undefined // the user dissolved the group; start a new one
    }
  }
  // In the tab's own window: without it Chrome uses the current window, which can be a popup-type window.
  const { windowId } = await chrome.tabs.get(tabId)
  s.groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } })
  await chrome.tabGroups.update(s.groupId, { title: "Praex", color: "purple" })
}

/**
 * A window the page opened joins the session of the tab that opened it. A popup-type window cannot be put in a tab
 * group, so it is attached and listed without one, and the session's group is left as it is.
 */
export async function adopt(s: SessionState, tabId: number) {
  s.tabs.add(tabId)
  const tab = await chrome.tabs.get(tabId)
  const window = await chrome.windows.get(tab.windowId).catch(() => undefined)
  if (!window || window.type === "normal") await group(s, tabId)
  await attach(tabId)
}

const webUrl = (value: unknown): string => {
  if (typeof value === "string") {
    try {
      const u = new URL(value)
      if (u.protocol === "http:" || u.protocol === "https:") return u.href
    } catch {}
  }
  throw fail("failed", "Only full http and https addresses can be opened.")
}

export async function info(tabId: number) {
  const t = await chrome.tabs.get(tabId).catch(() => undefined)
  if (!t) throw tabClosed()
  return { url: t.url ?? t.pendingUrl ?? "", title: t.title ?? "" }
}

export const tabsOpen = async (req: Request) => {
  const url = webUrl(req.params.url)
  const s = session(req.session)
  // Blank first, then attached, then sent to the address: the first load and each redirect hop go through the same hold
  // as any later navigation, so a site the session has not used is asked about before its page loads.
  const tabId = await creatingOwnTab(async () => {
    // Not in whatever window is current: after a popup-type window opens, that is a window tabs cannot be grouped in.
    // The user's current normal window; the first normal window only when that lookup fails or finds none.
    const current = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined)
    const normal = current?.type === "normal" ? current : (await chrome.windows.getAll({ windowTypes: ["normal"] }))[0]
    const tab = await chrome.tabs.create({ url: "about:blank", active: false, ...(normal?.id === undefined ? {} : { windowId: normal.id }) })
    s.tabs.add(tab.id!)
    return tab.id!
  })
  s.selected = tabId
  try {
    await group(s, tabId)
    await attach(tabId)
    await loaded(tabId, () => chrome.tabs.update(tabId, { url }))
    const refused = takeRefusal(tabId)
    if (refused) throw fail("failed", `Blocked the page from opening ${refused}.`)
  } catch (error) {
    forget(s, tabId)
    await chrome.tabs.remove(tabId).catch(() => {}) // a refused tab is closed, it never shows the page
    throw error
  }
  return { tabId, ...(await info(tabId)) }
}

export const tabsList = async (req: Request) => {
  const s = sessions.get(req.session)
  const tabs: { tabId: number; url: string; title: string; selected: boolean }[] = []
  if (!s) return { tabs }
  for (const tabId of [...s.tabs]) {
    const t = await chrome.tabs.get(tabId).catch(() => undefined)
    if (!t) {
      forget(s, tabId)
      continue
    }
    tabs.push({ tabId, url: t.url ?? t.pendingUrl ?? "", title: t.title ?? "", selected: s.selected === tabId })
  }
  return { tabs }
}

export const tabsSelect = async (req: Request) => {
  const { s, tabId } = owned(req)
  s.selected = tabId
  return {}
}

export const tabsClose = async (req: Request) => {
  const { s, tabId } = owned(req)
  forget(s, tabId) // first, so the removal below is not reported as the user closing it
  await detach(tabId)
  await chrome.tabs.remove(tabId).catch(() => {})
  return {}
}

export const navigate = async (req: Request) => {
  const { tabId } = owned(req)
  const { url, action } = req.params
  if (url !== undefined) {
    const target = webUrl(url)
    await loaded(tabId, () => chrome.tabs.update(tabId, { url: target }))
  } else if (action === "back" || action === "forward") {
    try {
      await loaded(tabId, () => step(req, tabId, action === "back" ? -1 : 1))
    } finally {
      endStep(tabId)
    }
  } else if (action === "reload") await loaded(tabId, () => chrome.tabs.reload(tabId))
  else throw fail("failed", "Give a url, or an action of back, forward or reload.")
  return info(tabId)
}

/** One step through the tab's history. chrome.tabs.goBack refuses on tabs the agent opened in the background. */
async function step(req: Request, tabId: number, by: -1 | 1) {
  const history = await cdp<{ currentIndex: number; entries: { id: number; url: string }[] }>(tabId, "Page.getNavigationHistory")
  const entry = history.entries[history.currentIndex + by]
  if (!entry) throw fail("failed", by < 0 ? "There is no earlier page in this tab's history." : "There is no later page in this tab's history.")
  await checkStep(req, tabId, entry.url)
  await cdp(tabId, "Page.navigateToHistoryEntry", { entryId: entry.id })
}

type FrameTree = { frame: { id: string }; childFrames?: FrameTree[] }

const frameIds = (tree: FrameTree): string[] => (tree.childFrames ?? []).flatMap((c) => [c.frame.id, ...frameIds(c)])

/** Every AX node of the page: the main frame, then each same-origin iframe right after its owner node. */
export async function fullTree(tabId: number): Promise<AXNode[]> {
  const [mainTree, frames] = await Promise.all([
    cdp<{ nodes: AXNode[] }>(tabId, "Accessibility.getFullAXTree"),
    cdp<{ frameTree: FrameTree }>(tabId, "Page.getFrameTree"),
  ])
  const main = mainTree.nodes
  const children = frameIds(frames.frameTree)
  if (!children.length) return main

  const owners = new Map<number, AXNode[]>() // backend id of the iframe element -> the frame's nodes
  const loose: AXNode[] = []
  await Promise.all(
    children.map(async (frameId, i) => {
      try {
        const nodes = (await cdp<{ nodes: AXNode[] }>(tabId, "Accessibility.getFullAXTree", { frameId })).nodes
        // Node ids repeat across frames, so namespace them.
        const tagged = nodes.map((n) => ({ ...n, nodeId: `f${i}:${n.nodeId}`, childIds: n.childIds?.map((c) => `f${i}:${c}`) }))
        const owner = await cdp<{ backendNodeId: number }>(tabId, "DOM.getFrameOwner", { frameId }).catch(() => undefined)
        if (owner) owners.set(owner.backendNodeId, [...(owners.get(owner.backendNodeId) ?? []), ...tagged])
        else loose.push(...tagged)
      } catch {} // a cross-origin frame lives in another process: not part of this tree
    }),
  )
  const out: AXNode[] = []
  for (const n of main) {
    out.push(n)
    const inner = n.backendDOMNodeId === undefined ? undefined : owners.get(n.backendDOMNodeId)
    if (inner) {
      out.push(...inner)
      owners.delete(n.backendDOMNodeId!)
    }
  }
  for (const rest of owners.values()) out.push(...rest)
  return out.concat(loose)
}

export const read = async (req: Request) => {
  const { s, tabId } = owned(req)
  const { query, from, max } = req.params
  await attach(tabId) // first, as attaching starts a new document number
  const page = pageOf(tabId)
  const [nodes, { url, title }] = await Promise.all([fullTree(tabId), info(tabId)])
  const cap = typeof max === "number" && max > 0 ? Math.min(Math.floor(max), READ_CAP) : READ_CAP
  const snap = format(nodes, {
    url,
    title,
    doc: page,
    query: typeof query === "string" && query ? query : undefined,
    from: typeof from === "number" ? from : undefined,
    max: cap,
  })
  // The tab may have moved on while the text was collected: text from another page than the one read is never returned.
  if (!(await stillShows(req, page))) throw siteChanged()
  keepRefs(s, tabId, snap.refs, page)
  return snap.next === undefined ? { text: snap.text } : { text: snap.text, next: snap.next }
}

export const scroll = async (req: Request) => {
  const { s, tabId } = owned(req)
  const { ref, direction, amount } = req.params
  if (typeof ref === "string") {
    const backendNodeId = refNode(s, tabId, ref)
    if (backendNodeId === undefined) throw fail("stale_ref", "The page changed. Read it again.")
    try {
      await cdp(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId })
    } catch (error) {
      if ((error as { code?: string }).code === "tab_closed") throw error
      throw fail("stale_ref", "The page changed. Read it again.")
    }
    return {}
  }
  if (direction !== "up" && direction !== "down") throw fail("failed", "Give a ref, or a direction of up or down.")
  const pixels = typeof amount === "number" && amount > 0 ? amount : 0
  // Scroll whatever scrolls under the middle of the viewport (a mail list, not only the window).
  const expression = `(() => {
    const dy = ${direction === "up" ? -1 : 1} * (${pixels} || Math.round(innerHeight * 0.8))
    let el = document.elementFromPoint(innerWidth / 2, innerHeight / 2)
    while (el && el !== document.documentElement && el !== document.body) {
      const o = getComputedStyle(el).overflowY
      if ((o === "auto" || o === "scroll") && el.scrollHeight > el.clientHeight) break
      el = el.parentElement
    }
    const target = !el || el === document.documentElement || el === document.body ? document.scrollingElement : el
    target.scrollBy({ top: dy, behavior: "instant" })
    // Let the page run its scroll handlers before the caller reads it again.
    return new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); setTimeout(done, 300) })
  })()`
  await cdp(tabId, "Runtime.evaluate", { expression, awaitPromise: true })
  return {}
}

/** How long a capture may stay unanswered before the viewport override is applied again and the capture is asked for again. */
const CAPTURE_RETRY_MS = 1_500
const CAPTURE_LIMIT_MS = 15_000

export const screenshot = async (req: Request) => {
  const { tabId } = owned(req)
  await attach(tabId) // first, as attaching starts a new document number
  const page = pageOf(tabId)
  // A background tab may not produce frames; a viewport override makes it render one at its current size.
  const m = await cdp<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>(tabId, "Page.getLayoutMetrics")
  const width = Math.max(1, Math.round(m.cssVisualViewport.clientWidth))
  const height = Math.max(1, Math.round(m.cssVisualViewport.clientHeight))
  const override = () => cdp(tabId, "Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false })
  await override()
  let retry: ReturnType<typeof setInterval> | undefined
  let give: ReturnType<typeof setTimeout> | undefined
  try {
    // Right after a cross-origin navigation the first capture can stay unanswered for good while the page itself renders
    // (visible, focused, animation frames firing). Applying the same override again lets a new request through, so keep
    // asking until one answers.
    const shot = await new Promise<{ data: string }>((resolve, reject) => {
      // An attempt that fails only waits for the next one; the tab being gone or the limit ends it.
      const ask = () =>
        void cdp<{ data: string }>(tabId, "Page.captureScreenshot", { format: "png" }).then(resolve, (error) => {
          if ((error as { code?: string }).code === "tab_closed") reject(error)
        })
      ask()
      retry = setInterval(() => void override().then(ask, (error) => (error as { code?: string }).code === "tab_closed" && reject(error)), CAPTURE_RETRY_MS)
      give = setTimeout(() => reject(fail("timeout", "The browser did not answer in time.")), CAPTURE_LIMIT_MS)
    })
    // The capture can take seconds: a picture taken while the tab moved to another page is never returned.
    if (!(await stillShows(req, page))) throw siteChanged()
    return { png: shot.data }
  } finally {
    clearInterval(retry)
    clearTimeout(give)
    await chrome.debugger.sendCommand({ tabId }, "Emulation.clearDeviceMetricsOverride").catch(() => {})
  }
}

export const release = async (req: Request) => {
  const s = sessions.get(req.session)
  dropSession(req.session)
  sessions.delete(req.session)
  void dropTitle(req.session)
  if (!s) return
  await Promise.all([...s.tabs].map(detach))
}

/** A session tab went away (closed by the user or the page): forget it and tell the owner. */
export function onTabRemoved(tabId: number, emit: (event: string, params: Record<string, unknown>, session?: string) => void) {
  attached.delete(tabId)
  dropTab(tabId)
  dropPage(tabId)
  for (const [id, s] of sessions) {
    if (!s.tabs.has(tabId)) continue
    forget(s, tabId)
    emit("tab.closed", { tabId }, id)
  }
}

export function onDebuggerDetached(tabId: number) {
  attached.delete(tabId)
  dropTab(tabId)
  newPage(tabId)
}
