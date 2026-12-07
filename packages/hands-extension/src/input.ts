import type { Request } from "../../opencode/src/hands/protocol"
import { classifyField, type FieldFacts, type FieldKind } from "./fields"
import { parseCombo, parseKeys, type Combo } from "./keys"
import { approvedFor, holding, shownOrigin, stillOn, webOrigin } from "./navigation"
import { format } from "./snapshot"
import { COVERED, MOVED_AFTER } from "../../opencode/src/hands/errors"
import { attach, cdp, fail, fullTree, info, onAttach, owned, SETTLE_MS, siteChanged, stillShows } from "./tabs"
import { keepRefs, newPage, pageOf, refDoc, refNode, sessions, type SessionState } from "./state"

/** Action follow-up read cap, in characters (about 3,000 tokens). */
export const ACTION_CAP = 12_000
const FILE_PICKER = "A file picker opened. Ask the user to choose the file."
const QUIET_MS = 150

/**
 * `page`: the tab's document number when the dialog opened, so its message is known to come from that document.
 * `origin`: the site of the document that opened it (the top page or a frame), from the event's address; undefined
 * when the event gives none.
 */
type Dialog = { type: string; message: string; defaultPrompt?: string; page: number; origin?: string }
type Action = { text?: string; next?: number; dialog?: { type: string; message: string } }

/** What the page-side function reports about one element. */
type Facts = FieldFacts & {
  connected: boolean
  origin: string
  editable: boolean
  submitName?: string
  /** Frame owner elements only: the page can read the frame's document (same origin). */
  inspectable?: boolean
  /** Frame owner elements only: the current URL of every frame at or under this one. */
  frameUrls?: string[]
}

/** Per attached tab: what its page events have told us. */
type TabInput = {
  dialog?: Dialog
  chooser: boolean
  /** Requests in flight while an action settles; absent when no action runs. */
  net?: { open: Set<string>; last: number }
  /** Told when a dialog opens. */
  onDialog: Set<() => void>
  /** Bumped by every action, so an abandoned one stops touching shared state. */
  epoch: number
}

const tabInputs = new Map<number, TabInput>()
const gone = new Map<number, Set<(error: Error) => void>>()

