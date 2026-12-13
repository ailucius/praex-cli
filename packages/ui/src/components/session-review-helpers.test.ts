import { describe, expect, test } from "bun:test"
import { applyPatch } from "diff"
import {
  buildReversePatch,
  buildReviewProvenance,
  formatFileDiffPatch,
  summarizeDiffCounts,
} from "./session-review-helpers"

describe("session review helpers", () => {
  test("summarizes file counts and line totals", () => {
    expect(
      summarizeDiffCounts([
        { additions: 12, deletions: 3 },
        { additions: 4, deletions: 0 },
        { additions: 0, deletions: 8 },
      ]),
    ).toEqual({ files: 3, additions: 16, deletions: 11 })
    expect(summarizeDiffCounts([])).toEqual({ files: 0, additions: 0, deletions: 0 })
  })

  test("derives verified provenance when commands ran cleanly", () => {
    const provenance = buildReviewProvenance(
      [
        { label: "Changed", text: "app.ts (+4 -1)" },
        { label: "Ran", text: "bun test · bun run typecheck" },
      ],
      { branch: "main" },
    )
    expect(provenance).toEqual({
      status: "verified",
      summary: "bun test · bun run typecheck",
      commands: ["bun test", "bun run typecheck"],
      branch: "main",
    })
  })

  test("marks provenance as failed when a command failed or could not run", () => {
    expect(
      buildReviewProvenance([{ label: "Ran", text: "bun test (failed)" }], { branch: "feat/ui" })?.status,
    ).toBe("failed")
    expect(
      buildReviewProvenance([{ label: "Could not run", text: "pytest (not found)" }])?.status,
    ).toBe("failed")
  })

  test("marks provenance as unverified when files changed with no verification commands", () => {
    const provenance = buildReviewProvenance([{ label: "Changed", text: "readme.md (+2 -0)" }], { branch: "main" })
    expect(provenance).toEqual({
      status: "unverified",
      summary: "No verification commands run",
      branch: "main",
    })
    expect(buildReviewProvenance([])).toBeUndefined()
  })

  test("formats copyable unified patch from raw patch or before/after content", () => {
    const raw = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n"
    expect(formatFileDiffPatch({ file: "a.ts", patch: raw })).toBe(raw)

    const synthetic = formatFileDiffPatch({
      file: "src/hello.ts",
      before: "const a = 1\n",
      after: "const a = 2\n",
      status: "modified",
    })
    expect(synthetic).toContain("diff --git a/src/hello.ts b/src/hello.ts")
    expect(synthetic).toContain("-const a = 1")
    expect(synthetic).toContain("+const a = 2")
  })

  test("builds a reverse patch that cleanly restores the original file content", () => {
    const before = "line1\noldLine\nline3\n"
    const after = "line1\nnewLine\nline3\n"
    const forward = formatFileDiffPatch({ file: "src/demo.ts", before, after, status: "modified" })
    const reverse = buildReversePatch({ file: "src/demo.ts", patch: forward, status: "modified" })

    expect(reverse).toBeDefined()
    expect(applyPatch(after, reverse!)).toBe(before)

    const fromContent = buildReversePatch({ file: "src/demo.ts", before, after, status: "modified" })
    expect(fromContent).toBeDefined()
    expect(applyPatch(after, fromContent!)).toBe(before)
  })
})
