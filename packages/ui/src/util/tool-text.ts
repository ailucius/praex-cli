// Small text helpers for tool calls, shared by the terminal (packages/tui) and the desktop (packages/app).
// Pure: no Solid, no DOM, no terminal.

export function short(value: string, max: number) {
  const line = value.split("\n")[0]!.trim()
  return line.length > max ? line.slice(0, max - 1).trimEnd() + "…" : line
}

function segments(value: string) {
  return value.split(/[\\/]+/).filter(Boolean)
}

// The name each path goes by in a line: its file name, with its folder when two files share one.
export function fileLabels(paths: readonly string[]) {
  const names = new Map<string, number>()
  for (const item of new Set(paths)) {
    const name = segments(item).at(-1) ?? item
    names.set(name, (names.get(name) ?? 0) + 1)
  }
  return new Map(
    paths.map((item) => {
      const name = segments(item).at(-1) ?? item
      return [item, names.get(name)! > 1 ? segments(item).slice(-2).join("/") : name]
    }),
  )
}

// The last line a command printed says why it failed ("No module named pytest", "1 failed, 1 passed").
export function lastLine(output: unknown) {
  if (typeof output !== "string") return
  return output
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line && !/^<\/?shell_metadata>$/.test(line))
}

/** A call the user stopped before it finished (esc). */
export function toolStopped(error: string | undefined, metadata?: Record<string, unknown>): boolean {
  return metadata?.interrupted === true || error === "Tool execution aborted"
}

/** A call the user or a permission rule turned down: struck through on screen, not shown as a failure. */
export function toolDenied(error: string | undefined, metadata?: Record<string, unknown>): boolean {
  // The server marks calls a permission rule denied (the chat folder deny has no "specified a rule" text).
  if (metadata?.denied === true) return true
  if (!error) return false
  return (
    error.includes("QuestionRejectedError") ||
    error.includes("rejected permission") ||
    error.includes("specified a rule") ||
    error.includes("user dismissed")
  )
}
