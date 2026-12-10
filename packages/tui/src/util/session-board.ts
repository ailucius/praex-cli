// Stage 2 item 12 (5 Dec): the session board behind ctrl+x l and /sessions. Sessions waiting on you
// come first (with what they ask), then running ones, then ones that finished since you last looked,
// then pinned, then the rest by day. Pure, so the order is tested without a terminal.
//
// A subagent's request or work counts for the top-level session it belongs to, because that is
// where you answer it. Live state only exists for sessions this process runs; sessions other
// terminals run show in their day group.

import { Locale } from "./locale"

export type BoardSession = {
  id: string
  title: string
  parentID?: string
  time: { updated: number }
  metadata?: Readonly<Record<string, unknown>>
}
export type BoardPermission = {
  permission: string
  patterns?: readonly string[]
  metadata?: Readonly<Record<string, unknown>>
}
export type BoardQuestion = { questions: readonly { question: string; header?: string }[] }
export type BoardStatus = { type: string }

export type BoardState = "needs" | "working" | "done" | "idle"
export type BoardRow = {
  id: string
  group: string
  state: BoardState
  // What the first waiting request asks, in a few words, and how many are waiting in all.
  ask?: string
  waiting?: number
}

export type BoardInput = {
  // Every known session, subagents included (they are used to find the top-level session).
  sessions: readonly BoardSession[]
  // Top-level session IDs to show, in display order. IDs not found in sessions are skipped.
  order: readonly string[]
  status: Readonly<Record<string, BoardStatus | undefined>>
  permission: Readonly<Record<string, readonly BoardPermission[] | undefined>>
  question: Readonly<Record<string, readonly BoardQuestion[] | undefined>>
  pinned: readonly string[]
  // Session ID -> the session's updated time when you last had it on screen.
  seen: Readonly<Record<string, number>>
  now: number
}

export const BOARD_GROUP = {
  needs: "Needs you",
  working: "Working",
  done: "Done",
  pinned: "Pinned",
  today: "Today",
} as const

// A finished session stays under Done this long if you never open it, then drops to its day.
export const DONE_WINDOW_MS = 12 * 60 * 60 * 1000

const MAX_ASK = 60

// Same width as the folder name had, so the footer column keeps its size.
export const FOOTER_WIDTH = 20

// 10 Dec: how long a scheduled run can go on: the runner's 60 minute limit plus 10 minutes (its stale lock age).
export const SCHEDULED_RUN_MS = 70 * 60 * 1000

const SCHEDULE_PREFIX = "schedule:"

function scheduleName(s: Pick<BoardSession, "metadata">) {
  const source = s.metadata?.source
  if (typeof source !== "string" || !source.startsWith(SCHEDULE_PREFIX)) return undefined
  return source.slice(SCHEDULE_PREFIX.length) || undefined
}

// 10 Dec: label for sessions started by `praex schedule` (metadata.source = "schedule:<name>").
export function scheduleLabel(s: Pick<BoardSession, "metadata">): string | undefined {
  const name = scheduleName(s)
  return name ? `scheduled \u00b7 ${name}` : undefined
}

function clip(text: string, max = MAX_ASK) {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > max ? line.slice(0, max - 1) + "…" : line
}

function lastSegment(file: string) {
  const parts = file.split(/[\\/]/).filter(Boolean)
  return parts.length > 2 ? parts.slice(-2).join("/") : parts.join("/") || file
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined
}

export function describePermission(request: BoardPermission): string {
  const first = request.patterns?.find((x) => typeof x === "string" && x.trim())
  const meta = request.metadata ?? {}
  switch (request.permission) {
    case "bash":
      return clip(`Run ${text(meta.command) ?? first ?? "a command"}`)
    case "edit": {
      const file = text(meta.filepath) ?? first
      return clip(file ? `Edit ${lastSegment(file)}` : "Edit a file")
    }
    case "read": {
      const file = text(meta.filePath) ?? text(meta.filepath) ?? first
      return clip(file ? `Read ${lastSegment(file)}` : "Read a file")
    }
    case "webfetch":
      return clip(`Fetch ${text(meta.url) ?? first ?? "a web page"}`)
    case "websearch":
      return clip(`Search the web${first ? ` for ${first}` : ""}`)
    case "external_directory":
      return clip(first ? `Open ${first.replace(/\/\*+$/, "")}` : "Open a folder outside the project")
    case "doom_loop":
      return "Continue after repeated failures"
    case "task":
      return "Start a subagent"
    default:
      return clip(first ? `${request.permission} ${first}` : `Allow ${request.permission}`)
  }
}

export function describeQuestion(request: BoardQuestion): string {
  const first = request.questions[0]
  if (!first) return "Answer a question"
  return clip(`Answer: ${first.question || first.header || "a question"}`)
}

export function dayLabel(updated: number, now: number) {
  const day = new Date(updated).toDateString()
  return day === new Date(now).toDateString() ? BOARD_GROUP.today : day
}

// Top-level session for each known session ID; a broken or looping parent chain stops where it breaks.
export function rootIndex(sessions: readonly BoardSession[]) {
  const byID = new Map(sessions.map((x) => [x.id, x]))
  const roots = new Map<string, string>()
  for (const session of sessions) {
    let current = session
    for (let hop = 0; hop < 32 && current.parentID; hop++) {
      const parent = byID.get(current.parentID)
      if (!parent) break
      current = parent
    }
    roots.set(session.id, current.id)
  }
  return roots
}

