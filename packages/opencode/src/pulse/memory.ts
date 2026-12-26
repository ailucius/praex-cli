import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { RunRecord } from "../schedule/store"
import { PulseError, PulsePaths, writeFileAtomic } from "./store"

export type MemorySource = "manual" | "learned" | "dream" | string

export type MemoryEntry = {
  slug: string
  title: string
  content: string
  pinned: boolean
  source: MemorySource
  updatedAt?: string
  filePath: string
}

export type PendingMemory = {
  id: string
  slug: string
  title: string
  content: string
  source: string
  createdAt: number
  reason?: string
}

const PENDING_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SECRET_LIKE_RE =
  /\b(sk-[a-z0-9]{16,}|ghp_[a-z0-9]{16,}|gho_[a-z0-9]{16,}|xox[baprs]-[a-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{16,})\b|(?:password|secret|api[_-]?key|token)\s*[:=]\s*\S{6,}/i

export function safeMemorySlug(raw: string): string {
  const cleaned = raw
    .replace(/\.md$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
  if (cleaned) return cleaned
  // "会議" and "言語" have no letters left; a hash keeps them from sharing one file
  return /[\p{L}\p{N}]/u.test(raw)
    ? `memory-${createHash("sha256").update(raw.normalize("NFKC").trim().toLowerCase()).digest("hex").slice(0, 8)}`
    : "memory"
}

export function isForgotten(raw: string | undefined): boolean {
  if (!raw) return true
  return raw.trim().endsWith("(forgotten)")
}

function memoryDirOf(opts?: { dir?: string }): string {
  return opts?.dir ?? PulsePaths.memoryDir()
}

function memoryIndexPath(dir: string): string {
  return path.join(dir, "MEMORY.md")
}

function memoryPendingDir(dir: string): string {
  return path.join(dir, "pending")
}

function memoryFilePath(dir: string, slug: string): string {
  return path.join(dir, `${safeMemorySlug(slug)}.md`)
}

function unquoteYamlScalar(raw: string): string {
  const t = raw.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    const inner = t.slice(1, -1)
    if (t.startsWith('"')) {
      return inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\")
    }
    return inner.replace(/''/g, "'")
  }
  return t
}

function formatYamlScalar(value: string): string {
  const singleLine = value.replace(/\r?\n/g, " ").trim()
  if (/[:#"'[\]{},&*!?|<>=%@`]/.test(singleLine) || /^\s|\s$/.test(singleLine)) {
    return `"${singleLine.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
  }
  return singleLine
}

export function parseMemoryMarkdown(raw: string, fallbackSlug: string, filePath: string): MemoryEntry | null {
  if (isForgotten(raw)) return null
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  const meta: Record<string, string> = {}
  let body = raw

  if (match) {
    const fm = match[1] ?? ""
    body = (match[2] ?? "").trim()
    for (const line of fm.split(/\r?\n/)) {
      const idx = line.indexOf(":")
      if (idx <= 0) continue
      const key = line.slice(0, idx).trim()
      const val = unquoteYamlScalar(line.slice(idx + 1))
      if (key) meta[key] = val
    }
  } else {
    body = raw.trim()
  }

  const slug = safeMemorySlug(meta.name || fallbackSlug)
  const title = meta.title?.trim() || slug
  const pinned = meta.pinned?.toLowerCase() === "true"
  const source = meta.source?.trim() || "manual"
  const updatedAt = meta.updatedAt?.trim() || undefined

  return {
    slug,
    title,
    content: body,
    pinned,
    source,
    ...(updatedAt ? { updatedAt } : {}),
    filePath,
  }
}

export function serializeMemoryMarkdown(entry: {
  slug: string
  title: string
  content: string
  pinned?: boolean
  source?: MemorySource
  updatedAt?: string
}): string {
  const lines = [
    "---",
    `name: ${entry.slug}`,
    `title: ${formatYamlScalar(entry.title)}`,
  ]
  if (entry.pinned) lines.push("pinned: true")
  if (entry.source) lines.push(`source: ${formatYamlScalar(entry.source)}`)
  if (entry.updatedAt) lines.push(`updatedAt: ${entry.updatedAt}`)
  lines.push("---", "", entry.content.trim(), "")
  return lines.join("\n")
}

function updateMemoryIndex(dir: string, slug: string, title: string): void {
  const indexFile = memoryIndexPath(dir)
  let existing = "# Memory\n"
  try {
    existing = fs.readFileSync(indexFile, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
  }
  const pointer = `(${slug}.md)`
  const entryLine = `- [${title.replace(/[\r\n]+/g, " ").trim()}](${slug}.md)`
  const lines = existing.replace(/\r\n/g, "\n").split("\n")
  let replaced = false
  const nextLines = lines.map((line) => {
    if (line.includes(pointer)) {
      replaced = true
      return entryLine
    }
    return line
  })
  let nextText: string
  if (replaced) {
    nextText = nextLines.join("\n").replace(/\s*$/, "\n")
  } else {
    nextText = existing.replace(/\s*$/, "") + `\n${entryLine}\n`
  }
  writeFileAtomic(indexFile, nextText, 0o600)
}

function removeFromMemoryIndex(dir: string, slug: string): void {
  const indexFile = memoryIndexPath(dir)
  let existing: string
  try {
    existing = fs.readFileSync(indexFile, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return
    throw err
  }
  const pointer = `(${slug}.md)`
  const kept = existing
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !line.includes(pointer))
    .join("\n")
    .replace(/\s*$/, "\n")
  writeFileAtomic(indexFile, kept, 0o600)
}

export function listMemories(opts: { dir?: string } = {}): MemoryEntry[] {
  const dir = memoryDirOf(opts)
  let files: string[]
  try {
    files = fs.readdirSync(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
    throw new PulseError(`Could not list memories in ${dir}.`)
  }
  const out: MemoryEntry[] = []
  for (const name of files) {
    if (!name.endsWith(".md") || name === "MEMORY.md") continue
    const filePath = path.join(dir, name)
    try {
      if (!fs.statSync(filePath).isFile()) continue
      const raw = fs.readFileSync(filePath, "utf8")
      const entry = parseMemoryMarkdown(raw, name.slice(0, -3), filePath)
      if (entry) out.push(entry)
    } catch {
      // Skip unreadable entries.
    }
  }
  return out.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.updatedAt && b.updatedAt && a.updatedAt !== b.updatedAt) {
      return b.updatedAt.localeCompare(a.updatedAt)
    }
    return a.slug.localeCompare(b.slug)
  })
}

export function getMemory(slug: string, opts: { dir?: string } = {}): MemoryEntry | null {
  const dir = memoryDirOf(opts)
  const cleanSlug = safeMemorySlug(slug)
  const filePath = memoryFilePath(dir, cleanSlug)
  let raw: string
  try {
    raw = fs.readFileSync(filePath, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
    throw new PulseError(`Could not read memory "${cleanSlug}".`)
  }
  return parseMemoryMarkdown(raw, cleanSlug, filePath)
}

export function upsertMemory(
  input: {
    slug?: string
    title: string
    content: string
    pinned?: boolean
    source?: MemorySource
    overwrite?: boolean
    updatedAt?: string
  },
  opts: { dir?: string } = {},
): MemoryEntry {
  const dir = memoryDirOf(opts)
  const title = input.title.trim()
  const content = input.content.trim()
  if (!title) throw new PulseError("Memory title is required.")
  if (!content) throw new PulseError("Memory content is required.")

  const slug = safeMemorySlug(input.slug ?? title)
  const existing = getMemory(slug, { dir })
  if (existing && input.overwrite === false) {
    throw new PulseError(`Memory "${slug}" already exists. Pass overwrite to replace it.`)
  }

  const pinned = input.pinned !== undefined ? input.pinned : (existing?.pinned ?? false)
  const source = input.source?.trim() || existing?.source || "manual"
  const updatedAt = input.updatedAt ?? new Date().toISOString()
  const filePath = memoryFilePath(dir, slug)

  const markdown = serializeMemoryMarkdown({ slug, title, content, pinned, source, updatedAt })
  writeFileAtomic(filePath, markdown, 0o600)
  updateMemoryIndex(dir, slug, title)

  return {
    slug,
    title,
    content,
    pinned,
    source,
    updatedAt,
    filePath,
  }
}

export function setMemoryPinned(slug: string, pinned: boolean, opts: { dir?: string } = {}): MemoryEntry {
  const dir = memoryDirOf(opts)
  const existing = getMemory(slug, { dir })
  if (!existing) throw new PulseError(`Memory "${safeMemorySlug(slug)}" not found.`)
  return upsertMemory(
    {
      slug: existing.slug,
      title: existing.title,
      content: existing.content,
      pinned,
      source: existing.source,
      overwrite: true,
    },
    { dir },
  )
}

export function forgetMemory(slug: string, opts: { dir?: string } = {}): boolean {
  const dir = memoryDirOf(opts)
  const cleanSlug = safeMemorySlug(slug)
  const existing = getMemory(cleanSlug, { dir })
  if (!existing) return false

  removeFromMemoryIndex(dir, cleanSlug)
  writeFileAtomic(memoryFilePath(dir, cleanSlug), `---\nname: ${cleanSlug}\n---\n\n(forgotten)\n`, 0o600)
  return true
}

export function forgetMemoriesBySource(
  source: string,
  opts: { dir?: string; keepPinned?: boolean } = {},
): string[] {
  const target = source.trim()
  if (!target) throw new PulseError("Source is required.")
  const dir = memoryDirOf(opts)
  const matches = listMemories({ dir }).filter(
    (m) => m.source === target && !(opts.keepPinned && m.pinned),
  )
  const forgotten: string[] = []
  for (const m of matches) {
    if (forgetMemory(m.slug, { dir })) forgotten.push(m.slug)
  }
  return forgotten
}

function pendingFilePath(dir: string, id: string): string {
  if (!PENDING_ID_RE.test(id)) {
    throw new PulseError(`Invalid pending memory id "${id}".`)
  }
  return path.join(memoryPendingDir(dir), `${id}.json`)
}

export function listPendingMemories(opts: { dir?: string } = {}): PendingMemory[] {
  const dir = memoryDirOf(opts)
  const pdir = memoryPendingDir(dir)
  let files: string[]
  try {
    files = fs.readdirSync(pdir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
    throw new PulseError(`Could not list pending memories in ${pdir}.`)
  }
  const out: PendingMemory[] = []
  for (const name of files) {
    if (!name.endsWith(".json")) continue
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(pdir, name), "utf8")) as Partial<PendingMemory>
      if (
        parsed &&
        typeof parsed.id === "string" &&
        PENDING_ID_RE.test(parsed.id) &&
        typeof parsed.slug === "string" &&
        typeof parsed.title === "string" &&
        typeof parsed.content === "string" &&
        typeof parsed.source === "string" &&
        typeof parsed.createdAt === "number"
      ) {
        out.push({
          id: parsed.id,
          slug: safeMemorySlug(parsed.slug),
          title: parsed.title,
          content: parsed.content,
          source: parsed.source,
          createdAt: parsed.createdAt,
          ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
        })
      }
    } catch {
      // Skip malformed pending JSON files.
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
}

export function proposePendingMemory(
  input: {
    id?: string
    slug?: string
    title: string
    content: string
    source: string
    reason?: string
    createdAt?: number
  },
  opts: { dir?: string } = {},
): PendingMemory {
  const dir = memoryDirOf(opts)
  const title = input.title.trim()
  const content = input.content.trim()
  const source = input.source.trim()
  if (!title) throw new PulseError("Pending memory title is required.")
  if (!content) throw new PulseError("Pending memory content is required.")
  if (!source) throw new PulseError("Pending memory source is required.")

  const slug = safeMemorySlug(input.slug ?? title)
  const createdAt = input.createdAt ?? Date.now()
  const rawId =
    input.id ??
    `${slug.slice(0, 36)}-${createdAt.toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const id = rawId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 64)

  if (!PENDING_ID_RE.test(id)) {
    throw new PulseError(`Invalid pending memory id "${rawId}".`)
  }

  const pending: PendingMemory = {
    id,
    slug,
    title,
    content,
    source,
    createdAt,
    ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
  }
  writeFileAtomic(pendingFilePath(dir, id), JSON.stringify(pending, null, 2) + "\n", 0o600)
  return pending
}

export function approvePendingMemory(
  id: string,
  opts: { dir?: string; overwrite?: boolean } = {},
): MemoryEntry {
  const dir = memoryDirOf(opts)
  const file = pendingFilePath(dir, id)
  let raw: string
  try {
    raw = fs.readFileSync(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new PulseError(`Pending memory "${id}" not found.`)
    }
    throw new PulseError(`Could not read pending memory "${id}".`)
  }

  let pending: PendingMemory
  try {
    pending = JSON.parse(raw) as PendingMemory
  } catch {
    throw new PulseError(`Pending memory "${id}" is not valid JSON.`)
  }

  const slug = safeMemorySlug(pending.slug || pending.title)
  const existing = getMemory(slug, { dir })
  if (existing && !opts.overwrite) {
    throw new PulseError(
      `Existing memory "${slug}" already exists. Re-run approve with overwrite to replace it.`,
    )
  }

  const entry = upsertMemory(
    {
      slug,
      title: pending.title,
      content: pending.content,
      source: pending.source,
      overwrite: true,
    },
    { dir },
  )
  fs.rmSync(file, { force: true })
  return entry
}

export function rejectPendingMemory(id: string, opts: { dir?: string } = {}): boolean {
  const dir = memoryDirOf(opts)
  const file = pendingFilePath(dir, id)
  if (!fs.existsSync(file)) return false
  fs.rmSync(file, { force: true })
  return true
}

function normalizeObservationKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function extractCandidateLines(summary: string): string[] {
  const parts = summary
    .replace(/\r\n/g, "\n")
    .split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.replace(/^[-*]\s+/, "").trim())
    .filter(Boolean)

  const out: string[] = []
  for (const part of parts) {
    if (part.length < 15 || part.length > 260) continue
    if (SECRET_LIKE_RE.test(part)) continue
    out.push(part)
  }
  return out
}

/**
 * Scans recent ok/no-changes runs for recurring durable observations and queues
 * deduplicated proposals in pending/ ONLY. Live memories are never mutated.
 */
export function dreamPendingMemories(
  runs: readonly RunRecord[],
  opts: { dir?: string; now?: () => number; minOccurrences?: number } = {},
): PendingMemory[] {
  const dir = memoryDirOf(opts)
  const minOccurrences = Math.max(2, opts.minOccurrences ?? 2)
  const now = (opts.now ?? Date.now)()

  const eligible = runs.filter(
    (r) => r && (r.result === "ok" || r.result === "no-changes") && typeof r.summary === "string" && r.summary.trim().length > 0,
  )
  if (eligible.length < minOccurrences) return []

  type Bucket = {
    sample: string
    runNames: Set<string>
    count: number
  }
  const buckets = new Map<string, Bucket>()

  for (const run of eligible) {
    const seenInRun = new Set<string>()
    for (const candidate of extractCandidateLines(run.summary)) {
      const key = normalizeObservationKey(candidate)
      if (!key || key.length < 12 || seenInRun.has(key)) continue
      seenInRun.add(key)
      const existing = buckets.get(key)
      if (existing) {
        existing.count++
        existing.runNames.add(run.name)
      } else {
        buckets.set(key, {
          sample: candidate,
          runNames: new Set([run.name]),
          count: 1,
        })
      }
    }
  }

  const liveMemories = listMemories({ dir })
  const pendingMemories = listPendingMemories({ dir })

  const knownSlugs = new Set<string>([
    ...liveMemories.map((m) => m.slug),
    ...pendingMemories.map((m) => m.slug),
  ])
  const knownKeys = new Set<string>([
    ...liveMemories.map((m) => normalizeObservationKey(m.content)),
    ...pendingMemories.map((m) => normalizeObservationKey(m.content)),
  ])

  const created: PendingMemory[] = []
  let seq = 0

  for (const [key, bucket] of buckets.entries()) {
    if (bucket.count < minOccurrences) continue
    if (knownKeys.has(key)) continue

    const titleBase = bucket.sample.length > 60 ? `${bucket.sample.slice(0, 57).trimEnd()}...` : bucket.sample
    const slug = safeMemorySlug(titleBase)
    if (knownSlugs.has(slug)) continue

    const runList = [...bucket.runNames].sort().join(", ")
    const pending = proposePendingMemory(
      {
        id: `dream-${slug.slice(0, 32)}-${(now + seq).toString(36)}`,
        slug,
        title: titleBase,
        content: bucket.sample,
        source: "dream",
        reason: `Observed across ${bucket.count} recent runs (${runList}).`,
        createdAt: now + seq,
      },
      { dir },
    )
    seq++
    knownSlugs.add(slug)
    knownKeys.add(key)
    created.push(pending)
  }

  return created
}
