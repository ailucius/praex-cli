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

/** Per tab: bumped by every main-frame navigation. A read that straddles one keeps none of its refs. */
const pages = new Map<number, number>()
export const pageOf = (tabId: number) => pages.get(tabId) ?? 0

/** A new document in the tab: every ref from before it is stale (a new process may even reuse the same node ids). */
export function newPage(tabId: number) {
  pages.set(tabId, pageOf(tabId) + 1)
  for (const s of sessions.values()) s.refs.delete(tabId)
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
  const [kept, saved] = await Promise.all([chrome.storage.local.get("stopped"), chrome.storage.session.get("titles")])
  state.stopped = kept.stopped === true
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
