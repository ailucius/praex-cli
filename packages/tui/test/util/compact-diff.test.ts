import { describe, expect, test } from "bun:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import { compactDiffPreview, extractToolDiff } from "../../src/util/compact-diff"

const SAMPLE_DIFF = [
  "Index: calc.py",
  "===================================================================",
  "--- calc.py",
  "+++ calc.py",
  "@@ -1,3 +1,5 @@",
  " def mean(xs):",
  "-    return sum(xs) / len(xs)",
  "+    if not xs:",
  "+        return 0.0",
  "+    return sum(xs) / len(xs)",
  " ",
].join("\n")

describe("compactDiffPreview", () => {
  test("extracts added and removed lines with counts from a unified diff", () => {
    const preview = compactDiffPreview(SAMPLE_DIFF, 8)
    expect(preview).toEqual({
      added: 3,
      removed: 1,
      total: 4,
      truncated: 0,
      lines: [
        { kind: "remove", text: "    return sum(xs) / len(xs)" },
        { kind: "add", text: "    if not xs:" },
        { kind: "add", text: "        return 0.0" },
        { kind: "add", text: "    return sum(xs) / len(xs)" },
      ],
    })
  })

  test("truncates long diffs to maxLines and reports remaining changed lines", () => {
    const body = Array.from({ length: 12 }, (_, i) => `+line ${i + 1}`)
    const diff = ["--- a.ts", "+++ a.ts", "@@ -0,0 +1,12 @@", ...body].join("\n")
    const preview = compactDiffPreview(diff, 8)
    expect(preview?.added).toBe(12)
    expect(preview?.removed).toBe(0)
    expect(preview?.total).toBe(12)
    expect(preview?.lines).toHaveLength(8)
    expect(preview?.truncated).toBe(4)
    expect(preview?.lines[0]).toEqual({ kind: "add", text: "line 1" })
    expect(preview?.lines[7]).toEqual({ kind: "add", text: "line 8" })
  })

  test("preserves code lines that begin with ++ or -- inside hunks", () => {
    const diff = [
      "--- main.sql",
      "+++ main.sql",
      "@@ -1,1 +1,1 @@",
      "--- old sql comment",
      "+++counter",
    ].join("\n")
    const preview = compactDiffPreview(diff, 8)
    expect(preview?.added).toBe(1)
    expect(preview?.removed).toBe(1)
    expect(preview?.lines).toEqual([
      { kind: "remove", text: "-- old sql comment" },
      { kind: "add", text: "++counter" },
    ])
  })

  test("returns undefined when diff has no changed lines", () => {
    expect(compactDiffPreview("")).toBeUndefined()
    expect(compactDiffPreview("--- a.ts\n+++ a.ts\n")).toBeUndefined()
  })

  test("extracts diffs from completed edit and single-file apply_patch tool parts only", () => {
    const editPart = {
      id: "p1",
      type: "tool",
      tool: "edit",
      state: { status: "completed", input: { filePath: "calc.py" }, metadata: { diff: SAMPLE_DIFF } },
    } as unknown as ToolPart
    expect(extractToolDiff(editPart)).toBe(SAMPLE_DIFF)

    const patchPart = {
      id: "p2",
      type: "tool",
      tool: "apply_patch",
      state: {
        status: "completed",
        input: {},
        metadata: { files: [{ type: "update", relativePath: "calc.py", filePath: "/w/calc.py", patch: SAMPLE_DIFF, deletions: 1 }] },
      },
    } as unknown as ToolPart
    expect(extractToolDiff(patchPart)).toBe(SAMPLE_DIFF)

    const multiPatch = {
      id: "p3",
      type: "tool",
      tool: "apply_patch",
      state: {
        status: "completed",
        input: {},
        metadata: {
          files: [
            { type: "update", relativePath: "a.py", filePath: "/w/a.py", patch: SAMPLE_DIFF, deletions: 1 },
            { type: "update", relativePath: "b.py", filePath: "/w/b.py", patch: SAMPLE_DIFF, deletions: 1 },
          ],
        },
      },
    } as unknown as ToolPart
    expect(extractToolDiff(multiPatch)).toBeUndefined()

    const writePart = {
      id: "p4",
      type: "tool",
      tool: "write",
      state: { status: "completed", input: { filePath: "a.py" }, metadata: { diff: SAMPLE_DIFF } },
    } as unknown as ToolPart
    expect(extractToolDiff(writePart)).toBeUndefined()
  })
})
