import fs from "node:fs"
import path from "node:path"
import { Database } from "bun:sqlite"
import { DatabaseBusy } from "@opencode-ai/core/database/busy"
import { Global } from "@opencode-ai/core/global"
import { ScheduleError } from "./grammar"

export type ScheduleScope = "read-only" | "workspace" | "full"

export type Schedule = {
  name: string
  prompt: string
  at: string
  dir: string
  branch: string
  model?: string
  scope?: ScheduleScope
  quiet: boolean
  bin: string
  path: string
  created: number
  // 10 Dec: the XDG folders set when the schedule was added, pinned in the OS entry so the timer reads the same store.
  // Older records have none.
  xdg?: Partial<Record<XdgName, string>>
}

export const XDG_NAMES = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const
export type XdgName = (typeof XDG_NAMES)[number]

export type RunResult = "ok" | "no-changes" | "failed" | "timeout" | "skipped"

export type RunSource = "schedule" | "trigger" | "telegram" | "slack" | "imap" | "manual"

export type RunRecord = {
  name: string
  started: number
  ended: number
  result: RunResult
  exitCode: number | null
  sessionID: string | null
  branch: string | null
  filesChanged: number
  refused: number
  summary: string
  reason?: string
  dir?: string
  model?: string
  costUsd?: number
  source?: RunSource
  triggerId?: string
  scope?: ScheduleScope
}

// 10 Dec: paths are functions so a test or a changed Global is read at call time.
export const SchedulePaths = {
  schedules: () => path.join(Global.Path.config, "schedules.json"),
  runs: () => path.join(Global.Path.data, "schedule", "runs.jsonl"),
  logs: () => path.join(Global.Path.data, "schedule", "logs"),
  locks: () => path.join(Global.Path.state, "schedule"),
  worktrees: () => path.join(Global.Path.data, "schedule", "worktrees"),
}

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/

const NAME_MAX = 32

// Atomic write: temp file in the same folder, mode 0600, then rename.
function writeAtomic(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    if (process.platform !== "win32") fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

/**
 * The schedules in the store. An entry with an invalid name throws, unless `onInvalid` is given: then it is reported
 * there and left out (uninstall removes what it can).
 */
export function loadSchedules(
  file: string = SchedulePaths.schedules(),
  opts: { onInvalid?: (message: string) => void } = {},
): Schedule[] {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
    throw new ScheduleError(`Could not read the schedules file ${file}.`)
  }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new ScheduleError(`The schedules file ${file} is not valid JSON. Fix or delete it.`)
  }
  const list = (data as { schedules?: unknown } | null)?.schedules
  if (!Array.isArray(list)) throw new ScheduleError(`The schedules file ${file} has an unexpected shape. Fix or delete it.`)
  // 10 Dec: names become file and unit names (worktree, lock, OS entry): a bad one is refused before any path is built.
  const valid: Schedule[] = []
  for (const entry of list) {
    const name = entry && typeof entry === "object" ? (entry as { name?: unknown }).name : undefined
    if (typeof name !== "string" || !NAME_RE.test(name)) {
      const shown = typeof name === "string" ? JSON.stringify(name.slice(0, 40)) : "missing"
      if (opts.onInvalid) {
        opts.onInvalid(`Skipped an entry with an invalid name (${shown}) in the schedules file ${file}: nothing was removed for it.`)
        continue
      }
      throw new ScheduleError(
        `The schedules file ${file} has an entry with an invalid name (${shown}). Names use 1 to 32 characters: lowercase letters, digits and hyphens. Fix or remove that entry.`,
      )
    }
    valid.push(entry as Schedule)
  }
  return valid
}

/** Removes the entries named `name` and keeps every other entry as written, also one with an invalid name. */
export function dropSchedule(name: string, file: string = SchedulePaths.schedules()): void {
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as { schedules?: unknown }
  const list = Array.isArray(data?.schedules) ? data.schedules : []
  const kept = list.filter((entry) => !(entry && typeof entry === "object" && (entry as { name?: unknown }).name === name))
  writeAtomic(file, JSON.stringify({ version: 1, schedules: kept }, null, 2) + "\n")
}

export function saveSchedules(list: Schedule[], file: string = SchedulePaths.schedules()): void {
  writeAtomic(file, JSON.stringify({ version: 1, schedules: list }, null, 2) + "\n")
}

