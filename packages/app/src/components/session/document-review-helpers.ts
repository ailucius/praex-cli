import type { LineComment } from "@/context/comments"
import type { FileSelection, SelectedLineRange } from "@/context/file"
import type { FileContextItem } from "@/context/prompt"

export type ReviewableDocumentKind = "plan" | "walkthrough"

export type ReviewableDocument = {
  kind: ReviewableDocumentKind
  label: "Plan" | "Walkthrough"
  documentPath: string
}

export type DocumentLineKind = "heading" | "item" | "code" | "text" | "blank"

export type DocumentLine = {
  /** 1-based line number in the markdown document. */
  line: number
  /** Raw markdown line text without trailing CR. */
  raw: string
  /** Display text stripped of outer heading hashes for clean previews. */
  text: string
  kind: DocumentLineKind
  headingLevel?: number
  /** Nearest preceding markdown heading text, if any. */
  section?: string
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/
const FENCE_RE = /^\s*(`{3,}|~{3,})/
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/
const WALKTHROUGH_HEADING_RE =
  /\b(walkthrough|summary|what changed|changes made|verification|verified|deliverables|recap|release notes|test results)\b/i
const PLAN_HEADING_RE =
  /\b(plan|implementation|proposed changes|proposal|architecture|design|roadmap|migration|approach|steps|checklist|milestones)\b/i

function sanitizePartId(partID?: string): string {
  const cleaned = (partID ?? "doc").replace(/[^a-zA-Z0-9_-]/g, "")
  if (!cleaned) return "doc"
  return cleaned.length > 12 ? cleaned.slice(-12) : cleaned
}

function buildDocument(kind: ReviewableDocumentKind, partID?: string): ReviewableDocument {
  const label = kind === "plan" ? "Plan" : "Walkthrough"
  const id = sanitizePartId(partID)
  return {
    kind,
    label,
    documentPath: `${kind}/${id}/${label}.md`,
  }
}

/**
 * Detects whether an assistant markdown response is a structured Plan or Walkthrough
 * suitable for inline line-level review comments.
 */
export function detectReviewableDocument(input: {
  text: string
  agent?: string
  partID?: string
}): ReviewableDocument | null {
  const normalized = input.text.replace(/\r\n?/g, "\n").trim()
  if (!normalized) return null

  const lines = parseDocumentLines(normalized)
  const nonBlank = lines.filter((line) => line.kind !== "blank")
  if (nonBlank.length < 3) return null

  const headings = lines.filter((line) => line.kind === "heading")
  const items = lines.filter((line) => line.kind === "item")
  const firstLine = nonBlank[0]?.text ?? ""

  if (input.agent?.toLowerCase() === "plan") {
    return buildDocument("plan", input.partID)
  }

  const hasWalkthroughHeading =
    headings.some((h) => WALKTHROUGH_HEADING_RE.test(h.text)) ||
    (/^\*\*[^*]+\*\*/.test(firstLine) && WALKTHROUGH_HEADING_RE.test(firstLine))

  const hasPlanHeading =
    headings.some((h) => PLAN_HEADING_RE.test(h.text)) ||
    (/^\*\*[^*]+\*\*/.test(firstLine) && PLAN_HEADING_RE.test(firstLine))

  // Prefer explicit walkthrough when titled as a walkthrough/summary/verification and not a plan title.
  if (hasWalkthroughHeading && !PLAN_HEADING_RE.test(headings[0]?.text ?? firstLine)) {
    if (headings.length >= 1 || items.length >= 2) {
      return buildDocument("walkthrough", input.partID)
    }
  }

  if (hasPlanHeading && (headings.length >= 1 || items.length >= 2)) {
    return buildDocument("plan", input.partID)
  }

  // Fallback: multi-section structured markdown with headings and action/list items.
  if (headings.length >= 2 && items.length >= 2) {
    return buildDocument("plan", input.partID)
  }

  return null
}

/**
 * Splits markdown into 1-based line entries while respecting fenced code blocks
 * and tracking the active heading section for each line.
 */
export function parseDocumentLines(markdown: string): DocumentLine[] {
  const rawLines = markdown.replace(/\r\n?/g, "\n").split("\n")
  const result: DocumentLine[] = []
  let activeFence: { marker: string; length: number } | undefined
  let currentSection: string | undefined

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? ""
    const line = i + 1
    const trimmed = raw.trim()

    const fenceMatch = FENCE_RE.exec(raw)
    if (activeFence) {
      result.push({
        line,
        raw,
        text: raw,
        kind: "code",
        section: currentSection,
      })
      if (
        fenceMatch &&
        fenceMatch[1]![0] === activeFence.marker &&
        fenceMatch[1]!.length >= activeFence.length &&
        raw.trim().length === fenceMatch[1]!.length
      ) {
        activeFence = undefined
      }
      continue
    }

    if (fenceMatch) {
      activeFence = { marker: fenceMatch[1]![0]!, length: fenceMatch[1]!.length }
      result.push({
        line,
        raw,
        text: raw,
        kind: "code",
        section: currentSection,
      })
      continue
    }

    if (!trimmed) {
      result.push({
        line,
        raw,
        text: "",
        kind: "blank",
        section: currentSection,
      })
      continue
    }

    const headingMatch = HEADING_RE.exec(trimmed)
    if (headingMatch) {
      const text = headingMatch[2]!.trim()
      currentSection = text
      result.push({
        line,
        raw,
        text,
        kind: "heading",
        headingLevel: headingMatch[1]!.length,
        section: text,
      })
      continue
    }

    if (LIST_ITEM_RE.test(raw)) {
      result.push({
        line,
        raw,
        text: trimmed,
        kind: "item",
        section: currentSection,
      })
      continue
    }

    result.push({
      line,
      raw,
      text: trimmed,
      kind: "text",
      section: currentSection,
    })
  }

  return result
}

function truncateText(value: string, maxLength: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim()
  if (collapsed.length <= maxLength) return collapsed
  return `${collapsed.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`
}

export function formatDocumentPreview(line: DocumentLine, maxLength = 120): string {
  const text = line.text.trim()
  if (!text) return `Line ${line.line}`
  if (line.kind === "heading" || !line.section || line.section === text) {
    return truncateText(text, maxLength)
  }
  return truncateText(`${line.section}: ${text}`, maxLength)
}

export function groupCommentsByLine(comments: readonly LineComment[]): Map<number, LineComment[]> {
  const grouped = new Map<number, LineComment[]>()
  for (const comment of comments) {
    const line = Math.min(comment.selection.start, comment.selection.end)
    const bucket = grouped.get(line)
    if (bucket) bucket.push(comment)
    else grouped.set(line, [comment])
  }
  return grouped
}

/**
 * IME-safe Enter check following Modern Web Guidance:
 * never submits while composing CJK/accented text, allows Shift+Enter for newlines,
 * and submits on Enter (or Ctrl/Cmd+Enter).
 */
export function isLineCommentSubmitKey(event: {
  key: string
  shiftKey?: boolean
  altKey?: boolean
  isComposing?: boolean
  keyCode?: number
}): boolean {
  if (event.isComposing || event.keyCode === 229) return false
  if (event.key !== "Enter") return false
  if (event.shiftKey || event.altKey) return false
  return true
}

export type DocumentReviewCommentSink = {
  comments: {
    add: (input: Omit<LineComment, "id" | "time">) => LineComment
    update: (file: string, id: string, comment: string) => void
    remove: (file: string, id: string) => void
  }
  prompt: {
    context: {
      add: (item: FileContextItem) => void
      updateComment: (path: string, commentID: string, next: Partial<FileContextItem> & { comment?: string }) => void
      removeComment: (path: string, commentID: string) => void
    }
  }
}

function lineSelection(line: number): { range: SelectedLineRange; fileSelection: FileSelection } {
  return {
    range: { start: line, end: line },
    fileSelection: { startLine: line, startChar: 1, endLine: line, endChar: 1 },
  }
}

export function addDocumentLineComment(
  sink: DocumentReviewCommentSink,
  input: {
    documentPath: string
    line: DocumentLine
    comment: string
  },
): LineComment | null {
  const text = input.comment.trim()
  if (!text) return null

  const { range, fileSelection } = lineSelection(input.line.line)
  const preview = formatDocumentPreview(input.line)
  const saved = sink.comments.add({
    file: input.documentPath,
    selection: range,
    comment: text,
  })
  sink.prompt.context.add({
    type: "file",
    path: input.documentPath,
    selection: fileSelection,
    comment: text,
    commentID: saved.id,
    commentOrigin: "document",
    preview,
  })
  return saved
}

export function updateDocumentLineComment(
  sink: DocumentReviewCommentSink,
  input: {
    documentPath: string
    id: string
    line: DocumentLine
    comment: string
  },
): boolean {
  const text = input.comment.trim()
  if (!text) return false

  const preview = formatDocumentPreview(input.line)
  sink.comments.update(input.documentPath, input.id, text)
  sink.prompt.context.updateComment(input.documentPath, input.id, {
    comment: text,
    preview,
  })
  return true
}

export type DocumentReviewEditorState =
  | { mode: "add"; line: number }
  | { mode: "edit"; line: number; id: string }

export type DocumentReviewDraft = {
  open: boolean
  editor: DocumentReviewEditorState | null
  draft: string
}

export const EMPTY_DOCUMENT_REVIEW_DRAFT: DocumentReviewDraft = {
  open: false,
  editor: null,
  draft: "",
}

export function isDocumentReviewDraftEmpty(state: DocumentReviewDraft | undefined): boolean {
  if (!state) return true
  return !state.open && state.editor === null && state.draft.length === 0
}

export function removeDocumentLineComment(
  sink: DocumentReviewCommentSink,
  input: {
    documentPath: string
    id: string
  },
): void {
  sink.comments.remove(input.documentPath, input.id)
  sink.prompt.context.removeComment(input.documentPath, input.id)
}
