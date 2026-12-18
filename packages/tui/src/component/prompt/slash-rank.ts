/** Slash commands in everyday order (the way Claude Code lists them), not alphabetical from /agents. */
export const SLASH_PRIORITY = [
  "/help",
  "/models",
  "/effort",
  "/mode",
  "/compact",
  "/diff",
  "/undo",
  "/new",
  "/sessions",
  "/keys",
  "/login",
  "/permissions",
  "/context",
  "/usage",
  "/pulse",
  "/copy",
  "/export",
  "/editor",
  "/fork",
  "/share",
  "/init",
  "/connectors",
  "/agents",
  "/browser",
  "/exit",
]

export function slashPriority(display: string) {
  const index = SLASH_PRIORITY.indexOf(display.trim())
  return index === -1 ? SLASH_PRIORITY.length : index
}

type SlashOption = { display: string; value?: string; aliases?: string[] }

/**
 * 15 Dec: typing "/mod" put /mode first and Enter ran it, because fuzzy scoring favours the shorter name.
 * Commands whose name or alias starts with what was typed now come first, in everyday order (/models before
 * /mode, then shorter names); every other match keeps its fuzzy place after them.
 */
export function rankSlashMatches<T extends SlashOption>(query: string, fuzzy: T[]): T[] {
  const q = query.trim().replace(/^\//, "").toLowerCase()
  if (!q) return fuzzy
  const name = (o: T) => (o.value ?? o.display).trim().replace(/^\//, "").toLowerCase()
  const starts = (o: T) =>
    name(o).startsWith(q) || !!o.aliases?.some((a) => a.replace(/^\//, "").toLowerCase().startsWith(q))
  // An exact name beats an exact alias, which beats a longer prefix.
  const rank = (o: T) => {
    if (name(o) === q) return 0
    if (o.aliases?.some((a) => a.replace(/^\//, "").toLowerCase() === q)) return 1
    return 2
  }
  const first = fuzzy
    .filter(starts)
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        slashPriority(a.display) - slashPriority(b.display) ||
        name(a).length - name(b).length ||
        name(a).localeCompare(name(b)),
    )
  return [...first, ...fuzzy.filter((o) => !starts(o))]
}

/** Respect the highlighted command unless another keystroke changed the query before render. */
export function selectSlash<T>(live: string, shown: string, rows: T[], index: number, filter: (q: string) => T[]) {
  if (live === shown) return rows[index]
  return filter(live)[0]
}
