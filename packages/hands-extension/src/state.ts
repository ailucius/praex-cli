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
  /** Per tab: ref id to backendDOMNodeId from the last read of that tab. */
  refs: Map<number, Map<string, number>>
}

/** Per praex session state, keyed by session id. Dropped when the host reports the session is gone. */
export const sessions = new Map<string, SessionState>()

export function session(id: string): SessionState {
  let s = sessions.get(id)
  if (!s) {
    s = { touched: Date.now(), tabs: new Set(), origins: new Set(), refs: new Map() }
    sessions.set(id, s)
  }
  return s
}

/** The user pressed stop. Kept in chrome.storage.session so a restarted worker still knows. */
export const state = { stopped: false }

/** Session titles, kept in chrome.storage.session too: the praex side sends a title once, so a restarted worker could not ask again. */
const titles: Record<string, string> = {}

export async function loadState(): Promise<void> {
  const saved = await chrome.storage.session.get(["stopped", "titles"])
  state.stopped = saved.stopped === true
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
  await chrome.storage.session.set({ stopped: value })
}
