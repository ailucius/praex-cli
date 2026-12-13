import type { ToolPart } from "@opencode-ai/sdk/v2"

export type CompactDiffLine = {
  kind: "add" | "remove"
  text: string
}

export type CompactDiffPreview = {
  added: number
  removed: number
  total: number
  lines: CompactDiffLine[]
  truncated: number
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

function collectDiffLines(diff: string): CompactDiffLine[] {
  const raw = diff.replace(/\r\n/g, "\n").split("\n")
  const hasHunks = raw.some((line) => HUNK_RE.test(line))
  const out: CompactDiffLine[] = []

  if (hasHunks) {
    let oldLeft = 0
    let newLeft = 0
    for (const line of raw) {
      const hunk = HUNK_RE.exec(line)
      if (hunk) {
        oldLeft = hunk[2] !== undefined ? Number(hunk[2]) : 1
        newLeft = hunk[4] !== undefined ? Number(hunk[4]) : 1
        continue
      }
      if (oldLeft <= 0 && newLeft <= 0) continue
      if (line.startsWith("\\")) continue
      if (line.startsWith("+") && newLeft > 0) {
        out.push({ kind: "add", text: line.slice(1) })
        newLeft--
      } else if (line.startsWith("-") && oldLeft > 0) {
        out.push({ kind: "remove", text: line.slice(1) })
        oldLeft--
      } else if (line.startsWith(" ") || line === "") {
        if (oldLeft > 0) oldLeft--
        if (newLeft > 0) newLeft--
      }
    }
    return out
  }

  for (const line of raw) {
    if (line.startsWith("+++") || line.startsWith("---")) continue
    if (line.startsWith("+")) out.push({ kind: "add", text: line.slice(1) })
    else if (line.startsWith("-")) out.push({ kind: "remove", text: line.slice(1) })
  }
  return out
}

export function compactDiffPreview(
  input: string | readonly string[],
  maxLines = 8,
): CompactDiffPreview | undefined {
  const diffs = typeof input === "string" ? [input] : input
  const all: CompactDiffLine[] = []
  for (const diff of diffs) {
    if (!diff) continue
    all.push(...collectDiffLines(diff))
  }
  if (all.length === 0) return undefined

  let added = 0
  let removed = 0
  for (const line of all) {
    if (line.kind === "add") added++
    else removed++
  }

  const limit = Math.max(1, maxLines)
  const lines = all.slice(0, limit)
  const truncated = Math.max(0, all.length - lines.length)
  return {
    added,
    removed,
    total: all.length,
    lines,
    truncated,
  }
}

export function extractToolDiff(part: ToolPart): string | undefined {
  if (part.state.status !== "completed") return undefined
  const metadata = part.state.metadata
  if (!metadata || typeof metadata !== "object") return undefined

  if (part.tool === "edit") {
    return typeof metadata.diff === "string" && metadata.diff.length > 0 ? metadata.diff : undefined
  }

  if (part.tool === "apply_patch") {
    const files = Array.isArray(metadata.files) ? metadata.files : []
    if (files.length === 1) {
      const first = files[0] as Record<string, unknown> | null | undefined
      if (first && typeof first.patch === "string" && first.patch.length > 0) return first.patch
    }
    if (files.length <= 1 && typeof metadata.diff === "string" && metadata.diff.length > 0) {
      return metadata.diff
    }
  }

  return undefined
}
