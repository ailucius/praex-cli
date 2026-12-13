import { createTwoFilesPatch, formatPatch, parsePatch, reversePatch } from "diff"
import type { ReceiptLine } from "../util/run-receipt"

export type SessionReviewProvenance = {
  status: "verified" | "failed" | "unverified"
  summary: string
  commands?: string[]
  blocked?: string[]
  branch?: string
}

export type ReviewDiffInput = {
  file: string
  patch?: string
  before?: string
  after?: string
  additions: number
  deletions: number
  status?: "added" | "deleted" | "modified"
}

export type ReviewDiffTotals = {
  files: number
  additions: number
  deletions: number
}

export function summarizeDiffCounts(diffs: readonly Pick<ReviewDiffInput, "additions" | "deletions">[]): ReviewDiffTotals {
  let additions = 0
  let deletions = 0
  for (const item of diffs) {
    additions += Math.max(0, item.additions || 0)
    deletions += Math.max(0, item.deletions || 0)
  }
  return { files: diffs.length, additions, deletions }
}

/**
 * Derive verified run provenance from a turn's real tool-execution receipt lines (never model prose).
 */
export function buildReviewProvenance(
  lines: readonly ReceiptLine[],
  meta?: { branch?: string },
): SessionReviewProvenance | undefined {
  const ranLine = lines.find((line) => line.label === "Ran")
  const blockedLine = lines.find((line) => line.label === "Could not run")
  const commands = ranLine
    ? ranLine.text
        .split(" · ")
        .map((entry) => entry.trim())
        .filter(Boolean)
    : []
  const blocked = blockedLine
    ? blockedLine.text
        .split(" · ")
        .map((entry) => entry.trim())
        .filter(Boolean)
    : []

  const failedCommands = commands.filter((entry) => /\((?:failed|exit unknown)\)$/.test(entry))
  const branch = meta?.branch?.trim() || undefined

  if (failedCommands.length > 0 || blocked.length > 0) {
    const details = [...failedCommands, ...blocked]
    return {
      status: "failed",
      summary: details.slice(0, 2).join(" · "),
      commands,
      blocked,
      branch,
    }
  }

  if (commands.length > 0) {
    return {
      status: "verified",
      summary: commands.slice(0, 2).join(" · "),
      commands,
      branch,
    }
  }

  if (lines.length > 0 || branch) {
    return {
      status: "unverified",
      summary: "No verification commands run",
      branch,
    }
  }

  return undefined
}

function stripDiffDivider(patch: string): string {
  return patch.replace(/^={3,}\r?\n/, "")
}

/**
 * Return a clean unified diff string for copying or patch operations.
 */
export function formatFileDiffPatch(diff: Pick<ReviewDiffInput, "file" | "patch" | "before" | "after" | "status">): string {
  if (typeof diff.patch === "string" && diff.patch.trim().length > 0) {
    return diff.patch
  }
  const before = typeof diff.before === "string" ? diff.before : ""
  const after = typeof diff.after === "string" ? diff.after : ""
  const oldName = diff.status === "added" ? "/dev/null" : `a/${diff.file}`
  const newName = diff.status === "deleted" ? "/dev/null" : `b/${diff.file}`
  const body = stripDiffDivider(createTwoFilesPatch(oldName, newName, before, after, "", "", { context: 3 }))
  return `diff --git a/${diff.file} b/${diff.file}\n${body}`
}

function normalizeReverseHunkOrder(lines: string[]): string[] {
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.startsWith("+") && !line.startsWith("-")) {
      out.push(line)
      i++
      continue
    }
    const removals: string[] = []
    const additions: string[] = []
    while (i < lines.length) {
      const cur = lines[i]!
      if (cur.startsWith("-")) {
        removals.push(cur)
        if (lines[i + 1]?.startsWith("\\")) {
          removals.push(lines[i + 1]!)
          i += 2
          continue
        }
        i++
      } else if (cur.startsWith("+")) {
        additions.push(cur)
        if (lines[i + 1]?.startsWith("\\")) {
          additions.push(lines[i + 1]!)
          i += 2
          continue
        }
        i++
      } else {
        break
      }
    }
    out.push(...removals, ...additions)
  }
  return out
}

/**
 * Build a reverse unified patch that reverts a single file's changes via `git apply`.
 */
export function buildReversePatch(
  diff: Pick<ReviewDiffInput, "file" | "patch" | "before" | "after" | "status">,
): string | undefined {
  if (typeof diff.patch === "string" && diff.patch.trim().length > 0) {
    try {
      const parsed = parsePatch(diff.patch)
      if (!parsed.length) return undefined
      const reversed = reversePatch(parsed)
      const list = Array.isArray(reversed) ? reversed : [reversed]
      const normalized = list
        .filter((entry) => entry.hunks.length > 0)
        .map((entry) => ({
          ...entry,
          oldFileName: entry.oldFileName === "/dev/null" ? "/dev/null" : `a/${diff.file}`,
          newFileName: entry.newFileName === "/dev/null" ? "/dev/null" : `b/${diff.file}`,
          oldHeader: "",
          newHeader: "",
          hunks: entry.hunks.map((hunk) => ({
            ...hunk,
            lines: normalizeReverseHunkOrder(hunk.lines),
          })),
        }))
      if (!normalized.length) return undefined
      const body = stripDiffDivider(formatPatch(normalized))
      return `diff --git a/${diff.file} b/${diff.file}\n${body}`
    } catch {
      return undefined
    }
  }

  if (typeof diff.before !== "string" && typeof diff.after !== "string") return undefined
  const before = diff.before ?? ""
  const after = diff.after ?? ""
  if (before === after) return undefined
  const oldName = diff.status === "deleted" ? "/dev/null" : `a/${diff.file}`
  const newName = diff.status === "added" ? "/dev/null" : `b/${diff.file}`
  const body = stripDiffDivider(createTwoFilesPatch(oldName, newName, after, before, "", "", { context: 3 }))
  return `diff --git a/${diff.file} b/${diff.file}\n${body}`
}
