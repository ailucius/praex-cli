// 29 Nov (workspace trust): what the desktop app needs from GET /config/trust. The server leaves out a project's
// own plugins, MCP servers, tools, shell commands and permission rules until its canonical root is trusted; the
// app shows one notice per undecided root with Trust this folder or Keep restricted.

export type WorkspaceTrustItem = { kind: string; text: string; source: string }
export type WorkspaceTrust = {
  root: string
  status: "none" | "trusted" | "restricted"
  decided: boolean
  forced: boolean
  items: WorkspaceTrustItem[]
}

export function shouldAsk(trust: WorkspaceTrust | undefined): trust is WorkspaceTrust {
  return !!trust && trust.status === "restricted" && !trust.decided && trust.items.length > 0
}

/** One line per item, without repeats, at most `max` plus a count of the rest. */
export function noticeLines(items: WorkspaceTrustItem[], max = 8) {
  const unique = Array.from(new Set(items.map((item) => item.text)))
  if (unique.length <= max) return unique
  return [...unique.slice(0, max), `and ${unique.length - max} more`]
}

export function isWorkspaceTrust(value: unknown): value is WorkspaceTrust {
  if (!value || typeof value !== "object") return false
  const v = value as Partial<WorkspaceTrust>
  return typeof v.root === "string" && typeof v.status === "string" && Array.isArray(v.items)
}

/** Roots already asked about in this run, so moving between sessions does not ask again. */
const asked = new Set<string>()
export function markAsked(key: string) {
  if (asked.has(key)) return false
  asked.add(key)
  return true
}
