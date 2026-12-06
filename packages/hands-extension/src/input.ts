import type { Request } from "../../opencode/src/hands/protocol"
import { classifyField, type FieldFacts, type FieldKind } from "./fields"
import { format } from "./snapshot"
import { attach, cdp, fail, fullTree, info, onAttach, owned, SETTLE_MS } from "./tabs"
import { sessions, type SessionState } from "./state"

/** Action follow-up read cap, in characters (about 3,000 tokens). */
export const ACTION_CAP = 12_000
const FILE_PICKER = "A file picker opened. Ask the user to choose the file."
const QUIET_MS = 150

type Dialog = { type: string; message: string; defaultPrompt?: string }
type Action = { text?: string; next?: number; dialog?: { type: string; message: string } }

/** What the page-side function reports about one element. */
type Facts = FieldFacts & { connected: boolean; origin: string; editable: boolean; submitName?: string }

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

/** A main-frame navigation makes every ref from before it stale. */
function clearRefs(tabId: number) {
  for (const s of sessions.values()) if (s.tabs.has(tabId)) s.refs.delete(tabId)
}

export function onEvent(tabId: number, method: string, params: Record<string, any>) {
  const t = state(tabId)
  if (method === "Page.javascriptDialogOpening") {
    t.dialog = { type: String(params.type), message: String(params.message ?? ""), defaultPrompt: params.defaultPrompt }
    for (const wake of [...t.onDialog]) wake()
  } else if (method === "Page.javascriptDialogClosed") t.dialog = undefined
  else if (method === "Page.fileChooserOpened") t.chooser = true
  else if (method === "Page.frameNavigated" && !params.frame?.parentId) clearRefs(tabId)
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

const dialogOpen = (d: Dialog) =>
  fail("failed", `A ${d.type} dialog is open: ${JSON.stringify(d.message)}. Answer it with the key tool: Enter accepts, Escape dismisses.`)

/**
 * Settle signal: the page is quiet when no tab load is running, no document, XHR or fetch request is in flight, and nothing
 * started for QUIET_MS; then two animation frames let the page paint what the action changed. Never longer than SETTLE_MS
 * counted from `started`.
 */
async function settle(tabId: number, t: TabInput, started: number) {
  const deadline = started + SETTLE_MS
  await sleep(QUIET_MS)
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined)
    if (!tab) return
    const quiet = tab.status !== "loading" && (t.net?.open.size ?? 0) === 0 && Date.now() - (t.net?.last ?? 0) >= QUIET_MS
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

async function followUp(s: SessionState, tabId: number): Promise<{ text: string; next?: number }> {
  const [nodes, { url, title }] = await Promise.all([fullTree(tabId), info(tabId)])
  const snap = format(nodes, { url, title, max: ACTION_CAP })
  s.refs.set(tabId, snap.refs)
  return snap.next === undefined ? { text: snap.text } : { text: snap.text, next: snap.next }
}

/**
 * Runs one action: `work`, then settle, then the follow-up read. A dialog that opens first ends the wait early, because a
 * confirm blocks the page inside the click; a closed tab ends it with tab_closed.
 */
async function act(req: Request, work: (tabId: number, t: TabInput) => Promise<void>, answering = false): Promise<Action> {
  const { s, tabId } = owned(req)
  await attach(tabId)
  const t = state(tabId)
  if (t.dialog && !answering) throw dialogOpen(t.dialog)
  const epoch = ++t.epoch
  t.chooser = false
  const started = Date.now()
  const watch = watchGone(tabId)
  let wake!: () => void
  const dialogOpened = new Promise<"dialog">((r) => (wake = () => r("dialog")))
  t.onDialog.add(wake)
  const body = (async () => {
    try {
      // Answering a dialog comes first: the page is blocked until then.
      if (answering) await work(tabId, t)
      await chrome.debugger.sendCommand({ tabId }, "Network.enable")
      t.net = { open: new Set(), last: 0 }
      if (!answering) await work(tabId, t)
      await settle(tabId, t, started)
      if (t.epoch !== epoch) return undefined
      return await followUp(s, tabId)
    } finally {
      if (t.epoch === epoch) {
        t.net = undefined
        await chrome.debugger.sendCommand({ tabId }, "Network.disable").catch(() => {})
      }
    }
  })()
  body.catch(() => {}) // when a dialog wins the race, the rest of the action may still fail later
  try {
    const first = await Promise.race([body, dialogOpened, watch.promise])
    if (first === "dialog") return { dialog: { type: t.dialog!.type, message: t.dialog!.message } }
    const note = t.chooser ? `${FILE_PICKER}\n` : ""
    return { ...first, text: `${note}${first?.text ?? ""}` }
  } finally {
    t.onDialog.delete(wake)
    watch.stop()
  }
}

// ---------------------------------------------------------------- elements

const stale = () => fail("stale_ref", "The page changed. Read it again.")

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
  // A click on a frame lands in the frame's own document, so its origin is the frame's, not the page's.
  let frameOrigin
  if (frame) { try { frameOrigin = new URL(el.src).origin } catch {} }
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
    frameUrl: frame ? el.src : doc.location ? doc.location.href : undefined,
    connected: el.isConnected, origin: frameOrigin || (doc.location ? doc.location.origin : ""),
    editable: el.isContentEditable || textual, submitName,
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

type Target = { objectId: string; backendNodeId?: number }

const asStale = (error: unknown) => {
  if ((error as { code?: string }).code === "tab_closed") return error
  return stale()
}

async function refTarget(s: SessionState, tabId: number, ref: unknown): Promise<Target> {
  const backendNodeId = typeof ref === "string" ? s.refs.get(tabId)?.get(ref) : undefined
  if (backendNodeId === undefined) throw stale()
  try {
    const { object } = await cdp<{ object: { objectId?: string } }>(tabId, "DOM.resolveNode", { backendNodeId })
    if (!object.objectId) throw stale()
    return { objectId: object.objectId, backendNodeId }
  } catch (error) {
    throw asStale(error)
  }
}

async function pointTarget(tabId: number, x: number, y: number): Promise<Target> {
  let hit: { backendNodeId: number }
  try {
    hit = await cdp(tabId, "DOM.getNodeForLocation", { x: Math.round(x), y: Math.round(y) })
  } catch (error) {
    if ((error as { code?: string }).code === "tab_closed") throw error
    throw fail("failed", "There is nothing at that point on the page.")
  }
  const { object } = await cdp<{ object: { objectId?: string } }>(tabId, "DOM.resolveNode", { backendNodeId: hit.backendNodeId })
  return { objectId: object.objectId!, backendNodeId: hit.backendNodeId }
}

async function focusedTarget(tabId: number): Promise<Target | undefined> {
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

async function factsOf(tabId: number, target: Target): Promise<Facts> {
  const r = await cdp<{ result: { value: Facts } }>(tabId, "Runtime.callFunctionOn", {
    objectId: target.objectId,
    functionDeclaration: FACTS,
    returnByValue: true,
  })
  return r.result.value
}

/** Facts of a ref target, checked: a detached element is stale, a refused field throws. */
async function checked(tabId: number, target: Target, ref: boolean): Promise<Facts> {
  const facts = await factsOf(tabId, target)
  if (ref && !facts.connected) throw stale()
  if (classifyField(facts)) throw fail("refused_field", "That is a password, card or CAPTCHA field. Praex never fills those. Ask the user to do this step.")
  return facts
}

export const inspect = async (req: Request) => {
  const { s, tabId } = owned(req)
  const target = await targetOf(s, tabId, req.params, true)
  if (!target) return { role: "none", name: "", origin: "", field: null }
  const facts = await factsOf(tabId, target)
  if (req.params.ref !== undefined && !facts.connected) throw stale()
  const ax = await cdp<{ nodes: { role?: { value?: unknown }; name?: { value?: unknown } }[] }>(tabId, "Accessibility.getPartialAXTree", {
    objectId: target.objectId,
    fetchRelatives: false,
  }).catch(() => ({ nodes: [] }))
  const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "")
  const field: FieldKind | null = classifyField(facts)
  const out: { role: string; name: string; origin: string; field: FieldKind | null; submitName?: string } = {
    role: text(ax.nodes[0]?.role?.value) || facts.tag,
    name: text(ax.nodes[0]?.name?.value),
    origin: facts.origin,
    field,
  }
  if (facts.submitName) out.submitName = facts.submitName
  return out
}

// ---------------------------------------------------------------- click

export const click = async (req: Request) => {
  const { s, tabId } = owned(req)
  const { ref, button, double } = req.params
  const right = button === "right"
  return act(req, async () => {
    let x: number
    let y: number
    if (ref !== undefined) {
      const target = await refTarget(s, tabId, ref)
      await checked(tabId, target, true)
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
    // Judge the element that will really get the click, whatever the ref said.
    await checked(tabId, await pointTarget(tabId, x, y), false)
    const name = right ? "right" : "left"
    const mask = right ? 2 : 1
    const mouse = (type: string, clickCount: number, buttons: number) =>
      cdp(tabId, "Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : name, buttons, clickCount })
    await mouse("mouseMoved", 0, 0)
    await mouse("mousePressed", 1, mask)
    await mouse("mouseReleased", 1, 0)
    if (double === true) {
      await mouse("mousePressed", 2, mask)
      await mouse("mouseReleased", 2, 0)
    }
  })
}

// ---------------------------------------------------------------- keys

const MODIFIERS: Record<string, { bit: number; key: string; code: string; vk: number }> = {
  alt: { bit: 1, key: "Alt", code: "AltLeft", vk: 18 },
  option: { bit: 1, key: "Alt", code: "AltLeft", vk: 18 },
  control: { bit: 2, key: "Control", code: "ControlLeft", vk: 17 },
  ctrl: { bit: 2, key: "Control", code: "ControlLeft", vk: 17 },
  meta: { bit: 4, key: "Meta", code: "MetaLeft", vk: 91 },
  cmd: { bit: 4, key: "Meta", code: "MetaLeft", vk: 91 },
  command: { bit: 4, key: "Meta", code: "MetaLeft", vk: 91 },
  shift: { bit: 8, key: "Shift", code: "ShiftLeft", vk: 16 },
}

type KeyDef = { key: string; code: string; vk: number; text?: string }
const NAMED: Record<string, KeyDef> = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
}

/** Editing commands a shortcut needs, since a synthetic key event alone does not run them. */
const COMMANDS: Record<string, string> = { a: "selectAll", c: "copy", x: "cut", v: "paste", z: "undo" }

type Combo = { mods: (typeof MODIFIERS)[string][]; def: KeyDef; modifiers: number; commands?: string[] }

/** "Control+A" is modifiers and a key; a trailing "+" or "++" means the plus key itself. */
function splitCombo(combo: string): { names: string[]; last: string } {
  if (combo === "+") return { names: [], last: "+" }
  if (combo.endsWith("++")) return { names: combo.slice(0, -2).split("+").filter(Boolean), last: "+" }
  const i = combo.lastIndexOf("+")
  return i > 0 ? { names: combo.slice(0, i).split("+"), last: combo.slice(i + 1) } : { names: [], last: combo }
}

function parseCombo(combo: string): Combo {
  const { names, last } = splitCombo(combo)
  const mods = names.map((n) => {
    const m = MODIFIERS[n.toLowerCase()]
    if (!m) throw fail("failed", `Unknown key modifier ${JSON.stringify(n)}.`)
    return m
  })
  const named = NAMED[last.toLowerCase()]
  let def = named
  if (!def) {
    if ([...last].length !== 1) throw fail("failed", `Unknown key ${JSON.stringify(last)}.`)
    const upper = last.toUpperCase()
    const letter = /^[a-z]$/i.test(last)
    const digit = /^[0-9]$/.test(last)
    def = { key: last, code: letter ? `Key${upper}` : digit ? `Digit${last}` : "", vk: letter || digit ? upper.charCodeAt(0) : 0, text: last }
  }
  const modifiers = mods.reduce((n, m) => n | m.bit, 0)
  const shortcut = mods.some((m) => m.bit !== 8)
  const commands = shortcut && COMMANDS[last.toLowerCase()] ? [COMMANDS[last.toLowerCase()]] : undefined
  return { mods, def: shortcut ? { ...def, text: undefined } : def, modifiers, commands }
}

const parseKeys = (keys: unknown): Combo[] => {
  if (typeof keys !== "string" || !keys.trim()) throw fail("failed", "Give the keys to press, such as Enter or Control+A.")
  return keys.trim().split(/\s+/).map(parseCombo)
}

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
    if (only !== "Enter" && only !== "Escape") throw dialogOpen(open)
    return act(
      req,
      async (_id, t) => {
        await cdp(tabId, "Page.handleJavaScriptDialog", { accept: only === "Enter", promptText: open.defaultPrompt })
        for (let i = 0; i < 40 && t.dialog; i++) await sleep(50)
      },
      true,
    )
  }
  return act(req, async () => {
    const focused = await focusedTarget(tabId)
    if (focused) await checked(tabId, focused, false)
    for (const combo of combos) await press(tabId, combo)
  })
}

// ---------------------------------------------------------------- type

export const type = async (req: Request) => {
  const { s, tabId } = owned(req)
  const { ref, text, clear, submit } = req.params
  if (typeof text !== "string") throw fail("failed", "Give the text to type.")
  return act(req, async () => {
    const target = await refTarget(s, tabId, ref)
    const facts = await checked(tabId, target, true)
    if (!facts.editable) throw fail("failed", "That element does not take text. Click it, or use the key tool.")
    try {
      await cdp(tabId, "DOM.focus", { backendNodeId: target.backendNodeId })
    } catch (error) {
      if ((error as { code?: string }).code === "tab_closed") throw error
      throw fail("failed", "That element cannot be focused, so it cannot take text.")
    }
    if (clear === true) {
      await press(tabId, parseCombo("Control+A"))
      await press(tabId, parseCombo("Backspace"))
    }
    if (text) await cdp(tabId, "Input.insertText", { text })
    if (submit === true) await press(tabId, parseCombo("Enter"))
  })
}
