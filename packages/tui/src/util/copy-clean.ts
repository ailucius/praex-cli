import stripAnsi from "strip-ansi"

// Pure horizontal/corner box-drawing divider lines ("╭───╮", "╰───╯", "─────", "├───┤").
// Require at least one horizontal/corner/junction glyph so vertical-only gutter lines ("│", "┃  ")
// become empty lines inside copied code/prose blocks rather than being deleted.
const HORIZONTAL_BOX_GLYPH = /[╭╮╰╯┌┐└┘├┤┬┴┼─━═╞╡╪╟╢╫╠╣╦╩╬]/u
const BOX_ONLY_LINE = /^[ \t]*[╭╮╰╯┌┐└┘├┤┬┴┼─━═╞╡╪╟╢╫╠╣╦╩╬│┃║▎▏▕]+[ \t]*$/u

// Leading TUI gutter tokens: HairlineGutter (│), SplitBorder (┃), PromptGutter (▎),
// double/thin bars (║, ▏), and rounded corner prefixes (╭, ╰ with optional ─/━/═).
// Consumes at most one immediately following padding space so genuine code indentation is preserved.
const LEADING_GUTTER = /^[ \t]*(?:[│┃║▎▏]|[╭╰][─━═]*)[ ]?/u

// Trailing box frame glyphs on right-bordered panels/dialogs.
const TRAILING_FRAME = /[ \t]*[│┃║╮╯┐┘▕]+$/u

export function stripAnsiCodes(raw: string): string {
  return raw ? stripAnsi(raw) : ""
}

export function cleanCopyText(raw: string): string {
  if (!raw) return ""

  const plain = stripAnsi(raw).replace(/\r\n?/g, "\n")
  const rawLines = plain.split("\n")
  const out: string[] = []

  let removedLeadingBorder = false
  let removedTrailingBorder = false

  for (const original of rawLines) {
    if (BOX_ONLY_LINE.test(original) && HORIZONTAL_BOX_GLYPH.test(original)) {
      if (out.length === 0) removedLeadingBorder = true
      removedTrailingBorder = true
      continue
    }

    removedTrailingBorder = false
    let line = original

    let hadLeadingGutter = false
    while (LEADING_GUTTER.test(line)) {
      hadLeadingGutter = true
      line = line.replace(LEADING_GUTTER, "")
    }

    if (TRAILING_FRAME.test(line)) {
      line = line.replace(TRAILING_FRAME, "")
    }
    line = line.replace(/[ \t]+$/g, "")

    if (hadLeadingGutter && line.length === 0) {
      out.push("")
      continue
    }

    out.push(line)
  }

  if (removedLeadingBorder) {
    while (out.length > 0 && out[0] === "") out.shift()
  }
  if (removedTrailingBorder) {
    while (out.length > 0 && out[out.length - 1] === "") out.pop()
  }

  return out.join("\n")
}
