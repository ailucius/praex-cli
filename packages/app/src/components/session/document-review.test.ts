import { describe, expect, test } from "bun:test"
import type { FileContextItem } from "@/context/prompt"
import type { LineComment } from "@/context/comments"
import { buildRequestParts } from "@/components/prompt-input/build-request-parts"
import { readCommentMetadata } from "@/utils/comment-note"
import {
  addDocumentLineComment,
  detectReviewableDocument,
  EMPTY_DOCUMENT_REVIEW_DRAFT,
  formatDocumentPreview,
  groupCommentsByLine,
  isDocumentReviewDraftEmpty,
  isLineCommentSubmitKey,
  parseDocumentLines,
  removeDocumentLineComment,
  updateDocumentLineComment,
  type DocumentReviewCommentSink,
  type DocumentReviewDraft,
} from "./document-review-helpers"

function createInMemoryReviewSink() {
  let seq = 0
  const commentsByFile = new Map<string, LineComment[]>()
  let contextItems: (FileContextItem & { key: string })[] = []

  const sink: DocumentReviewCommentSink = {
    comments: {
      add(input) {
        seq += 1
        const next: LineComment = {
          id: `cmt_${seq}`,
          time: Date.now() + seq,
          ...input,
        }
        commentsByFile.set(input.file, [...(commentsByFile.get(input.file) ?? []), next])
        return next
      },
      update(file, id, comment) {
        commentsByFile.set(
          file,
          (commentsByFile.get(file) ?? []).map((item) => (item.id === id ? { ...item, comment } : item)),
        )
      },
      remove(file, id) {
        commentsByFile.set(
          file,
          (commentsByFile.get(file) ?? []).filter((item) => item.id !== id),
        )
      },
    },
    prompt: {
      context: {
        add(item) {
          contextItems = [...contextItems, { ...item, key: `${item.path}:${item.commentID ?? seq}` }]
        },
        updateComment(path, commentID, next) {
          contextItems = contextItems.map((item) =>
            item.path === path && item.commentID === commentID ? { ...item, ...next } : item,
          )
        },
        removeComment(path, commentID) {
          contextItems = contextItems.filter((item) => !(item.path === path && item.commentID === commentID))
        },
      },
    },
  }

  return {
    sink,
    listComments: (file: string) => commentsByFile.get(file) ?? [],
    listContext: () => contextItems,
  }
}

const SAMPLE_PLAN = [
  "# Implementation Plan",
  "",
  "## Backend",
  "1. Add session token endpoint",
  "2. Rotate refresh keys safely",
  "",
  "```bash",
  "# Not a markdown heading inside code fence",
  "bun test",
  "```",
  "",
  "## Verification",
  "- Run unit tests",
].join("\n")

const SAMPLE_WALKTHROUGH = [
  "## Walkthrough",
  "",
  "### Summary",
  "- Wired the quick-launcher shortcut",
  "- Added scrollback follow state machine",
  "",
  "### Verification",
  "- All tests pass",
].join("\n")

describe("detectReviewableDocument", () => {
  test("detects plan documents from headings or plan agent", () => {
    const fromHeadings = detectReviewableDocument({
      text: SAMPLE_PLAN,
      partID: "prt_01ABCDEF123456",
    })
    expect(fromHeadings).toEqual({
      kind: "plan",
      label: "Plan",
      documentPath: "plan/ABCDEF123456/Plan.md",
    })

    const fromAgent = detectReviewableDocument({
      text: "Goal\n- Step one\n- Step two",
      agent: "plan",
      partID: "prt_99",
    })
    expect(fromAgent).toEqual({
      kind: "plan",
      label: "Plan",
      documentPath: "plan/prt_99/Plan.md",
    })
  })

  test("detects walkthrough documents from walkthrough/summary/verification headings", () => {
    const doc = detectReviewableDocument({
      text: SAMPLE_WALKTHROUGH,
      partID: "prt_walk01",
    })
    expect(doc).toEqual({
      kind: "walkthrough",
      label: "Walkthrough",
      documentPath: "walkthrough/prt_walk01/Walkthrough.md",
    })
  })

  test("ignores short conversational replies", () => {
    expect(detectReviewableDocument({ text: "Sure, I can do that right away." })).toBeNull()
    expect(detectReviewableDocument({ text: "Line 1\nLine 2" })).toBeNull()
  })
})

describe("parseDocumentLines and formatDocumentPreview", () => {
  test("tracks 1-based line numbers, heading sections, list items, and fenced code blocks", () => {
    const lines = parseDocumentLines(SAMPLE_PLAN)
    expect(lines[0]).toMatchObject({
      line: 1,
      kind: "heading",
      headingLevel: 1,
      text: "Implementation Plan",
      section: "Implementation Plan",
    })
    expect(lines[3]).toMatchObject({
      line: 4,
      kind: "item",
      section: "Backend",
    })
    // Line 8 starts with `#` inside a bash fence and must remain `code`, not `heading`.
    expect(lines[7]).toMatchObject({
      line: 8,
      kind: "code",
      section: "Backend",
    })
    expect(lines[11]).toMatchObject({
      line: 12,
      kind: "heading",
      headingLevel: 2,
      text: "Verification",
      section: "Verification",
    })

    expect(formatDocumentPreview(lines[0]!)).toBe("Implementation Plan")
    expect(formatDocumentPreview(lines[3]!)).toBe("Backend: 1. Add session token endpoint")
  })
})

