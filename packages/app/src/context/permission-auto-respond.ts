import { base64Encode } from "@opencode-ai/core/util/encode"

// 10-24 (audit C01): the server's destructive-action guard (packages/opencode/src/permission/guard.ts)
// asks before rm -rf outside the project, sudo, git push --force, a change to a file that runs code
// by itself (a git hook, even inside the project) and the like, but only for sessions that carry this
// rule. The TUI adds it in both modes; desktop sessions now get it when created.
export const GUARD_RULE = { permission: "destructive", pattern: "*", action: "ask" as const }

// A request the guard flagged carries its reason; auto-accept never answers it.
export function guardReason(permission: { metadata?: Record<string, unknown> }) {
  const reason = permission.metadata?.guard
  return typeof reason === "string" && reason ? reason : undefined
}

export function acceptKey(sessionID: string, directory?: string) {
  if (!directory) return sessionID
  return `${base64Encode(directory)}/${sessionID}`
}

export function directoryAcceptKey(directory: string) {
  return `${base64Encode(directory)}/*`
}

function accepted(autoAccept: Record<string, boolean>, sessionID: string, directory?: string) {
  const key = acceptKey(sessionID, directory)
  const directoryKey = directory ? directoryAcceptKey(directory) : undefined
  return autoAccept[key] ?? autoAccept[sessionID] ?? (directoryKey ? autoAccept[directoryKey] : undefined)
}

export function isDirectoryAutoAccepting(autoAccept: Record<string, boolean>, directory: string) {
  const key = directoryAcceptKey(directory)
  return autoAccept[key] ?? false
}

function sessionLineage(session: { id: string; parentID?: string }[], sessionID: string) {
  const parent = session.reduce((acc, item) => {
    if (item.parentID) acc.set(item.id, item.parentID)
    return acc
  }, new Map<string, string>())
  const seen = new Set([sessionID])
  const ids = [sessionID]

  for (const id of ids) {
    const parentID = parent.get(id)
    if (!parentID || seen.has(parentID)) continue
    seen.add(parentID)
    ids.push(parentID)
  }

  return ids
}

export function autoRespondsPermission(
  autoAccept: Record<string, boolean>,
  session: { id: string; parentID?: string }[],
  permission: { sessionID: string },
  directory?: string,
) {
  const value = sessionLineage(session, permission.sessionID)
    .map((id) => accepted(autoAccept, id, directory))
    .find((item): item is boolean => item !== undefined)
  return value ?? false
}
