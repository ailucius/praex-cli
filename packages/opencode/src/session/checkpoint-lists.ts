// 6 Dec 2026: hand-port of upstream #65136 (c9afad6206, "preserve subagent session IDs across compaction") onto our
// runtime. A compaction summary rarely keeps subagent session IDs (measured on this machine: 0 of 46 IDs kept across
// 8 summaries written after subagents existed), so after compacting the agent could no longer continue a subagent
// (task with task_id), stop a running one (cancel), or stop a background command it started. When a compaction lands,
// SessionCompaction stores these lists on the summary's text part (metadata key below); MessageV2 adds the block when
// it builds the model's messages. The block is not part of the summary text, so the UI's "view summary" stays clean
// and the next compaction never copies a stale list: it collects a fresh one.
// Pure module: no runtime imports, so message-v2 can use it without import cycles.

export const METADATA_KEY = "praex_checkpoint_lists"
/** Most recently updated idle direct children kept next to the running ones. */
export const MAX_IDLE = 10
/** Children one checkpoint lists at most, running ones first. */
export const MAX = 20
/** Background commands one checkpoint lists at most. */
export const MAX_COMMANDS = 20
const MAX_TITLE_CHARS = 120
const MAX_COMMAND_CHARS = 160

export type Subagent = { id: string; agent?: string; title?: string; status: "running" | "idle" }
export type Command = { pid: number; command: string; log: string }
export type Lists = { subagents: Subagent[]; commands: Command[] }

export const NOTE =
  "Your subagent sessions and background commands when this checkpoint was written. A subagent counts as running while its task or a background command it started is still going; a running task's result arrives on its own when it finishes, and the cancel tool with the subagent's id stops the task. Continue an idle subagent with the task tool and task_id set to its id. Read a background command's output file to see its progress; stop one with the cancel tool and its pid."

const oneLine = (text: string, max: number) => {
  const clean = text.replace(/[<>]/g, "").replace(/\s+/g, " ").trim()
  // cut by code point, never inside a surrogate pair (a lone surrogate is invalid unicode some providers reject)
  const chars = Array.from(clean)
  return chars.length > max ? chars.slice(0, max - 1).join("").trimEnd() + "…" : clean
}

/** Running children first, then the most recently updated idle ones; `children` must be newest first. */
export function pick(children: Subagent[]): Subagent[] {
  const running = children.filter((child) => child.status === "running")
  const idle = children.filter((child) => child.status === "idle").slice(0, MAX_IDLE)
  return [...running, ...idle].slice(0, MAX).map((child) => ({
    id: child.id,
    ...(child.agent ? { agent: oneLine(child.agent, 40) } : {}),
    ...(child.title && oneLine(child.title, MAX_TITLE_CHARS) ? { title: oneLine(child.title, MAX_TITLE_CHARS) } : {}),
    status: child.status,
  }))
}

export function commands(list: Command[]): Command[] {
  return list.slice(0, MAX_COMMANDS).map((item) => ({
    pid: item.pid,
    command: oneLine(item.command, MAX_COMMAND_CHARS),
    log: item.log,
  }))
}

const isSubagent = (x: unknown): x is Subagent =>
  !!x &&
  typeof x === "object" &&
  typeof (x as Subagent).id === "string" &&
  ((x as Subagent).status === "running" || (x as Subagent).status === "idle")
const isCommand = (x: unknown): x is Command =>
  !!x &&
  typeof x === "object" &&
  typeof (x as Command).pid === "number" &&
  typeof (x as Command).command === "string" &&
  typeof (x as Command).log === "string"

/** The lists stored on a summary text part, or undefined when there are none (or they are damaged). */
export function read(metadata: Record<string, unknown> | undefined): Lists | undefined {
  const raw = metadata?.[METADATA_KEY] as { subagents?: unknown; commands?: unknown } | undefined
  if (!raw || typeof raw !== "object") return undefined
  const subagents = Array.isArray(raw.subagents) ? raw.subagents.filter(isSubagent) : []
  const cmds = Array.isArray(raw.commands) ? raw.commands.filter(isCommand) : []
  if (subagents.length === 0 && cmds.length === 0) return undefined
  return { subagents, commands: cmds }
}

/** Metadata without our key, so it never reaches a provider as provider metadata. */
export function strip<T extends Record<string, unknown> | undefined>(metadata: T): T | undefined {
  if (!metadata || !(METADATA_KEY in metadata)) return metadata
  const { [METADATA_KEY]: _, ...rest } = metadata
  return (Object.keys(rest).length > 0 ? rest : undefined) as T | undefined
}

/** The block the model sees after the summary, or "" when both lists are empty. */
export function format(lists: Lists): string {
  const blocks: string[] = []
  if (lists.subagents.length > 0)
    blocks.push(
      [
        "<subagents>",
        ...lists.subagents.map((item) => {
          const details = [item.agent, item.status].filter(Boolean).join(", ")
          return `- ${item.id} (${details})${item.title ? `: ${item.title}` : ""}`
        }),
        "</subagents>",
      ].join("\n"),
    )
  if (lists.commands.length > 0)
    blocks.push(
      [
        "<background-commands>",
        ...lists.commands.map((item) => `- pid ${item.pid}: ${item.command} (output: ${item.log})`),
        "</background-commands>",
      ].join("\n"),
    )
  if (blocks.length === 0) return ""
  return [NOTE, ...blocks].join("\n")
}

export * as CheckpointLists from "./checkpoint-lists"