function state(tabId: number): TabInput {
  let t = tabInputs.get(tabId)
  if (!t) tabInputs.set(tabId, (t = { chooser: false, onDialog: new Set(), epoch: 0 }))
  return t
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ---------------------------------------------------------------- page events

onAttach.push(async (tabId) => {
  await chrome.debugger.sendCommand({ tabId }, "Page.enable")
  // The page never gets a real file dialog; the agent says so and the user chooses the file.
  await chrome.debugger.sendCommand({ tabId }, "Page.setInterceptFileChooserDialog", { enabled: true })
})

export function onEvent(tabId: number, method: string, params: Record<string, any>) {
  const t = state(tabId)
  if (method === "Page.javascriptDialogOpening") {
    t.dialog = {
      type: String(params.type),
      message: String(params.message ?? ""),
      defaultPrompt: params.defaultPrompt,
      page: pageOf(tabId),
      origin: typeof params.url === "string" ? webOrigin(params.url) : undefined,
    }
    for (const wake of [...t.onDialog]) wake()
  } else if (method === "Page.javascriptDialogClosed") t.dialog = undefined
  else if (method === "Page.fileChooserOpened") t.chooser = true
  else if (method === "Page.frameNavigated" && !params.frame?.parentId) newPage(tabId) // every ref from before it is stale
  else if (t.net) {
    if (method === "Network.requestWillBeSent" && ["Document", "XHR", "Fetch"].includes(params.type)) t.net.open.add(params.requestId)
    else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") t.net.open.delete(params.requestId)
    t.net.last = Date.now()
  }
}

function rejectWaiters(tabId: number, error: Error) {
  tabInputs.delete(tabId)
  for (const reject of gone.get(tabId) ?? []) reject(error)
  gone.delete(tabId)
}

/** The tab was closed: actions waiting on it fail at once. */
export const onTabGone = (tabId: number) => rejectWaiters(tabId, fail("tab_closed", "The tab was closed."))

export function onDetached(tabId: number, reason: string) {
  rejectWaiters(
    tabId,
    reason === "target_closed" ? fail("tab_closed", "The tab was closed.") : fail("failed", "Browser control of this tab was stopped."),
  )
}

/** A promise that rejects when the tab goes away, and a way to stop listening. */
function watchGone(tabId: number) {
  const set = gone.get(tabId) ?? new Set()
  gone.set(tabId, set)
  let reject!: (error: Error) => void
  const promise = new Promise<never>((_, r) => (reject = r))
  promise.catch(() => {}) // only the race below reads it
  set.add(reject)
  return { promise, stop: () => set.delete(reject) }
}

// ---------------------------------------------------------------- the action pipeline

/**
 * A dialog the agent may see and answer: opened by the document the tab shows now, on that document's own site, or by
 * a frame of a site the tab's session approved (as an action's follow-up text may come from). A dialog that a frame of
 * any other site opened, or whose event gives no address, carries that site's text: it is never shown, and the key tool
 * does not answer it.
 */
function visible(tabId: number, d: Dialog): boolean {
  if (d.origin === undefined || d.page !== pageOf(tabId)) return false
  if (d.origin === shownOrigin(tabId)) return true
  const owner = [...sessions.values()].find((s) => s.tabs.has(tabId))
  return owner !== undefined && approvedFor(owner, tabId, d.origin)
}

/** The answer while a dialog is open: its text when the agent may see it, else the same answer as a tab that moved. */
const dialogOpen = (tabId: number, d: Dialog) =>
  visible(tabId, d)
    ? fail("failed", `A ${d.type} dialog is open: ${JSON.stringify(d.message)}. Answer it with the key tool: Enter accepts, Escape dismisses.`)
    : siteChanged()

/** Page script cannot run while a dialog is open, so anything that needs it answers with the dialog instead of hanging. */
function noDialog(tabId: number) {
  const open = tabInputs.get(tabId)?.dialog
  if (open) throw dialogOpen(tabId, open)
}

/** Runs read-only page work: refused up front when a dialog is open, and cut short if one opens meanwhile. */
async function guarded<T>(tabId: number, work: () => Promise<T>): Promise<T> {
  await attach(tabId)
  noDialog(tabId)
  const t = state(tabId)
  let wake!: () => void
  const opened = new Promise<never>((_, reject) => (wake = () => reject(dialogOpen(tabId, t.dialog!))))
  opened.catch(() => {})
  t.onDialog.add(wake)
  try {
    return await Promise.race([work(), opened])
  } finally {
    t.onDialog.delete(wake)
  }
}

/**
 * Settle signal: the page is quiet when no tab load is running, no document, XHR or fetch request is in flight, and nothing
 * started for QUIET_MS; then two animation frames let the page paint what the action changed. Never longer than SETTLE_MS
 * counted from `started`, not counting the time a navigation spends waiting for the user's answer.
 */
async function settle(tabId: number, t: TabInput, started: number) {
  let deadline = started + SETTLE_MS
  await sleep(QUIET_MS)
  // A navigation waiting for the user's answer is not the page being slow: wait for the answer, then for the load.
  while (Date.now() < deadline || holding(tabId)) {
    if (holding(tabId)) deadline = Date.now() + SETTLE_MS
    const tab = await chrome.tabs.get(tabId).catch(() => undefined)
    if (!tab) return
    const quiet = !holding(tabId) && tab.status !== "loading" && (t.net?.open.size ?? 0) === 0 && Date.now() - (t.net?.last ?? 0) >= QUIET_MS
    if (quiet) break
    await sleep(50)
  }
  const left = Math.max(0, deadline - Date.now())
  const frames = cdp(tabId, "Runtime.evaluate", {
    expression: "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
    awaitPromise: true,
  })
  await Promise.race([frames, sleep(Math.min(left, 500))])
}

/**
 * True while the tab shows a site an action's result may come from: the site the request names, or one the session
 * approved (a move there went through the question, or needed none), with no new document since `page`. Not a page
 * the tab came back to with no request to pause, such as a restore from the back-forward cache.
 */
const resultSite = (req: Request, s: SessionState, tabId: number, page: number) => stillShows(req, page, (o) => approvedFor(s, tabId, o))

async function followUp(req: Request, s: SessionState, tabId: number): Promise<{ text: string; next?: number }> {
  const page = pageOf(tabId)
  const [nodes, { url, title }] = await Promise.all([fullTree(tabId), info(tabId)])
  const snap = format(nodes, { url, title, doc: page, max: ACTION_CAP })
  // The action itself ran on the approved site, so it is not a failure: its result says where the tab went instead.
  if (!(await resultSite(req, s, tabId, page))) return { text: MOVED_AFTER }
  keepRefs(s, tabId, snap.refs, page)
  return snap.next === undefined ? { text: snap.text } : { text: snap.text, next: snap.next }
}

/**
 * Runs one action: `work`, then settle, then the follow-up read (skipped when the caller sent `snapshot: false`). A dialog
 * that opens first ends the wait early, because a confirm blocks the page inside the click; a closed tab ends it with tab_closed.
 */
async function act(req: Request, work: (tabId: number, t: TabInput) => Promise<void>, answering = false): Promise<Action> {
  const { s, tabId } = owned(req)
  await attach(tabId)
  const t = state(tabId)
  if (t.dialog && !answering) throw dialogOpen(tabId, t.dialog)
  const epoch = ++t.epoch
  t.chooser = false
  const started = Date.now()
  const watch = watchGone(tabId)
  let wake!: () => void
  const dialogOpened = new Promise<"dialog">((r) => (wake = () => r("dialog")))
  t.onDialog.add(wake)
  const body = (async (): Promise<{ text?: string; next?: number } | undefined> => {
    try {
      // Answering a dialog comes first: the page is blocked until then.
      if (answering) await work(tabId, t)
      t.net = { open: new Set(), last: 0 }
      if (!answering) await work(tabId, t)
      await settle(tabId, t, started)
      if (t.epoch !== epoch) return undefined
      if (req.params.snapshot === false) return {}
      return await followUp(req, s, tabId)
    } finally {
      if (t.epoch === epoch) {
        t.net = undefined // the Network domain stays on (see navigation.ts): the service worker bypass only holds while it is
      }
    }
  })()
  body.catch(() => {}) // when a dialog wins the race, the rest of the action may still fail later
  try {
    const first = await Promise.race([body, dialogOpened, watch.promise])
    if (first === "dialog") {
      const d = t.dialog!
      // A dialog's message is page text too: it comes back only from a site the agent may see, while the tab still
      // shows the document that was open when the dialog came.
      const shown = visible(tabId, d) && (await resultSite(req, s, tabId, d.page))
      return shown ? { dialog: { type: d.type, message: d.message } } : { text: MOVED_AFTER }
    }
    const note = t.chooser ? `${FILE_PICKER}\n` : ""
    return { ...first, text: `${note}${first?.text ?? ""}` }
  } finally {
    t.onDialog.delete(wake)
    watch.stop()
  }
}

// ---------------------------------------------------------------- elements

const stale = () => fail("stale_ref", "The page changed. Read it again.")

/**
 * Right before input goes to the page: the tab still shows the site the request names and is not on its way elsewhere,
 * and a ref's document is still the tab's (a new document of the same site can hand out the same node ids).
 */
function onSiteNow(req: Request, tabId: number) {
  if (!stillOn(tabId, String(req.params.origin))) throw siteChanged()
  if (req.params.ref !== undefined && refDoc(req.params.ref) !== pageOf(tabId)) throw stale()
}

/**
 * The site the question about an input named: `frameOrigin` when it was about a frame's own site (a click into an
 * embedded frame), else the page's.
 */
const askedSite = (req: Request) => String(typeof req.params.frameOrigin === "string" ? req.params.frameOrigin : req.params.origin)

/** The element that would get the input is in a document of the site the question named. A frame that moved on is not. */
function inAskedSite(req: Request, facts: Facts) {
  if (facts.origin !== askedSite(req)) throw siteChanged()
}

/** Runs on the element in the page. Plain data out. */
const FACTS = `function () {
  const el = this.nodeType === 1 ? this : this.parentElement
  if (!el) return { tag: "", connected: false, origin: "", editable: false }
  const tag = el.tagName.toLowerCase()
  const doc = el.ownerDocument
  const attr = (n) => el.getAttribute(n) || undefined
  const parts = []
  try { for (const l of el.labels || []) parts.push(l.textContent) } catch {}
  parts.push(attr("aria-label"), attr("placeholder"))
  const by = attr("aria-labelledby")
  if (by) for (const id of by.split(/\\s+/)) parts.push(doc.getElementById(id)?.textContent)
  const frame = tag === "iframe" || tag === "frame"
  // Elements that can hold a frame of their own; the caller asks the browser whether one does and where it is.
  const owner = frame || tag === "object" || tag === "embed"
  let inspectable
  if (owner) { try { inspectable = !!el.contentDocument } catch { inspectable = false } }
  const type = typeof el.type === "string" ? el.type : undefined
  const textual = tag === "textarea" || (tag === "input" && !["checkbox", "radio", "button", "submit", "reset", "image", "file", "range", "color", "hidden"].includes(type))
  let submitName
  const form = el.form
  if (form) {
    const b = form.querySelector('button:not([type]), button[type="submit"], input[type="submit"]')
    if (b) submitName = (b.getAttribute("aria-label") || b.value || b.textContent || "").trim() || undefined
  }
  return {
    tag, type, autocomplete: attr("autocomplete"), name: attr("name"), id: el.id || undefined,
    label: parts.filter(Boolean).join(" ").trim() || undefined,
    frameUrl: owner ? (tag === "object" ? el.data : el.src) : doc.location ? doc.location.href : undefined,
    connected: el.isConnected, origin: doc.location ? doc.location.origin : "", inspectable,
    editable: el.isContentEditable || textual, submitName, owner,
  }
}`

/** The deepest focused element, through shadow roots and same-origin frames. */
const ACTIVE = `(() => {
  let a = document.activeElement
  while (a) {
    if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue }
    if (a.tagName === "IFRAME" || a.tagName === "FRAME") {
      try { const d = a.contentDocument; if (d && d.activeElement && d.activeElement !== d.body) { a = d.activeElement; continue } } catch {}
    }
    break
  }
  return a
})()`

/** An element to act on. `frameId` is the frame a hit test found it in. */
type Target = { objectId: string; backendNodeId?: number; frameId?: string }

const asStale = (error: unknown) => {
  if ((error as { code?: string }).code === "tab_closed") return error
  return stale()
}

async function refTarget(s: SessionState, tabId: number, ref: unknown): Promise<Target> {
  const backendNodeId = refNode(s, tabId, ref)
  if (backendNodeId === undefined) throw stale()
  try {
    const { object } = await cdp<{ object: { objectId?: string } }>(tabId, "DOM.resolveNode", { backendNodeId })
    if (!object.objectId) throw stale()
    return { objectId: object.objectId, backendNodeId }
  } catch (error) {
    throw asStale(error)
  }
}

/** The element at a viewport point (where the mouse lands). DOM.getNodeForLocation counts from the document's top left, so add the scroll. */
async function pointTarget(tabId: number, x: number, y: number): Promise<Target> {
  let hit: { backendNodeId: number; frameId?: string }
  try {
    const { cssVisualViewport: view } = await cdp<{ cssVisualViewport: { pageX: number; pageY: number } }>(tabId, "Page.getLayoutMetrics")
    hit = await cdp(tabId, "DOM.getNodeForLocation", { x: Math.round(x + view.pageX), y: Math.round(y + view.pageY) })
  } catch (error) {
    if ((error as { code?: string }).code === "tab_closed") throw error
    throw fail("failed", "There is nothing at that point on the page.")
  }
  const { object } = await cdp<{ object: { objectId?: string } }>(tabId, "DOM.resolveNode", { backendNodeId: hit.backendNodeId })
  return { objectId: object.objectId!, backendNodeId: hit.backendNodeId, frameId: hit.frameId }
}

/** Runs on the element a hit test found, with the ref's element as argument. A frame inside the ref is not the ref. */
const INSIDE = `function (ref) {
  if (this !== ref && (this.tagName === "IFRAME" || this.tagName === "FRAME")) return false
  for (let n = this; n; n = n.parentNode || (n.nodeType === 11 ? n.host : null)) if (n === ref) return true
  return false
}`

/**
 * True when a click at the point lands on the ref's element or on something inside it. Anything on top of it (an overlay,
 * a covering frame) is not the element the agent was told about, so it must not get the click.
 */
async function lands(tabId: number, ref: Target, hit: Target): Promise<boolean> {
  if (hit.backendNodeId !== undefined && hit.backendNodeId === ref.backendNodeId) return true
  const rethrowClosed = (error: unknown) => {
    if ((error as { code?: string }).code === "tab_closed") throw error
    return undefined
  }
  const same = await cdp<{ result: { value?: unknown } }>(tabId, "Runtime.callFunctionOn", {
    objectId: hit.objectId,
    functionDeclaration: INSIDE,
    arguments: [{ objectId: ref.objectId }],
    returnByValue: true,
  }).then((r) => r.result.value === true, rethrowClosed) // refused when the two are in different documents
  if (same !== undefined) return same
  // The point is in another document. That is inside the ref only when the ref is the frame that holds it.
  if (!hit.frameId) return false
  const own = await cdp<{ node: { frameId?: string } }>(tabId, "DOM.describeNode", { objectId: ref.objectId }).then((r) => r.node.frameId, rethrowClosed)
  if (!own) return false
  const { frameTree } = await cdp<{ frameTree: FrameNode }>(tabId, "Page.getFrameTree")
  const root = findFrame(frameTree, own)
  return !!root && !!findFrame(root, hit.frameId)
}

async function focusedTarget(tabId: number): Promise<Target | undefined> {
  noDialog(tabId)
  const r = await cdp<{ result: { objectId?: string; subtype?: string } }>(tabId, "Runtime.evaluate", { expression: ACTIVE })
  return r.result.objectId ? { objectId: r.result.objectId } : undefined
}

/** The target a request names: a ref, a point, or (when allowed) the focused element. */
async function targetOf(s: SessionState, tabId: number, p: Record<string, unknown>, focusedOk: boolean): Promise<Target | undefined> {
  if (p.ref !== undefined) return refTarget(s, tabId, p.ref)
  if (typeof p.x === "number" && typeof p.y === "number") return pointTarget(tabId, p.x, p.y)
  if (focusedOk) return focusedTarget(tabId)
  throw fail("failed", "Give a ref, or x and y.")
}

type FrameNode = { frame: { id: string; url: string; unreachableUrl?: string; securityOrigin?: string }; childFrames?: FrameNode[] }

const findFrame = (n: FrameNode, id: string): FrameNode | undefined =>
  n.frame.id === id ? n : n.childFrames?.map((c) => findFrame(c, id)).find(Boolean)
const urlsUnder = (n: FrameNode): string[] => [
  n.frame.url,
  ...(n.frame.unreachableUrl ? [n.frame.unreachableUrl] : []),
  ...(n.childFrames ?? []).flatMap(urlsUnder),
]

type FrameNow = { url: string; origin: string; urls: string[] }

/** A lookup that failed for any reason but a closed tab answers nothing: the caller then treats the frame as unknown. */
const unlessClosed = (error: unknown) => {
  if ((error as { code?: string }).code === "tab_closed") throw error
  return undefined
}

/**
 * Where the frame with this id is now, from the browser, never from the page's own attributes. The tab's frame tree holds
 * the frames in the top page's process. A frame in another process (a frame from another site) is not in that tree, but
 * it is a debug target of its own: its id is the frame's id and its url is the address of the document it shows now,
 * also after the frame navigated itself. Undefined when neither has it, or the lookup fails.
 */
async function frameNow(tabId: number, frameId: string): Promise<FrameNow | undefined> {
  const tree = await cdp<{ frameTree: FrameNode }>(tabId, "Page.getFrameTree").catch(unlessClosed)
  if (!tree) return undefined
  const hit = findFrame(tree.frameTree, frameId)
  if (hit) {
    if (!hit.frame.url) return undefined
    let origin = ""
    try {
      origin = new URL(hit.frame.url).origin
    } catch {}
    if (!origin || origin === "null") origin = hit.frame.securityOrigin ?? ""
    return { url: hit.frame.url, origin, urls: urlsUnder(hit) }
  }
  const targets = await chrome.debugger.getTargets().catch(() => [] as chrome.debugger.TargetInfo[])
  const url = targets.find((t) => t.id === frameId)?.url ?? ""
  let origin = ""
  try {
    origin = new URL(url).origin
  } catch {}
  if (!origin || origin === "null") return undefined
  return { url, origin, urls: [url] }
}

async function factsOf(tabId: number, target: Target): Promise<Facts> {
  noDialog(tabId)
  const r = await cdp<{ result: { value: Facts & { owner?: boolean } } }>(tabId, "Runtime.callFunctionOn", {
    objectId: target.objectId,
    functionDeclaration: FACTS,
    returnByValue: true,
  })
  const { owner, ...facts } = r.result.value
  if (!owner) return facts
  // An element that holds a frame (iframe, frame, object, embed): judge it by the document the frame holds now.
  const frameId = await cdp<{ node: { frameId?: string } }>(tabId, "DOM.describeNode", { objectId: target.objectId }).then(
    (d) => d.node.frameId,
    unlessClosed,
  )
  // An object or embed showing no document (an image, a plugin) is an element of the page like any other.
  if (!frameId && facts.tag !== "iframe" && facts.tag !== "frame") return { ...facts, inspectable: undefined }
  const inner = frameId ? await frameNow(tabId, frameId) : undefined
  if (inner) {
    facts.frameUrl = inner.url
    facts.origin = inner.origin
    facts.frameUrls = inner.urls
  } else {
    // Where the frame is cannot be confirmed: no site matches an empty origin, so input aimed at it is refused. Its src
    // still serves to refuse a CAPTCHA host, which only errs on the side of refusing.
    facts.origin = ""
  }
  return facts
}

/**
 * Which kind of field, if any, an element is. A frame is judged by where it is now and, for a frame in the tab's frame
 * tree, every frame under it; a frame whose place cannot be confirmed is judged by its src (and refused input anyway).
 */
function classify(f: Facts): FieldKind | null {
  const own = classifyField(f)
  if (own) return own
  return (f.frameUrls ?? []).some((u) => classifyField({ tag: "iframe", frameUrl: u }) === "captcha") ? "captcha" : null
}

const REFUSED = "That is a password, card or CAPTCHA field. Praex never fills those. Ask the user to do this step."
const EMBEDDED = "This field is inside an embedded frame Praex cannot check. Ask the user to fill it in."

/**
 * Facts of a target, checked: a detached element is stale, a refused field throws. With `typing`, a frame whose document
 * the page cannot read also throws, because keys would land in a field nobody can inspect.
 */
async function checked(tabId: number, target: Target, opts: { ref: boolean; typing?: boolean }): Promise<Facts> {
  const facts = await factsOf(tabId, target)
  if (opts.ref && !facts.connected) throw stale()
  if (classify(facts)) throw fail("refused_field", REFUSED)
  if (opts.typing && facts.inspectable === false) throw fail("refused_field", EMBEDDED)
  return facts
}

/**
 * The frame tree seen from this tab stops at the first out-of-process frame, so a wrapper frame hides what it holds. A hit
 * test at the frame's centre does reach into it: judge whatever sits there, so inspect agrees with what a click would refuse.
 */
async function underFrame(tabId: number, target: Target, facts: Facts): Promise<FieldKind | null> {
  if (facts.inspectable !== false || target.backendNodeId === undefined) return null
  try {
    const { quads } = await cdp<{ quads: number[][] }>(tabId, "DOM.getContentQuads", { backendNodeId: target.backendNodeId })
    const q = quads.find((x) => x.length === 8)
    if (!q) return null
    const hit = await pointTarget(tabId, (q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4)
    return classify(await factsOf(tabId, hit))
  } catch (error) {
    if ((error as { code?: string }).code === "tab_closed") throw error
    return null // not on screen: the click path judges the point it really clicks
  }
}

export const inspect = async (req: Request) => {
  const { s, tabId } = owned(req)
  await attach(tabId) // first, as attaching starts a new document number
  const page = pageOf(tabId)
  const out = await described(req, s, tabId).catch(async (error) => {
    // The open-dialog error carries the dialog's message, which is page text too. A check that cannot run is a failed
    // check: its own error (the tab is gone, or no longer the session's) goes out instead.
    if ((error as { code?: string }).code !== "tab_closed" && !(await stillShows(req, page))) throw siteChanged()
    throw error
  })
  // Facts about an element (its name, its site) come back only from the page of the site the request names.
  if (!(await stillShows(req, page))) throw siteChanged()
  return out
}

/** What inspect reports about its target: role, name, the site of its document, the field kind, the form's submit button. */
function described(req: Request, s: SessionState, tabId: number) {
  return guarded(tabId, async () => {
    const target = await targetOf(s, tabId, req.params, true)
    if (!target) return { role: "none", name: "", origin: "", field: null }
    const facts = await factsOf(tabId, target)
    if (req.params.ref !== undefined && !facts.connected) throw stale()
    const ax = await cdp<{ nodes: { role?: { value?: unknown }; name?: { value?: unknown } }[] }>(tabId, "Accessibility.getPartialAXTree", {
      objectId: target.objectId,
      fetchRelatives: false,
    }).catch(() => ({ nodes: [] }))
    const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "")
    const out: { role: string; name: string; origin: string; field: FieldKind | null; submitName?: string } = {
      role: text(ax.nodes[0]?.role?.value) || facts.tag,
      name: text(ax.nodes[0]?.name?.value),
      origin: facts.origin,
      field:
        classify(facts) ??
        (await underFrame(tabId, target, facts)) ??
        // Focus sits in a frame Praex cannot read: keys and typing there are refused.
        (req.params.ref === undefined && typeof req.params.x !== "number" && facts.inspectable === false ? "frame" : null),
    }
    if (facts.submitName) out.submitName = facts.submitName
    return out
  })
}

// ---------------------------------------------------------------- click

export const click = async (req: Request) => {
  const { s, tabId } = owned(req)
  const { ref, button, double } = req.params
  const right = button === "right"
  return act(req, async () => {
    let x: number
    let y: number
    let target: Target | undefined
    if (ref !== undefined) {
      target = await refTarget(s, tabId, ref)
      await checked(tabId, target, { ref: true })
      try {
        await cdp(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: target.backendNodeId })
      } catch (error) {
        if ((error as { code?: string }).code === "tab_closed") throw error
        throw stale()
      }
      const quad = await cdp<{ quads: number[][] }>(tabId, "DOM.getContentQuads", { backendNodeId: target.backendNodeId }).then(
        (r) => r.quads.find((q) => q.length === 8 && Math.abs(q[2] - q[0]) + Math.abs(q[5] - q[1]) > 0),
        (error) => {
          if ((error as { code?: string }).code === "tab_closed") throw error
          return undefined
        },
      )
      if (!quad) throw fail("failed", "That element has no visible area, so it cannot be clicked. Scroll to it or read the page again.")
      x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4
      y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4
    } else if (typeof req.params.x === "number" && typeof req.params.y === "number") {
      x = req.params.x
      y = req.params.y
    } else throw fail("failed", "Give a ref, or x and y.")
    // Judge the element that will really get the click, whatever the ref said: before the pointer moves there, so a
    // refused field, a covering element or a frame on another site does not even see it pass, and again after, because
    // hovering can put something else on top. The frame under the point must still be on the site the question named.
    const aim = async () => {
      const hit = await pointTarget(tabId, x, y)
      const facts = await checked(tabId, hit, { ref: false })
      if (target && !(await lands(tabId, target, hit))) throw fail("failed", COVERED)
      inAskedSite(req, facts)
    }
    const name = right ? "right" : "left"
    const mask = right ? 2 : 1
    const mouse = (type: string, clickCount: number, buttons: number) =>
      cdp(tabId, "Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : name, buttons, clickCount })
    await aim()
    onSiteNow(req, tabId)
    await mouse("mouseMoved", 0, 0)
    await aim()
    onSiteNow(req, tabId)
    await mouse("mousePressed", 1, mask)
    await mouse("mouseReleased", 1, 0)
    if (double === true) {
      // The first click is the likeliest thing to move the frame under the point: judge it again.
      await aim()
      onSiteNow(req, tabId)
      await mouse("mousePressed", 2, mask)
      await mouse("mouseReleased", 2, 0)
    }
  })
}

// ---------------------------------------------------------------- keys

async function press(tabId: number, combo: Combo) {
  const send = (type: string, def: { key: string; code: string; vk: number }, extra: object = {}) =>
    cdp(tabId, "Input.dispatchKeyEvent", { type, modifiers: combo.modifiers, key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, ...extra })
  let held = 0
  for (const m of combo.mods) {
    held |= m.bit
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: held, key: m.key, code: m.code, windowsVirtualKeyCode: m.vk })
  }
  const { def } = combo
  await send(def.text === undefined ? "rawKeyDown" : "keyDown", def, {
    ...(def.text === undefined ? {} : { text: def.text, unmodifiedText: def.text }),
    ...(combo.commands ? { commands: combo.commands } : {}),
  })
  await send("keyUp", def)
  for (const m of [...combo.mods].reverse()) {
    held &= ~m.bit
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", modifiers: held, key: m.key, code: m.code, windowsVirtualKeyCode: m.vk })
  }
}

