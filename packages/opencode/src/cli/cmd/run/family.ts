// 10 Dec: a non-interactive `praex run` answers permission asks for its own session, and also for every subagent
// session started under it (a subagent keeps its own asks: external_directory, .env reads, the destructive guard).
// Unanswered, such an ask waits forever and a scheduled run sat until its time limit. Session events name each new
// session's parent, so the run's family is the root plus every session whose parent is already in it.
export type SessionEvent = { type: string; properties?: unknown }

export function sessionFamily(root: string) {
  const ids = new Set([root])
  return {
    has: (id: string) => ids.has(id),
    /** Adds the session of a session.created or session.updated event when its parent is in the family. */
    observe(event: SessionEvent) {
      if (event.type !== "session.created" && event.type !== "session.updated") return
      const info = (event.properties as { info?: { id?: unknown; parentID?: unknown } } | undefined)?.info
      if (typeof info?.id === "string" && typeof info.parentID === "string" && ids.has(info.parentID)) ids.add(info.id)
    },
  }
}
