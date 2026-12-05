// Stage 2 item 13 (5 Dec): sessions another Praex process runs (a terminal, or a second server), as the
// desktop server reports them in its `live.updated` event (packages/opencode/src/session/live.ts). Only
// counts arrive: how many requests wait, and whether the session is working. The requests themselves
// stay in the process that runs the session, so they are answered there.

export type LiveClient = "terminal" | "server"

export type LiveEntry = {
  sessionID: string
  directory: string
  status: "busy" | "retry" | "idle"
  permission: number
  question: number
  pid: number
  client: LiveClient
}

export const LIVE_EVENT = "live.updated"

const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0)

/** The event's sessions, keeping only well-formed entries. */
export function parseLive(properties: unknown): LiveEntry[] {
  const list = (properties as { sessions?: unknown } | undefined)?.sessions
  if (!Array.isArray(list)) return []
  const out: LiveEntry[] = []
  for (const item of list as Record<string, unknown>[]) {
    if (!item || typeof item.sessionID !== "string" || !item.sessionID) continue
    if (typeof item.directory !== "string" || !item.directory) continue
    const status = item.status === "busy" || item.status === "retry" ? item.status : "idle"
    out.push({
      sessionID: item.sessionID,
      directory: item.directory,
      status,
      permission: count(item.permission),
      question: count(item.question),
      pid: typeof item.pid === "number" ? item.pid : 0,
      client: item.client === "server" ? "server" : "terminal",
    })
  }
  return out
}

export const liveWaiting = (entry: LiveEntry | undefined) => !!entry && entry.permission + entry.question > 0

export const liveWorking = (entry: LiveEntry | undefined) =>
  !!entry && (entry.status === "busy" || entry.status === "retry")

/** A question is shown before a permission request, as for the desktop's own sessions. */
export const liveKind = (entry: LiveEntry): "question" | "permission" =>
  entry.question > 0 ? "question" : "permission"
