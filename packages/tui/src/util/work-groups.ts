import type { Message, Part } from "@opencode-ai/sdk/v2"
import { toolDenied, toolFailureLine } from "./tool-display"

// A run reads cleanly when finished work folds into short lines by kind, in plain words:
// "Explored 2 files (calc.py, test_calc.py)", "Edited 1 file (calc.py)",
// "Ran 2 commands (pytest: failed · python3 test_calc.py)". Calls that follow each other fold
// as soon as they finish; a call that is still running keeps its own row, so progress stays
// visible. A failed call is named in the line and its "Failed: …" line stays under it.
// Thinking rows of one stretch of work fold the same way, into one row with the summed time.
// Anything the model wrote, a message from the user, subagents, plans and questions stay as
// they are and end the run.

type Tool = Extract<Part, { type: "tool" }>
type Reasoning = Extract<Part, { type: "reasoning" }>

export type ActivityKind = "explore" | "edit" | "run" | "fetch" | "websearch"

const KINDS: Record<string, ActivityKind> = {
  read: "explore",
  glob: "explore",
  grep: "explore",
  edit: "edit",
  multiedit: "edit",
  write: "edit",
  apply_patch: "edit",
  bash: "run",
  webfetch: "fetch",
  websearch: "websearch",
}

// How many names a line lists before "and N more". Failed calls are always named.
const LISTED = 4
const FAILURES_SHOWN = 3
// A thinking row shorter than this is not shown.
export const THOUGHT_MIN_MS = 2000

export type ActivityItem = { label: string; failed: boolean }

export type ActivityGroup = {
  // The first call of the run; it carries the line.
  id: string
  kind: ActivityKind
  members: string[]
  // "Explored 2 files"
  title: string
  // What the brackets list, and how many names they leave out.
  items: ActivityItem[]
  more: number
  // "Failed: …" lines for the calls that failed, shown under the folded line.
  failures: string[]
  // The whole line as plain text.
  line: string
  // Changes when anything on screen would, so the view can skip identical recomputes.
  key: string
}

export type ThoughtGroup = {
  // The first thought of the stretch; it carries the row.
  id: string
  parts: Reasoning[]
  ms: number
  key: string
}

export type Activity = {
  // Every folded call's part id, mapped to its group.
  groups: Map<string, ActivityGroup>
  // Every finished thought's part id, mapped to the row of its stretch.
  thoughts: Map<string, ThoughtGroup>
  // The last group on screen; it carries the key hint.
  last?: string
}