export const key = async (req: Request) => {
  const { tabId } = owned(req)
  const combos = parseKeys(req.params.keys)
  await attach(tabId)
  const open = state(tabId).dialog
  if (open) {
    const only = combos.length === 1 ? combos[0].def.key : ""
    // A dialog the agent may not see is not answered either: dialogOpen then gives the moved answer.
    if (!visible(tabId, open) || (only !== "Enter" && only !== "Escape")) throw dialogOpen(tabId, open)
    return act(
      req,
      async (_id, t) => {
        if (t.dialog && !visible(tabId, t.dialog)) throw siteChanged()
        await cdp(tabId, "Page.handleJavaScriptDialog", { accept: only === "Enter", promptText: open.defaultPrompt })
        for (let i = 0; i < 40 && t.dialog; i++) await sleep(50)
      },
      true,
    )
  }
  return act(req, async () => {
    // Every combo may move focus (Tab) or type into it, so each one is judged on where focus is right now.
    for (const combo of combos) {
      const focused = await focusedTarget(tabId)
      if (focused) inAskedSite(req, await checked(tabId, focused, { ref: false, typing: true }))
      onSiteNow(req, tabId)
      await press(tabId, combo)
    }
  })
}

// ---------------------------------------------------------------- type

export const type = async (req: Request) => {
  const { s, tabId } = owned(req)
  const { ref, text, clear, submit } = req.params
  if (typeof text !== "string") throw fail("failed", "Give the text to type.")
  return act(req, async () => {
    const target = await refTarget(s, tabId, ref)
    const facts = await checked(tabId, target, { ref: true, typing: true })
    inAskedSite(req, facts)
    if (!facts.editable) throw fail("failed", "That element does not take text. Click it, or use the key tool.")
    onSiteNow(req, tabId)
    try {
      await cdp(tabId, "DOM.focus", { backendNodeId: target.backendNodeId })
    } catch (error) {
      if ((error as { code?: string }).code === "tab_closed") throw error
      throw fail("failed", "That element cannot be focused, so it cannot take text.")
    }
    // Each step sends input of its own, so each one checks again.
    if (clear === true) {
      onSiteNow(req, tabId)
      await press(tabId, parseCombo("Control+A"))
      onSiteNow(req, tabId)
      await press(tabId, parseCombo("Backspace"))
    }
    if (text) {
      onSiteNow(req, tabId)
      await cdp(tabId, "Input.insertText", { text })
    }
    if (submit === true) {
      onSiteNow(req, tabId)
      await press(tabId, parseCombo("Enter"))
    }
  })
}