describe("isLineCommentSubmitKey", () => {
  test("respects IME composition and Shift+Enter newline rules", () => {
    expect(isLineCommentSubmitKey({ key: "Enter" })).toBe(true)
    expect(isLineCommentSubmitKey({ key: "Enter", shiftKey: true })).toBe(false)
    expect(isLineCommentSubmitKey({ key: "Enter", altKey: true })).toBe(false)
    expect(isLineCommentSubmitKey({ key: "Enter", isComposing: true })).toBe(false)
    expect(isLineCommentSubmitKey({ key: "Enter", keyCode: 229 })).toBe(false)
    expect(isLineCommentSubmitKey({ key: "Escape" })).toBe(false)
  })
})

describe("document line comments lifecycle with Comments and Prompt stores", () => {
  test("adds, groups, updates, attaches to request parts, and removes inline comments cleanly", () => {
    const store = createInMemoryReviewSink()
    const doc = detectReviewableDocument({ text: SAMPLE_PLAN, partID: "prt_lifecycle" })!
    const lines = parseDocumentLines(SAMPLE_PLAN)
    const targetLine = lines[3]! // line 4: "1. Add session token endpoint"

    // Blank comment is rejected cleanly.
    expect(
      addDocumentLineComment(store.sink, { documentPath: doc.documentPath, line: targetLine, comment: "   " }),
    ).toBeNull()

    // Add comment on line 4.
    const added = addDocumentLineComment(store.sink, {
      documentPath: doc.documentPath,
      line: targetLine,
      comment: "Use short-lived JWT tokens here",
    })
    expect(added).not.toBeNull()
    expect(store.listComments(doc.documentPath)).toHaveLength(1)
    expect(store.listContext()).toHaveLength(1)
    expect(store.listContext()[0]).toMatchObject({
      path: doc.documentPath,
      comment: "Use short-lived JWT tokens here",
      commentID: added!.id,
      commentOrigin: "document",
      preview: "Backend: 1. Add session token endpoint",
      selection: { startLine: 4, startChar: 1, endLine: 4, endChar: 1 },
    })

    // Grouping by line places comment under line 4.
    const grouped = groupCommentsByLine(store.listComments(doc.documentPath))
    expect(grouped.get(4)?.[0]?.id).toBe(added!.id)

    // Update comment syncs both Comments and Prompt context.
    expect(
      updateDocumentLineComment(store.sink, {
        documentPath: doc.documentPath,
        id: added!.id,
        line: targetLine,
        comment: "Use 15-minute JWT tokens with rotation",
      }),
    ).toBe(true)
    expect(store.listComments(doc.documentPath)[0]?.comment).toBe("Use 15-minute JWT tokens with rotation")
    expect(store.listContext()[0]?.comment).toBe("Use 15-minute JWT tokens with rotation")

    // Building next-turn request parts carries metadata and quoted line preview with no fake file part.
    const built = buildRequestParts({
      prompt: [{ type: "text", content: "Proceed with my notes", start: 0, end: 21 }],
      context: store.listContext(),
      images: [],
      text: "Proceed with my notes",
      messageID: "msg_next",
      sessionID: "ses_1",
      sessionDirectory: "/repo",
    })
    expect(built.requestParts.filter((part) => part.type === "file")).toHaveLength(0)
    const notePart = built.requestParts.find((part) => part.type === "text" && part.synthetic)
    expect(notePart?.type).toBe("text")
    if (notePart?.type === "text") {
      const meta = readCommentMetadata(notePart.metadata)
      expect(meta?.origin).toBe("document")
      expect(meta?.comment).toBe("Use 15-minute JWT tokens with rotation")
      expect(meta?.preview).toBe("Backend: 1. Add session token endpoint")
    }

    // Remove comment clears both stores.
    removeDocumentLineComment(store.sink, { documentPath: doc.documentPath, id: added!.id })
    expect(store.listComments(doc.documentPath)).toHaveLength(0)
    expect(store.listContext()).toHaveLength(0)
  })

  test("lifted DocumentReviewDraft state tracks unsaved drafts across virtualized unmounts", () => {
    expect(isDocumentReviewDraftEmpty(undefined)).toBe(true)
    expect(isDocumentReviewDraftEmpty(EMPTY_DOCUMENT_REVIEW_DRAFT)).toBe(true)

    const drafts: Record<string, DocumentReviewDraft | undefined> = {}
    const key = "plan/ABCDEF123456/Plan.md"
    const active: DocumentReviewDraft = {
      open: true,
      editor: { mode: "add", line: 4 },
      draft: "Keep token lifetime short",
    }
    drafts[key] = active
    expect(isDocumentReviewDraftEmpty(drafts[key])).toBe(false)
    expect(drafts[key]?.draft).toBe("Keep token lifetime short")

    // Closing cleans out empty entries.
    const closed: DocumentReviewDraft = { open: false, editor: null, draft: "" }
    expect(isDocumentReviewDraftEmpty(closed)).toBe(true)
  })
})