type Call = {
  // Calls with the same key are one name in the line (a file read three times is one file).
  key: string
  label: string
  // A path, when the label is a file name that may need its folder to be told apart.
  path?: string
  unit: "file" | "search" | "command" | "page" | "websearch"
  failed: boolean
  failure?: string
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

export function short(value: string, max: number) {
  const line = value.split("\n")[0]!.trim()
  return line.length > max ? line.slice(0, max - 1).trimEnd() + "…" : line
}

function segments(value: string) {
  return value.split(/[\\/]+/).filter(Boolean)
}

// The name each path goes by in a line: its file name, with its folder when two files share one.
export function fileLabels(paths: readonly string[]) {
  const names = new Map<string, number>()
  for (const item of new Set(paths)) {
    const name = segments(item).at(-1) ?? item
    names.set(name, (names.get(name) ?? 0) + 1)
  }
  return new Map(
    paths.map((item) => {
      const name = segments(item).at(-1) ?? item
      return [item, names.get(name)! > 1 ? segments(item).slice(-2).join("/") : name]
    }),
  )
}

function count(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`
}

// The last line a command printed says why it failed ("No module named pytest", "1 failed, 1 passed").
export function lastLine(output: unknown) {
  if (typeof output !== "string") return
  return output
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line && !/^<\/?shell_metadata>$/.test(line))
}

function describe(part: Tool): Call[] {
  const state = part.state
  if (state.status !== "completed" && state.status !== "error") return []
  const input = (state.input ?? {}) as Record<string, unknown>
  const metadata = (state.metadata ?? {}) as Record<string, unknown>
  const error = state.status === "error" ? state.error : undefined
  const outcome = { failed: error !== undefined, failure: toolFailureLine(error) }
  const file = text(input.filePath) ?? text(input.file_path) ?? text(input.path)
  switch (part.tool) {
    case "read":
    case "edit":
    case "multiedit":
    case "write":
      return [
        { key: file ?? part.id, label: file ? segments(file).at(-1)! : "a file", path: file, unit: "file", ...outcome },
      ]
    case "apply_patch": {
      const files = Array.isArray(metadata.files) ? metadata.files : []
      const paths = files.flatMap((item) => text((item as Record<string, unknown> | null)?.filePath) ?? [])
      if (!paths.length) return [{ key: part.id, label: "a patch", unit: "file", ...outcome }]
      return paths.map((item) => ({ key: item, label: segments(item).at(-1)!, path: item, unit: "file", ...outcome }))
    }
    case "glob":
    case "grep": {
      const pattern = text(input.pattern)
      return [
        {
          key: `${part.tool}:${pattern ?? part.id}`,
          label: pattern ? `"${short(pattern, 32)}"` : "a search",
          unit: "search",
          ...outcome,
        },
      ]
    }
    case "bash": {
      const label = short(text(input.command) ?? text(input.description) ?? "a command", 48)
      // A command that ran and exited with an error is a failed command too.
      const exit = typeof metadata.exit === "number" && metadata.exit !== 0 ? metadata.exit : undefined
      if (error === undefined && exit !== undefined)
        return [
          {
            key: part.id,
            label,
            unit: "command",
            failed: true,
            failure: toolFailureLine(lastLine(metadata.output)) ?? `Failed: exit code ${exit}`,
          },
        ]
      return [{ key: part.id, label, unit: "command", ...outcome }]
    }
    case "webfetch": {
      const url = text(input.url)
      const host = (() => {
        try {
          return url ? new URL(url).host : undefined
        } catch {
          return
        }
      })()
      return [{ key: url ?? part.id, label: host || (url ? short(url, 40) : "a page"), unit: "page", ...outcome }]
    }
    case "websearch": {
      const query = text(input.query)
      return [{ key: part.id, label: query ? `"${short(query, 40)}"` : "a search", unit: "websearch", ...outcome }]
    }
  }
  return []
}

function title(kind: ActivityKind, calls: readonly Call[]) {
  const n = (unit: Call["unit"]) => calls.filter((call) => call.unit === unit).length
  if (kind === "edit") return `Edited ${count(n("file"), "file", "files")}`
  if (kind === "run") return `Ran ${count(n("command"), "command", "commands")}`
  if (kind === "fetch") return `Fetched ${count(n("page"), "page", "pages")}`
  if (kind === "websearch")
    return n("websearch") === 1 ? "Searched the web once" : `Searched the web ${n("websearch")} times`
  const phrases = [
    n("file") ? `explored ${count(n("file"), "file", "files")}` : "",
    n("search") ? `searched ${count(n("search"), "time", "times")}` : "",
  ]
    .filter(Boolean)
    .join(", ")
  return phrases.charAt(0).toUpperCase() + phrases.slice(1)
}

function build(kind: ActivityKind, parts: readonly Tool[]): ActivityGroup {
  // One entry per name, in order of first use; it failed if any call for it failed.
  const calls = new Map<string, Call>()
  const failures: string[] = []
  for (const part of parts) {
    for (const call of describe(part)) {
      const seen = calls.get(call.key)
      if (seen) seen.failed ||= call.failed
      else calls.set(call.key, { ...call })
      if (call.failure && !failures.includes(call.failure)) failures.push(call.failure)
    }
  }
  const list = [...calls.values()]
  const labels = fileLabels(list.flatMap((call) => call.path ?? []))
  for (const call of list) if (call.path) call.label = labels.get(call.path)!

  const keep = new Set(list.flatMap((call, index) => (call.failed ? [index] : [])))
  for (let index = 0; index < list.length && keep.size < LISTED; index++) keep.add(index)
  const items = list.flatMap((call, index) => (keep.has(index) ? [{ label: call.label, failed: call.failed }] : []))
  const more = list.length - items.length
  const separator = kind === "run" || kind === "websearch" ? " · " : ", "
  const heading = title(kind, list)
  const listed = items.map((item) => (item.failed ? `${item.label}: failed` : item.label)).join(separator)
  const line = `${heading} (${listed}${more ? ` and ${more} more` : ""})`
  const shown =
    failures.length > FAILURES_SHOWN
      ? [...failures.slice(0, FAILURES_SHOWN), `and ${failures.length - FAILURES_SHOWN} more failed`]
      : failures
  const members = parts.map((part) => part.id)
  return {
    id: members[0]!,
    kind,
    members,
    title: heading,
    items,
    more,
    failures: shown,
    line,
    key: [members[0], members.length, line, ...shown].join("\n"),
  }
}

function groupable(part: Tool) {
  const kind = KINDS[part.tool]
  if (!kind) return
  if (part.state.status === "completed") return kind
  // A call that was turned down keeps its own struck-through row.
  if (part.state.status === "error" && !toolDenied(part.state.error, part.state.metadata)) return kind
}

function live(part: Tool) {
  return part.state.status === "pending" || part.state.status === "running"
}

export function groupActivity(
  messages: readonly Message[],
  parts: Readonly<Record<string, readonly Part[] | undefined>>,
): Activity {
  const out: Activity = { groups: new Map(), thoughts: new Map() }
  let run: { kind: ActivityKind; parts: Tool[] } | undefined
  let stretch: Reasoning[] = []

  const endRun = () => {
    if (run) {
      const group = build(run.kind, run.parts)
      for (const id of group.members) out.groups.set(id, group)
      out.last = group.id
    }
    run = undefined
  }
  const endStretch = () => {
    if (stretch.length) {
      const ms = stretch.reduce(
        (sum, part) => sum + Math.max(0, (part.time.end ?? part.time.start) - part.time.start),
        0,
      )
      const thought = { id: stretch[0]!.id, parts: stretch, ms, key: `${stretch[0]!.id}\n${stretch.length}\n${ms}` }
      for (const part of stretch) out.thoughts.set(part.id, thought)
    }
    stretch = []
  }

  for (const message of messages) {
    // A message from the user, or a compaction notice, is a line on screen: nothing folds across it.
    if (message.role !== "assistant" || message.summary) {
      endRun()
      endStretch()
      continue
    }
    for (const part of parts[message.id] ?? []) {
      if (part.type === "text") {
        if (!part.text.trim()) continue
        endRun()
        endStretch()
        continue
      }
      if (part.type === "reasoning") {
        // A thought still being written keeps its own live row and joins the stretch when it ends.
        if (part.time.end !== undefined && part.text.replace("[REDACTED]", "").trim()) stretch.push(part)
        continue
      }
      if (part.type !== "tool") continue
      const kind = groupable(part)
      if (!kind) {
        // A running call of the same kind stays visible under the line and joins it when it ends.
        if (run && live(part) && KINDS[part.tool] === run.kind) continue
        endRun()
        continue
      }
      if (run && run.kind !== kind) endRun()
      run ??= { kind, parts: [] }
      run.parts.push(part)
    }
  }
  endRun()
  endStretch()
  return out
}
