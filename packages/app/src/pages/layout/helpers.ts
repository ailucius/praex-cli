import { getFilename } from "@opencode-ai/core/util/path"
import { type Session } from "@opencode-ai/sdk/v2/client"
import { pathKey } from "@/utils/path-key"
import { folderTag } from "@/utils/session-folder"
import type { ServerConnection } from "@/context/server"

type SessionStore = {
  session?: Session[]
  path: { directory: string }
}

function sortSessions(now: number) {
  const oneMinuteAgo = now - 60 * 1000
  return (a: Session, b: Session) => {
    const aUpdated = a.time.updated ?? a.time.created
    const bUpdated = b.time.updated ?? b.time.created
    const aRecent = aUpdated > oneMinuteAgo
    const bRecent = bUpdated > oneMinuteAgo
    if (aRecent && bRecent) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    if (aRecent && !bRecent) return -1
    if (!aRecent && bRecent) return 1
    return bUpdated - aUpdated
  }
}

const isRootVisibleSession = (session: Session, directory: string) =>
  pathKey(session.directory) === pathKey(directory) && !session.parentID && !session.time?.archived

export const roots = (store: SessionStore) =>
  (store.session ?? []).filter((session) => isRootVisibleSession(session, store.path.directory))

export const sortedRootSessions = (store: SessionStore, now: number) => roots(store).sort(sortSessions(now))

export const latestRootSession = (stores: SessionStore[], now: number) =>
  stores.flatMap(roots).sort(sortSessions(now))[0]

/**
 * The folders the sidebar's Recent list reads: home, the old chat folder, then each open project and its
 * worktrees (sandboxes), each once. Pass projects already filtered by projectFolders.
 */
export function recentFolders(input: {
  home?: string
  chat?: string
  projects: readonly { worktree: string; sandboxes?: string[] }[]
}) {
  const seen = new Set<string>()
  const all = [input.home, input.chat, ...input.projects.flatMap((p) => [p.worktree, ...(p.sandboxes ?? [])])]
  return all.filter((dir): dir is string => {
    if (!dir || seen.has(pathKey(dir))) return false
    seen.add(pathKey(dir))
    return true
  })
}

/**
 * Which folders the Recent list fetches. `first`: folders not loaded yet and not loading, which includes a
 * folder whose earlier load failed (it is only marked loaded on success). `more` (Show more): loaded folders
 * that may hold more sessions than are loaded; the others are not fetched again.
 */
export function recentLoads(input: {
  folders: readonly string[]
  loaded: ReadonlySet<string>
  pending: ReadonlySet<string>
  hasMore: (dir: string) => boolean
}) {
  const idle = input.folders.filter((dir) => !input.pending.has(dir))
  return {
    first: idle.filter((dir) => !input.loaded.has(dir)),
    more: idle.filter((dir) => input.loaded.has(dir) && input.hasMore(dir)),
  }
}

/**
 * 15 Dec: the sidebar's one Recent list. Root sessions from every folder given (home, the old chat folder,
 * the open projects), newest first, each once, with the tag that says where it runs.
 */
export function recentRows(input: {
  stores: SessionStore[]
  now: number
  home?: string
  chat?: string
  projects: readonly { worktree: string; name?: string; sandboxes?: string[] }[]
}) {
  const seen = new Set<string>()
  return input.stores
    .flatMap(roots)
    .sort(sortSessions(input.now))
    .filter((session) => {
      if (seen.has(session.id)) return false
      seen.add(session.id)
      return true
    })
    .map((session) => ({
      session,
      tag: folderTag({ directory: session.directory, home: input.home, chat: input.chat, projects: input.projects }),
    }))
}

export function hasProjectPermissions<T>(
  request: Record<string, T[] | undefined> | undefined,
  include: (item: T) => boolean = () => true,
) {
  return Object.values(request ?? {}).some((list) => list?.some(include))
}

export const childSessionOnPath = (sessions: Session[] | undefined, rootID: string, activeID?: string) => {
  if (!activeID || activeID === rootID) return
  const map = new Map((sessions ?? []).map((session) => [session.id, session]))
  let id = activeID

  while (id) {
    const session = map.get(id)
    if (!session?.parentID) return
    if (session.parentID === rootID) return session
    id = session.parentID
  }
}

export const displayName = (project: { name?: string; worktree: string }) =>
  project.name || getFilename(project.worktree) || project.worktree

export type HomeProjectSelection = { server: ServerConnection.Key; directory?: string }

export function toggleHomeProjectSelection(
  current: HomeProjectSelection | undefined,
  server: ServerConnection.Key,
  directory: string,
): HomeProjectSelection {
  if (current?.server === server && current.directory === directory) return { server }
  return { server, directory }
}

export function closeHomeProject(
  selected: HomeProjectSelection | undefined,
  server: ServerConnection.Key,
  projects: { close: (directory: string) => void },
  directory: string,
) {
  projects.close(directory)
  if (selected?.server === server && selected.directory === directory) return { server }
  return selected
}

export function homeProjectNavigation(active: ServerConnection.Key, server: ServerConnection.Key, href: string) {
  if (active === server) return { href }
  return { server, href }
}

export function homeProjectDirectories(result: string | string[] | null) {
  if (!result) return []
  return Array.isArray(result) ? result : [result]
}

export function homeSessionServerStatus(active: boolean, status: () => { working: boolean; tint?: string }) {
  if (!active) return { working: false, tint: undefined }
  return status()
}

export function getProjectAvatarSource(id?: string, icon?: { color?: string; url?: string; override?: string }) {
  if (icon?.override) return icon.override
  if (icon?.color) return undefined
  return icon?.url
}

export function projectForSession<T extends { id?: string; worktree: string; sandboxes?: string[] }>(
  session: Session,
  projects: T[],
  byID: Map<string, T> = new Map(projects.flatMap((project) => (project.id ? [[project.id, project] as const] : []))),
) {
  const direct = byID.get(session.projectID)
  if (direct) return direct
  const directory = pathKey(session.directory)
  return projects.find(
    (project) =>
      pathKey(project.worktree) === directory || project.sandboxes?.some((sandbox) => pathKey(sandbox) === directory),
  )
}

export const errorMessage = (err: unknown, fallback: string) => {
  if (err && typeof err === "object" && "data" in err) {
    const data = (err as { data?: { message?: string } }).data
    if (data?.message) return data.message
  }
  if (err instanceof Error) return err.message
  return fallback
}

export const effectiveWorkspaceOrder = (local: string, dirs: string[], persisted?: string[]) => {
  const root = pathKey(local)
  const live = new Map<string, string>()

  for (const dir of dirs) {
    const key = pathKey(dir)
    if (key === root) continue
    if (!live.has(key)) live.set(key, dir)
  }

  if (!persisted?.length) return [local, ...live.values()]

  const result = [local]
  for (const dir of persisted) {
    const key = pathKey(dir)
    if (key === root) continue
    const match = live.get(key)
    if (!match) continue
    result.push(match)
    live.delete(key)
  }

  return [...result, ...live.values()]
}
