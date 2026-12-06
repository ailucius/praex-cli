export type SessionState = {
  /** The praex session title, sent by the client on the session's first call. */
  title?: string
  /** When the session last made a call, so the popup can default to the most recent one. */
  touched: number
  tabs: Set<number>
  groupId?: number
  origins: Set<string>
  /** The tab the agent last selected or opened. */
  selected?: number
  /** Tabs the user handed over from the popup. While no call of the session runs, the user drives them. */
  shared: Set<number>
  /** Per tab: every ref id handed out on the tab's current page, to its backendDOMNodeId. */
  refs: Map<number, Map<string, number>>
}

/**
 * Per tab: the number of the document its refs belong to. It goes up on every main-frame navigation and every time the
 * debugger attaches to or detaches from the tab (while detached, nothing reports what the tab did). A ref is
 * `e<number>-<backendDOMNodeId>`, so a ref from an earlier document never equals one of a later document, even when a
 * new renderer numbers its nodes from the start again. Kept in session storage, so a restarted worker goes on counting.
 */
const pages = new Map<number, number>()
export const pageOf = (tabId: number) => pages.get(tabId) ?? 0

const savePages = () => void chrome.storage.session.set({ docs: Object.fromEntries(pages) }).catch(() => {})

/** A new document in the tab, or the debugger came or went: every ref from before it is stale. */
export function newPage(tabId: number) {
  pages.set(tabId, pageOf(tabId) + 1)
  for (const s of sessions.values()) s.refs.delete(tabId)
  savePages()
}

/** The tab is gone: its number is not needed again (Chrome does not reuse tab ids). */
export function dropPage(tabId: number) {
  if (pages.delete(tabId)) savePages()
}

/** The number of the document a ref was read from. Undefined for anything that is not a ref. */
export function refDoc(ref: unknown): number | undefined {
  const parts = typeof ref === "string" ? /^e(\d+)-\d+$/.exec(ref) : null
  return parts ? Number(parts[1]) : undefined
}

/** The node a ref names on the tab's current document. A ref of another document answers nothing, without a lookup. */
export function refNode(s: SessionState, tabId: number, ref: unknown): number | undefined {
  if (refDoc(ref) !== pageOf(tabId)) return undefined
  return s.refs.get(tabId)?.get(ref as string)
}

/** Adds a read's refs to the tab's map. A ref names one node for that node's life, so earlier refs stay valid. */
export function keepRefs(s: SessionState, tabId: number, refs: Map<string, number>, page: number) {
  if (pageOf(tabId) !== page || !s.tabs.has(tabId)) return
  const known = s.refs.get(tabId) ?? new Map<string, number>()
  for (const [ref, id] of refs) known.set(ref, id)
  s.refs.set(tabId, known)
}

/** Per praex session state, keyed by session id. Dropped when the host reports the session is gone. */
export const sessions = new Map<string, SessionState>()

export function session(id: string): SessionState {
  let s = sessions.get(id)
  if (!s) {
    s = { touched: Date.now(), tabs: new Set(), origins: new Set(), refs: new Map(), shared: new Set() }
    sessions.set(id, s)
  }
  return s
}

/** The user pressed stop. Kept in chrome.storage.local, so it holds across a restarted worker and a restarted browser. */
export const state = { stopped: false }

/** Session titles, kept in chrome.storage.session: the praex side sends a title once, so a restarted worker could not ask again. */
const titles: Record<string, string> = {}

export async function loadState(): Promise<void> {
  const [kept, saved] = await Promise.all([chrome.storage.local.get("stopped"), chrome.storage.session.get(["titles", "docs"])])
  state.stopped = kept.stopped === true
  const docs = saved.docs
  if (docs && typeof docs === "object")
    for (const [id, n] of Object.entries(docs)) if (typeof n === "number") pages.set(Number(id), Math.max(pageOf(Number(id)), n))
  const stored = saved.titles
  if (stored && typeof stored === "object") {
    for (const [id, title] of Object.entries(stored)) {
      if (typeof title !== "string") continue
      titles[id] = title
      session(id).title = title
    }
  }
}

export async function saveTitle(id: string, title: string): Promise<void> {
  session(id).title = title
  if (titles[id] === title) return
  titles[id] = title
  await chrome.storage.session.set({ titles })
}

export async function dropTitle(id: string): Promise<void> {
  if (!(id in titles)) return
  delete titles[id]
  await chrome.storage.session.set({ titles })
}

export async function setStopped(value: boolean): Promise<void> {
  state.stopped = value
  await chrome.storage.local.set({ stopped: value })
}
