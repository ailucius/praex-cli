// 26 Dec: a pasted log or chat filled one and a half screens of the transcript. A long message shows its first
// and last rows (people write above a paste and ask under it) with the count of what is hidden between them.
export const FOLD_ROWS = 14
const HEAD_ROWS = 7
const TAIL_ROWS = 3

export function rowsOf(line: string, width: number) {
  return Math.max(1, Math.ceil(Bun.stringWidth(line) / Math.max(1, width)))
}

export function messageRows(text: string, width: number) {
  return text.split("\n").reduce((sum, line) => sum + rowsOf(line, width), 0)
}

function take(lines: readonly string[], width: number, room: number, from: "start" | "end") {
  const kept: string[] = []
  let left = room
  for (const line of from === "start" ? lines : lines.toReversed()) {
    const rows = rowsOf(line, width)
    if (rows > left) {
      // One endless line: keep the part of it that fits.
      if (kept.length === 0) kept.push(from === "start" ? line.slice(0, width * left - 1) + "…" : "…" + line.slice(1 - width * left))
      break
    }
    kept.push(line)
    left -= rows
  }
  return from === "start" ? kept : kept.toReversed()
}

export function foldMessage(input: string, width: number): { head: string; hidden: number; tail: string } {
  // Blank lines around a message (a stray enter before it) are not drawn.
  const text = input.replace(/^(?:[ \t]*\n)+/, "").trimEnd()
  const total = messageRows(text, width)
  if (total <= FOLD_ROWS) return { head: text, hidden: 0, tail: "" }
  const lines = text.split("\n")
  const head = take(lines, width, HEAD_ROWS, "start").join("\n").trimEnd()
  const tail = take(lines, width, TAIL_ROWS, "end").join("\n").replace(/^\s*\n/, "")
  return { head, hidden: total - messageRows(head, width) - messageRows(tail, width), tail }
}
