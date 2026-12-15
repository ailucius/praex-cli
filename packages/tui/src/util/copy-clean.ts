import stripAnsi from "strip-ansi"

// Pure horizontal/corner box-drawing divider lines ("╭───╮", "╰───╯", "─────", "├───┤").
const HORIZONTAL_BOX_GLYPH = /[╭╮╰╯┌┐└┘├┤┬┴┼─━═╞╡╪╟╢╫╠╣╦╩╬]/u
const BOX_ONLY_LINE = /^[ \t]*[╭╮╰╯┌┐└┘├┤┬┴┼─━═╞╡╪╟╢╫╠╣╦╩╬│┃║▌▎▏▕]+[ \t]*$/u

// Multi-column Unicode box tables use column junctions (┬, ┴, ┼, etc.) on horizontal rules.
const TABLE_JUNCTION_GLYPH = /[┬┴┼╦╩╬╪╫]/u

// Pure outer frame top/bottom borders (no multi-column junctions).
const OUTER_FRAME_LINE = /^[ \t]*[╭╮╰╯┌┐└┘─━═]+[ \t]*$/u

// Leading TUI vertical gutter glyphs (HairlineGutter │, SplitBorder ┃, double ║, PromptGutter ▌ (▎ before
// 15 Dec), thin ▏).
const LEADING_GUTTER_CAPTURE = /^[ \t]*([│┃║▌▎▏])[ ]?/u

// Trailing box frame glyphs on right-bordered panels/dialogs.
const TRAILING_FRAME = /[ \t]*[│┃║╮╯┐┘▕]+$/u

// Tree output branches (e.g. "├── src/", "│   └── util.ts").
const UNWRAPPED_TREE_BRANCH = /^[ \t]*[├└][─━]/u
const TREE_BRANCH = /^[ \t]*(?:[│┃║][ \t]+)*[├└][─━]/u

// Fenced code block delimiter (``` or ~~~).
const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})/

type FenceState = { char: string; len: number } | undefined

