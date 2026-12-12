import type { Part } from "@opencode-ai/sdk/v2"
import { commandOutcome } from "./run-receipt"

// The folded line over a finished turn that used tools: "Worked for 38s" and what the work was,
// "read 2 files, edited 1, ran 2 commands". Shared by the desktop timeline; pure, no Solid.

// A thinking row shorter than this is not shown (the terminal's rule, see packages/tui/src/util/work-groups.ts).
export const THOUGHT_MIN_MS = 2000

type Tool = Extract<Part, { type: "tool" }>
type Reasoning = Extract<Part, { type: "reasoning" }>

const clean = (text: string) => text.replace("[REDACTED]", "").trim()

// The ids of thinking parts to leave out, by the terminal's rule: finished thoughts of one stretch of work
// (everything between two pieces of written reply) count together, and a stretch under THOUGHT_MIN_MS is
// not shown. A thought still being written always shows.
export function shortThoughts(parts: readonly Part[]) {
  const hidden = new Set<string>()
  let stretch: Reasoning[] = []
  const end = () => {
    const ms = stretch.reduce((sum, part) => sum + Math.max(0, (part.time.end ?? part.time.start) - part.time.start), 0)
    if (stretch.length && ms < THOUGHT_MIN_MS) for (const part of stretch) hidden.add(part.id)
    stretch = []
  }
  for (const part of parts) {
    if (part.type === "text") {
      if (part.text.trim()) end()
      continue
    }
    if (part.type !== "reasoning") continue
    if (part.time.end !== undefined && clean(part.text)) stretch.push(part)
  }
  end()
  return hidden
}

export type WorkCounts = {
  read: number
  searched: number
  edited: number
  ran: number
  fetched: number
  webSearched: number
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

// What a turn's tool calls did, counted the way the folded line says it: files once each, calls each time.
export function workCounts(parts: readonly Part[]): WorkCounts {
  const read = new Set<string>()
  const edited = new Set<string>()
  const counts = { searched: 0, ran: 0, fetched: 0, webSearched: 0 }
  for (const part of parts) {
    if (part.type !== "tool") continue
    const state = (part as Tool).state
    if (part.tool === "bash") {
      // The receipt's rule (commandOutcome): a command that failed still ran; one that was turned down, whose
      // program is missing, or that did not finish did not.
      if (state.status !== "completed" && state.status !== "error") continue
      const outcome = commandOutcome(state)
      if (outcome === "ran" || outcome === "failed" || outcome === "exit unknown") counts.ran++
      continue
    }
    if (state.status !== "completed") continue
    const input = (state.input ?? {}) as Record<string, unknown>
    const metadata = (state.metadata ?? {}) as Record<string, unknown>
    const file = text(input.filePath) ?? text(input.file_path) ?? text(input.path)
    switch (part.tool) {
      case "read":
        read.add(file ?? part.id)
        break
      case "glob":
      case "grep":
      case "list":
        counts.searched++
        break
      case "edit":
      case "multiedit":
      case "write":
        edited.add(file ?? part.id)
        break
      case "apply_patch": {
        const files = Array.isArray(metadata.files) ? metadata.files : []
        const paths = files.flatMap((item) => {
          const entry = item as Record<string, unknown> | null
          return text(entry?.movePath) ?? text(entry?.filePath) ?? []
        })
        if (!paths.length) edited.add(part.id)
        for (const path of paths) edited.add(path)
        break
      }
      case "webfetch":
        counts.fetched++
        break
      case "websearch":
        counts.webSearched++
        break
    }
  }
  return { read: read.size, edited: edited.size, ...counts }
}

export type Translate = (key: string, params?: Record<string, string>) => string

// "read 2 files, edited 1, ran 2 commands": only the parts that are not zero. The word "file" is said once:
// after "read 2 files" the edit count stands alone.
export function workSummary(counts: WorkCounts, t: Translate, format: (n: number) => string = String) {
  const plural = (key: string, n: number) => t(`${key}.${n === 1 ? "one" : "other"}`, { count: format(n) })
  const phrases: string[] = []
  if (counts.read) phrases.push(plural("ui.sessionTurn.work.read", counts.read))
  if (counts.searched) phrases.push(plural("ui.sessionTurn.work.searched", counts.searched))
  if (counts.edited)
    phrases.push(
      counts.read
        ? t("ui.sessionTurn.work.editedCount", { count: format(counts.edited) })
        : plural("ui.sessionTurn.work.edited", counts.edited),
    )
  if (counts.ran) phrases.push(plural("ui.sessionTurn.work.ran", counts.ran))
  if (counts.fetched) phrases.push(plural("ui.sessionTurn.work.fetched", counts.fetched))
  if (counts.webSearched) phrases.push(plural("ui.sessionTurn.work.webSearched", counts.webSearched))
  return phrases.join(t("ui.sessionTurn.work.separator"))
}

// "38s", "1m 5s": the same format as "Thought for 12s".
export function workDuration(ms: number, t: Translate, format: (n: number) => string = String) {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return t("ui.message.duration.seconds", { count: format(total) })
  return t("ui.message.duration.minutesSeconds", {
    minutes: format(Math.floor(total / 60)),
    seconds: format(total % 60),
  })
}

// "Worked for 38s"; "Worked" when the turn has no timing.
export function workTitle(ms: number | undefined, t: Translate, format: (n: number) => string = String) {
  if (ms === undefined) return t("ui.sessionTurn.work.titleNoTime")
  return t("ui.sessionTurn.work.title", { duration: workDuration(ms, t, format) })
}
