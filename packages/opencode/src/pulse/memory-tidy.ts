// 27 Dec: memory that keeps itself tidy. When a fact is saved, the model gets the saved ones it may repeat or replace, so
// an outdated one goes when the new one comes. Exact copies are moved to archive/, never deleted; the index follows the
// files; and a long index is cut before it reaches the prompt.
import fs from "node:fs"
import path from "node:path"
import { isForgotten, listMemories, type MemoryEntry } from "./memory"
import { PulsePaths, writeFileAtomic } from "./store"

export const INDEX_MAX_LINES = 200
export const INDEX_MAX_CHARS = 25_000

const COMMON = new Set(
  "a an and are as at be by do does for from has have in is it its likes me my of on or prefer prefers that the their they this to use used user uses using want wants was with you your".split(
    " ",
  ),
)
const segmenter = new Intl.Segmenter(undefined, { granularity: "word" })

function words(text: string): Set<string> {
  const result = new Set<string>()
  for (const item of segmenter.segment(text.normalize("NFKC").toLowerCase()))
    if (item.isWordLike && !COMMON.has(item.segment)) result.add(item.segment)
  return result
}

const same = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!]+$/, "")

/** The saved memory that already says exactly this. */
export function duplicateOf(memories: readonly MemoryEntry[], content: string): MemoryEntry | undefined {
  const key = same(content)
  return memories.find((item) => same(item.content) === key)
}

/** Saved memories about the same thing, closest first: at least two words in common and half of the shorter one's. */
export function similarTo(
  memories: readonly MemoryEntry[],
  input: { slug: string; title: string; content: string },
  limit = 3,
): MemoryEntry[] {
  const mine = words(`${input.title} ${input.content}`)
  return memories
    .filter((item) => item.slug !== input.slug)
    .map((item) => {
      const theirs = words(`${item.title} ${item.content}`)
      const shared = [...mine].filter((word) => theirs.has(word)).length
      return { item, shared, score: shared / Math.max(1, Math.min(mine.size, theirs.size)) }
    })
    .filter((entry) => entry.shared >= 2 && entry.score >= 0.5)
    .toSorted((a, b) => b.score - a.score || b.shared - a.shared)
    .slice(0, limit)
    .map((entry) => entry.item)
}

export type Tidied = { archived: { slug: string; keeps: string }[]; indexed: string[]; dropped: string[] }

function gone(file: string): boolean {
  try {
    return isForgotten(fs.readFileSync(file, "utf8"))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
  }
}

const LINK = /\]\(([^)/\\]+)\.md\)/

/** Moves exact copies to archive/ and makes the index match the files. Lines without a memory link are the user's own. */
export function tidyMemories(opts: { dir?: string } = {}): Tidied {
  const dir = opts.dir ?? PulsePaths.memoryDir()
  const result: Tidied = { archived: [], indexed: [], dropped: [] }

  // listMemories gives pinned ones first, then the newest, so the first of a group is the one to keep
  const kept = new Map<string, MemoryEntry>()
  for (const item of listMemories({ dir })) {
    const first = kept.get(same(item.content))
    if (!first) {
      kept.set(same(item.content), item)
      continue
    }
    if (item.pinned) continue
    const archive = path.join(dir, "archive")
    fs.mkdirSync(archive, { recursive: true, mode: 0o700 })
    let target = path.join(archive, path.basename(item.filePath))
    for (let i = 2; fs.existsSync(target); i++) target = path.join(archive, `${item.slug}-${i}.md`)
    fs.renameSync(item.filePath, target)
    result.archived.push({ slug: item.slug, keeps: first.slug })
  }

  const live = new Map(listMemories({ dir }).map((item) => [path.basename(item.filePath, ".md"), item]))
  const index = path.join(dir, "MEMORY.md")
  const before = fs.existsSync(index) ? fs.readFileSync(index, "utf8") : ""
  const linked = new Set<string>()
  const lines = (before.trim() ? before : "# Memory\n").replace(/\r\n/g, "\n").replace(/\s*$/, "").split("\n")
  const next = lines.filter((line) => {
    const name = LINK.exec(line)?.[1]
    if (!name) return true
    if (linked.has(name)) return false
    if (!live.has(name) && gone(path.join(dir, `${name}.md`))) {
      result.dropped.push(name)
      return false
    }
    linked.add(name)
    return true
  })
  for (const [name, item] of live) {
    if (linked.has(name)) continue
    next.push(`- [${item.title.replace(/[\r\n]+/g, " ").trim()}](${name}.md)`)
    result.indexed.push(name)
  }
  const text = next.join("\n") + "\n"
  if (text !== before && (before.trim() || live.size > 0)) writeFileAtomic(index, text, 0o600)
  return result
}

/** The index as the prompt gets it: whole lines up to the limits, and how to reach the rest. */
export function indexForPrompt(index: string): string {
  const lines = index.trim().split("\n")
  const shown: string[] = []
  let size = 0
  for (const line of lines) {
    if (shown.length >= INDEX_MAX_LINES || size + line.length + 1 > INDEX_MAX_CHARS) break
    shown.push(line)
    size += line.length + 1
  }
  if (shown.length === lines.length) return shown.join("\n")
  return [...shown, `(${lines.length - shown.length} more lines: call the memory tool with action "recall" to see all)`].join("\n")
}