function cut(slug: string, max: number) {
  if (slug.length <= max) return slug
  const head = slug.slice(0, max)
  // At a word: if the next char is a hyphen the cut is already on a boundary.
  if (slug[max] === "-") return head
  const i = head.lastIndexOf("-")
  return (i > 0 ? head.slice(0, i) : head).replace(/-+$/, "")
}

export function slugName(prompt: string, taken: readonly string[]): string {
  const slug = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  const base = cut(slug, NAME_MAX) || "schedule"
  if (!taken.includes(base)) return base
  for (let n = 2; ; n++) {
    const suffix = `-${n}`
    const name = (cut(slug, NAME_MAX - suffix.length) || "schedule") + suffix
    if (!taken.includes(name)) return name
  }
}

export const IN_PROGRESS_GIT_FILES = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "rebase-merge",
  "rebase-apply",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
] as const

export type ScheduleLease = {
  owner: string
  pid: number
  started: number
}

// Tracks schedule run owners currently executing inside this process so same-process
// concurrent triggers serialize without holding a SQLite BEGIN IMMEDIATE lock for hours.
export const activeRunOwners = new Map<string, number>()

export function guardDbPath(file: string) {
  return `${file}.guard.sqlite`
}

export function removeGuardDb(file: string) {
  const base = guardDbPath(file)
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    fs.rmSync(base + suffix, { force: true })
  }
}

// A separate SQLite writer lock protects short-lived critical sections (claiming/releasing a schedule lease
// and appending to the shared JSONL history). No user data lives in these files.
export function scheduleLock(file: string, waitMs = 0) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new Database(guardDbPath(file))
  try {
    db.run("PRAGMA busy_timeout = " + waitMs)
    db.run("BEGIN IMMEDIATE")
    return db
  } catch (error) {
    db.close()
    if (DatabaseBusy.isBusy(error)) return
    throw error
  }
}

export function ensureLeaseTable(db: Database) {
  db.run(
    "CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, pid INTEGER NOT NULL, started INTEGER NOT NULL)",
  )
}

export function readLease(db: Database): ScheduleLease | undefined {
  ensureLeaseTable(db)
  const row = db.query("SELECT owner, pid, started FROM lease WHERE id = 1").get() as
    | { owner?: unknown; pid?: unknown; started?: unknown }
    | null
  if (!row || typeof row.owner !== "string" || typeof row.pid !== "number" || typeof row.started !== "number") {
    return undefined
  }
  return { owner: row.owner, pid: row.pid, started: row.started }
}

export function writeLease(db: Database, lease: ScheduleLease) {
  ensureLeaseTable(db)
  db.run("INSERT OR REPLACE INTO lease (id, owner, pid, started) VALUES (1, ?, ?, ?)", [
    lease.owner,
    lease.pid,
    lease.started,
  ])
  db.run("COMMIT")
}

export function clearLease(file: string, owner: string) {
  if (!fs.existsSync(guardDbPath(file))) return
  const db = scheduleLock(file, 5000)
  if (!db) return
  try {
    ensureLeaseTable(db)
    db.run("DELETE FROM lease WHERE id = 1 AND owner = ?", [owner])
    db.run("COMMIT")
  } finally {
    db.close()
  }
}

function history(file: string) {
  try {
    return fs.readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""
    throw new ScheduleError(`Could not read run history at ${file}.`)
  }
}

export function appendRun(rec: RunRecord, file: string = SchedulePaths.runs(), keep = 1000): void {
  using lock = scheduleLock(file, 5000)
  if (!lock) throw new ScheduleError(`Run history is busy at ${file}.`)
  // Serialize append and trimming across different schedules. A torn last line cannot absorb a new record.
  const lines = history(file).split("\n").filter(Boolean)
  lines.push(JSON.stringify(rec))
  writeAtomic(file, lines.slice(-keep).join("\n") + "\n")
}

export function readRuns(opts: { file?: string; name?: string; limit?: number } = {}): RunRecord[] {
  const text = history(opts.file ?? SchedulePaths.runs())
  const out: RunRecord[] = []
  for (const line of text.split("\n")) {
    if (!line) continue
    try {
      const rec = JSON.parse(line) as RunRecord
      if (rec && typeof rec === "object" && (!opts.name || rec.name === opts.name)) out.push(rec)
    } catch {
      // malformed line: skip
    }
  }
  return out.reverse().slice(0, opts.limit ?? 20)
}