type Live = { busy: boolean; asks: string[] }

function liveByRoot(input: BoardInput) {
  const roots = rootIndex(input.sessions)
  const live = new Map<string, Live>()
  const entry = (id: string) => {
    const root = roots.get(id) ?? id
    let item = live.get(root)
    if (!item) live.set(root, (item = { busy: false, asks: [] }))
    return item
  }
  for (const [id, list] of Object.entries(input.permission)) {
    if (!list?.length) continue
    entry(id).asks.push(...list.map(describePermission))
  }
  for (const [id, list] of Object.entries(input.question)) {
    if (!list?.length) continue
    entry(id).asks.push(...list.map(describeQuestion))
  }
  for (const [id, status] of Object.entries(input.status)) {
    if (status?.type === "busy" || status?.type === "retry") entry(id).busy = true
  }
  return live
}

export function sessionBoard(input: BoardInput): BoardRow[] {
  const byID = new Map(input.sessions.filter((x) => x.parentID === undefined).map((x) => [x.id, x]))
  const ids = [...new Set(input.order)].filter((id) => byID.has(id))
  const live = liveByRoot(input)
  const pinned = new Map(input.pinned.map((id, i) => [id, i]))
  const updated = (id: string) => byID.get(id)!.time.updated
  const newest = (a: string, b: string) => updated(b) - updated(a)

  const state = (id: string): BoardState => {
    const item = live.get(id)
    if (item?.asks.length) return "needs"
    if (item?.busy) return "working"
    // 10 Dec: a scheduled run goes on in another process, so it has no live status here. Its session gets
    // metadata.ended when the run is over (run.ts); until then, within the run's time limit, it is still working.
    const session = byID.get(id)!
    if (scheduleName(session) && typeof session.metadata?.ended !== "number" && input.now - updated(id) < SCHEDULED_RUN_MS)
      return "working"
    const seen = input.seen[id]
    if (seen !== undefined && updated(id) > seen && input.now - updated(id) < DONE_WINDOW_MS) return "done"
    // 10 Dec: a scheduled run always runs in another process, so it has no live status here; until you open it,
    // it counts as finished for DONE_WINDOW_MS after its last update.
    if (seen === undefined || updated(id) > seen) {
      if (scheduleName(byID.get(id)!) && input.now - updated(id) < DONE_WINDOW_MS) return "done"
    }
    return "idle"
  }
  const states = new Map(ids.map((id) => [id, state(id)]))
  const pick = (s: BoardState) => ids.filter((id) => states.get(id) === s)

  const rows: BoardRow[] = []
  for (const id of pick("needs").toSorted(newest)) {
    const asks = live.get(id)!.asks
    rows.push({ id, group: BOARD_GROUP.needs, state: "needs", ask: asks[0], waiting: asks.length })
  }
  for (const id of pick("working").toSorted(newest)) rows.push({ id, group: BOARD_GROUP.working, state: "working" })
  for (const id of pick("done").toSorted(newest)) rows.push({ id, group: BOARD_GROUP.done, state: "done" })
  const idle = pick("idle")
  for (const id of idle.filter((id) => pinned.has(id)).toSorted((a, b) => pinned.get(a)! - pinned.get(b)!))
    rows.push({ id, group: BOARD_GROUP.pinned, state: "idle" })
  for (const id of idle.filter((id) => !pinned.has(id)))
    rows.push({ id, group: dayLabel(updated(id), input.now), state: "idle" })
  return rows
}

// Top-level sessions other than `current` that wait on you, for the hint under the prompt.
export function sessionsNeedingYou(input: Omit<BoardInput, "order" | "pinned" | "seen" | "now">, current?: string) {
  const roots = rootIndex(input.sessions)
  const currentRoot = current ? (roots.get(current) ?? current) : undefined
  const tops = new Set(input.sessions.filter((x) => x.parentID === undefined).map((x) => x.id))
  const waiting = new Set<string>()
  for (const source of [input.permission, input.question]) {
    for (const [id, list] of Object.entries(source)) {
      if (!list?.length) continue
      const root = roots.get(id) ?? id
      if (root !== currentRoot && tops.has(root)) waiting.add(root)
    }
  }
  return [...waiting]
}

// The seen map kept on disk, newest first, at most `limit`. Not pruned by "sessions that exist": the file is shared
// by every project, while the session list only holds the current project's, so that would forget the others'.
// Deleted sessions are dropped when the delete event arrives.
export function pruneSeen(seen: Readonly<Record<string, number>>, limit = 500) {
  return Object.fromEntries(
    Object.entries(seen)
      .filter(([, at]) => typeof at === "number" && Number.isFinite(at))
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, limit),
  )
}

// 10 Dec: footer text of a row: the schedule label when there is one, else the folder name, both clipped to FOOTER_WIDTH.
export function boardFooter(s: Pick<BoardSession, "metadata">, folder: string): string {
  return Locale.truncate(scheduleLabel(s) ?? folder, FOOTER_WIDTH)
}