function nextFenceState(line: string, current: FenceState): FenceState {
  const match = FENCE_LINE.exec(line)
  if (!match) return current
  const marker = match[1]!
  if (!current) return { char: marker[0]!, len: marker.length }
  if (marker[0] === current.char && marker.length >= current.len && /^[ \t]*(`{3,}|~{3,})[ \t]*$/.test(line)) {
    return undefined
  }
  return current
}

function hasInteriorVerticalBar(line: string, glyph: string): boolean {
  const first = line.indexOf(glyph)
  if (first === -1) return false
  const rest = line.slice(first + glyph.length).replace(/[ \t]+$/g, "")
  const trimmed = rest.endsWith(glyph) ? rest.slice(0, -glyph.length) : rest
  return trimmed.includes(glyph)
}

function detectOuterGutter(lines: readonly string[]): string | undefined {
  let nonEmpty = 0
  const counts = new Map<string, number>()

  for (const line of lines) {
    if (!line.trim()) continue
    // Ignore pure outer top/bottom frame rules when measuring the content gutter majority.
    if (OUTER_FRAME_LINE.test(line) && HORIZONTAL_BOX_GLYPH.test(line)) continue
    nonEmpty += 1
    const match = LEADING_GUTTER_CAPTURE.exec(line)
    if (match) {
      const glyph = match[1]!
      counts.set(glyph, (counts.get(glyph) ?? 0) + 1)
    }
  }

  if (nonEmpty === 0) return undefined

  let bestGlyph: string | undefined
  let bestCount = 0
  for (const [glyph, count] of counts) {
    if (count > bestCount) {
      bestGlyph = glyph
      bestCount = count
    }
  }

  // Only strip an outer gutter column when a strict majority of non-empty lines share the same glyph.
  if (!bestGlyph || bestCount <= nonEmpty / 2) return undefined

  // Never strip `│`/`┃`/`║` when it is part of unwrapped `tree` output.
  if (
    (bestGlyph === "│" || bestGlyph === "┃" || bestGlyph === "║") &&
    lines.some((line) => UNWRAPPED_TREE_BRANCH.test(line)) &&
    lines.some((line) => TREE_BRANCH.test(line))
  ) {
    return undefined
  }

  // Never strip `│`/`┃`/`║` when it is the left border of an unwrapped Unicode box table.
  if (
    (bestGlyph === "│" || bestGlyph === "┃" || bestGlyph === "║") &&
    lines.some((line) => {
      const trimmed = line.trimStart()
      return (
        (BOX_ONLY_LINE.test(line) && TABLE_JUNCTION_GLYPH.test(line) && !trimmed.startsWith(bestGlyph!)) ||
        (trimmed.startsWith(bestGlyph!) && hasInteriorVerticalBar(trimmed, bestGlyph!))
      )
    })
  ) {
    return undefined
  }

  return bestGlyph
}

function isUnicodeBoxTable(lines: readonly string[]): boolean {
  if (lines.some((line) => BOX_ONLY_LINE.test(line) && TABLE_JUNCTION_GLYPH.test(line))) return true
  return lines.some((line) => {
    const trimmed = line.trimStart()
    const first = trimmed[0]
    if (first !== "│" && first !== "┃" && first !== "║") return false
    return hasInteriorVerticalBar(trimmed, first)
  })
}

export function stripAnsiCodes(raw: string): string {
  return raw ? stripAnsi(raw) : ""
}

export function cleanCopyText(raw: string): string {
  if (!raw) return ""

  const plain = stripAnsi(raw).replace(/\r\n?/g, "\n")
  const rawLines = plain.split("\n")

  // Pass 1: strip at most ONE outer TUI gutter column if the majority of non-empty lines share it.
  const outerGutter = detectOuterGutter(rawLines)
  const gutterRegex = outerGutter ? new RegExp(`^[ \\t]*${outerGutter}[ ]?`, "u") : undefined
  const afterGutter = rawLines.map((line) => {
    if (!gutterRegex) return { line, stripped: false }
    if (!gutterRegex.test(line)) return { line, stripped: false }
    return { line: line.replace(gutterRegex, ""), stripped: true }
  })

  // Check if the content (after stripping any single outer TUI gutter) is a Unicode box table.
  const tableContent = isUnicodeBoxTable(afterGutter.map((item) => item.line))

  // Check if the selection has an outer frame (top/bottom border or majority trailing frame) outside fences.
  let outerFrameCount = 0
  let trailingFrameCount = 0
  let nonEmptyOutsideFence = 0
  let probeFence: FenceState = undefined
  for (const { line } of afterGutter) {
    const nextFence = nextFenceState(line, probeFence)
    const inFence = Boolean(probeFence) || Boolean(nextFence)
    probeFence = nextFence
    if (inFence) continue
    if (!line.trim()) continue
    if (!tableContent && BOX_ONLY_LINE.test(line) && HORIZONTAL_BOX_GLYPH.test(line)) {
      outerFrameCount += 1
      continue
    }
    nonEmptyOutsideFence += 1
    if (TRAILING_FRAME.test(line)) trailingFrameCount += 1
  }
  const stripTrailing =
    !tableContent &&
    (outerFrameCount > 0 || (nonEmptyOutsideFence > 0 && trailingFrameCount > nonEmptyOutsideFence / 2))

  // Pass 2: remove outer pure box-drawing divider lines (never inside fenced code blocks or box tables)
  // and trim trailing frame glyphs / trailing whitespace.
  const out: string[] = []
  let removedLeadingBorder = false
  let removedTrailingBorder = false
  let fence: FenceState = undefined

  for (const { line: currentLine, stripped } of afterGutter) {
    const nextFence = nextFenceState(currentLine, fence)
    const insideFence = Boolean(fence) && Boolean(nextFence)
    const isFenceBoundary = Boolean(fence) !== Boolean(nextFence)
    fence = nextFence

    if (
      !insideFence &&
      !isFenceBoundary &&
      !tableContent &&
      BOX_ONLY_LINE.test(currentLine) &&
      HORIZONTAL_BOX_GLYPH.test(currentLine)
    ) {
      if (out.length === 0) removedLeadingBorder = true
      removedTrailingBorder = true
      continue
    }

    removedTrailingBorder = false
    let line = currentLine

    if (!insideFence && !isFenceBoundary && stripTrailing && TRAILING_FRAME.test(line)) {
      line = line.replace(TRAILING_FRAME, "")
    }
    line = line.replace(/[ \t]+$/g, "")

    if (stripped && line.length === 0) {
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
