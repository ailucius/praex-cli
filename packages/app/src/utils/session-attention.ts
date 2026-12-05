import type { PermissionRequest, QuestionRequest, Session, SessionStatus } from "@opencode-ai/sdk/v2/client"
import { liveKind, liveWaiting, type LiveClient, type LiveEntry } from "./session-live"

// 5 Dec: the desktop home ("Pick up where you left off") and the rail ("Needs you") read the same
// facts the session view already shows: a pending question or permission request, an unseen finished
// turn or error (the notification index), a running turn (session_status) and the last update time.
// Nothing here is stored; every call reads the live stores. "unreviewed" (a turn changed files and nobody
// kept or undid it) comes from the device-local review record (utils/session-review.ts) and is shown on the
// home only, not in "Needs you".

export type AttentionKind = "question" | "permission" | "error" | "finished" | "unreviewed" | "working" | "recent"

/** One folder's live store, as the server sync keeps it. */
export type AttentionDirectory = {
  directory: string
  session: Session[]
  permission: Record<string, PermissionRequest[] | undefined>
  question: Record<string, QuestionRequest[] | undefined>
  status: Record<string, SessionStatus | undefined>
}

export type AttentionItem = {
  directory: string
  session: Session
  kind: AttentionKind
  /** Set when another process runs the session (item 13): its requests are answered there. */
  client?: LiveClient
}

export type Unseen = (sessionID: string) => { count: number; error: boolean }

/** Whether a session has changes nobody kept or undid. */
export type Unreviewed = (session: Session) => boolean

/** A session counts as recently active for a day after its last update. */
export const RECENT_MS = 24 * 60 * 60 * 1000

const RANK: Record<AttentionKind, number> = {
  question: 0,
  permission: 1,
  error: 2,
  finished: 3,
  unreviewed: 4,
  working: 5,
  recent: 6,
}

const updated = (session: Session) => session.time.updated ?? session.time.created

const visibleRoot = (session: Session) => !session.parentID && !session.time.archived

/**
 * The root session a request belongs to: a subagent's request is keyed by its own session, so walk the
 * parent chain as far as the store knows it. A session the store does not hold gives undefined.
 */
export function rootSession(sessionID: string, byID: Map<string, Session>) {
  let current = byID.get(sessionID)
  const seen = new Set<string>()
  while (current?.parentID && !seen.has(current.id)) {
    seen.add(current.id)
    const parent = byID.get(current.parentID)
    if (!parent) break
    current = parent
  }
  return current
}

function pending<T>(request: Record<string, T[] | undefined>) {
  return Object.entries(request).flatMap(([sessionID, list]) => (list && list.length > 0 ? [sessionID] : []))
}

/** Root sessions waiting on the person: a pending question (first) or permission request. */
export function waitingSessions(directories: AttentionDirectory[]): AttentionItem[] {
  const items = new Map<string, AttentionItem>()
  for (const dir of directories) {
    const byID = new Map(dir.session.map((session) => [session.id, session]))
    const add = (sessionID: string, kind: "question" | "permission") => {
      const root = rootSession(sessionID, byID)
      if (!root || root.parentID || root.time.archived) return
      const key = `${dir.directory}\u0000${root.id}`
      const prev = items.get(key)
      if (prev && RANK[prev.kind] <= RANK[kind]) return
      items.set(key, { directory: dir.directory, session: root, kind })
    }
    pending(dir.question).forEach((id) => add(id, "question"))
    pending(dir.permission).forEach((id) => add(id, "permission"))
  }
  return [...items.values()].sort(byRankThenTime)
}

/**
 * Root sessions in one folder that wait on the person, a subagent's request counting for its root: the
 * waiting dot on the sidebar rows. Cheap when nothing waits, which is nearly always.
 */
export function waitingRoots(dir: Pick<AttentionDirectory, "session" | "permission" | "question">) {
  const ids = [...pending(dir.question), ...pending(dir.permission)]
  const roots = new Set<string>()
  if (ids.length === 0) return roots
  const byID = new Map(dir.session.map((session) => [session.id, session]))
  for (const id of ids) {
    const root = rootSession(id, byID)
    roots.add(root && !root.parentID ? root.id : id)
  }
  return roots
}

/**
 * "Needs you" with the sessions another process runs added: a terminal session waiting on a question or a
 * permission request. A session this window already lists keeps its own entry; one whose details have not
 * loaded yet, a subagent and an archived session are left out.
 */
export function withElsewhere(
  items: AttentionItem[],
  entries: readonly LiveEntry[],
  info: (sessionID: string) => Session | undefined,
): AttentionItem[] {
  const out = new Map(items.map((item) => [item.session.id, item]))
  for (const entry of entries) {
    if (!liveWaiting(entry) || out.has(entry.sessionID)) continue
    const session = info(entry.sessionID)
    if (!session || !visibleRoot(session)) continue
    out.set(entry.sessionID, { directory: session.directory, session, kind: liveKind(entry), client: entry.client })
  }
  return [...out.values()].sort(byRankThenTime)
}

function byRankThenTime(a: AttentionItem, b: AttentionItem) {
  return RANK[a.kind] - RANK[b.kind] || updated(b.session) - updated(a.session)
}

/**
 * Sessions worth showing under "Pick up where you left off": waiting ones first, then an unseen error,
 * an unseen finished turn, changes not reviewed, a running turn, and anything updated in the last day.
 */
export function pickUpSessions(input: {
  directories: AttentionDirectory[]
  unseen: Unseen
  unreviewed?: Unreviewed
  now: number
  limit?: number
}): AttentionItem[] {
  const waiting = new Map(waitingSessions(input.directories).map((item) => [item.session.id, item]))
  const items = new Map<string, AttentionItem>()
  for (const item of waiting.values()) items.set(item.session.id, item)
  for (const dir of input.directories) {
    for (const session of dir.session) {
      if (!visibleRoot(session) || items.has(session.id)) continue
      const kind = otherKind(session, dir, input.unseen, input.now, input.unreviewed)
      if (kind) items.set(session.id, { directory: dir.directory, session, kind })
    }
  }
  return [...items.values()].sort(byRankThenTime).slice(0, input.limit ?? 4)
}

function otherKind(
  session: Session,
  dir: AttentionDirectory,
  unseen: Unseen,
  now: number,
  unreviewed?: Unreviewed,
): AttentionKind | undefined {
  const seen = unseen(session.id)
  if (seen.error) return "error"
  if (seen.count > 0) return "finished"
  const status = dir.status[session.id]?.type
  if (status === "busy" || status === "retry") return "working"
  if (unreviewed?.(session)) return "unreviewed"
  if (now - updated(session) <= RECENT_MS) return "recent"
  return undefined
}
