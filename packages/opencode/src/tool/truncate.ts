import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { NodePath } from "@effect/platform-node"
import { Cause, Duration, Effect, Layer, Option, Schedule, Context } from "effect"
import path from "path"
import type { Agent } from "../agent/agent"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { evaluate } from "@/permission/evaluate"
import { Config } from "@/config/config"
import { Identifier } from "../id/id"
import { ToolID } from "./schema"
import { TRUNCATION_DIR } from "./truncation-dir"

const RETENTION = Duration.days(7)

export const MAX_LINES = 2000
export const MAX_BYTES = 50 * 1024
export const DIR = TRUNCATION_DIR
export const GLOB = path.join(TRUNCATION_DIR, "*")

export type Result = { content: string; truncated: false } | { content: string; truncated: true; outputPath: string }

export interface Options {
  maxLines?: number
  maxBytes?: number
  direction?: "head" | "head-only" | "tail" | "middle"
}

/**
 * What is kept of a long text: the start (`head`) and the end (`tail`), with the middle left out.
 * `removed` is what was left out, in `unit`; `lines` and `bytes` are the size of the whole text.
 */
export interface Clip {
  cut: boolean
  head: string
  tail: string
  removed: number
  removedLines?: number
  removedBytes?: number
  unit: "lines" | "bytes"
  lines: number
  bytes: number
}

// Preserve ~40% of the budget for the start and ~60% for the end, where compiler and test errors live.
export const HEAD_RATIO = 0.4

const size = (text: string) => Buffer.byteLength(text, "utf-8")

// The longest start of `text` that fits in `bytes` bytes, cut on a character boundary.
function prefixOf(text: string, bytes: number) {
  const buf = Buffer.from(text, "utf-8")
  if (buf.length <= bytes) return text
  let end = bytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString("utf-8")
}

// The longest end of `text` that fits in `bytes` bytes, cut on a character boundary.
function suffixOf(text: string, bytes: number) {
  const buf = Buffer.from(text, "utf-8")
  if (buf.length <= bytes) return text
  let start = buf.length - bytes
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
  return buf.subarray(start).toString("utf-8")
}

function newlines(text: string) {
  let count = 0
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++
  return count
}

// Whole lines from the start. If not even the first line fits in the byte budget, the part of it that fits.
function takeHead(lines: string[], maxLines: number, maxBytes: number) {
  if (maxLines <= 0 || maxBytes <= 0) return { text: "", count: 0, hitBytes: false, partial: false }
  const out: string[] = []
  let bytes = 0
  let hitBytes = false
  let partial = false
  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const next = size(lines[i]) + (i > 0 ? 1 : 0)
    if (bytes + next > maxBytes) {
      hitBytes = true
      if (i === 0) {
        out.push(prefixOf(lines[0], maxBytes))
        partial = true
      }
      break
    }
    out.push(lines[i])
    bytes += next
  }
  return { text: out.join("\n"), count: out.length, hitBytes, partial }
}

// Whole lines from the end. If not even the last line fits in the byte budget, the part of it that fits.
function takeTail(lines: string[], maxLines: number, maxBytes: number) {
  if (maxLines <= 0 || maxBytes <= 0) return { text: "", count: 0, hitBytes: false, partial: false }
  const out: string[] = []
  let bytes = 0
  let hitBytes = false
  let partial = false
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const next = size(lines[i]) + (out.length > 0 ? 1 : 0)
    if (bytes + next > maxBytes) {
      hitBytes = true
      if (out.length === 0) {
        out.push(suffixOf(lines[i], maxBytes))
        partial = true
      }
      break
    }
    out.unshift(lines[i])
    bytes += next
  }
  return { text: out.join("\n"), count: out.length, hitBytes, partial }
}

// Reserve ~40% of the budget for the start and ~60% for the end so trailing stack traces and test failures stay intact.
// `start` is where the text begins, `end` is the text the tail is taken from. When both are the whole text, the tail
// skips what the head took; when `end` is only the most recent part of a longer text, it cannot overlap the head.
// `lines` and `bytes` are the totals of the whole text.
function split(start: string[], end: string[], maxLines: number, maxBytes: number, lines: number, bytes: number): Clip {
  const head = takeHead(start, Math.floor(maxLines * HEAD_RATIO), Math.floor(maxBytes * HEAD_RATIO))
  const rest =
    start !== end
      ? end
      : head.partial
        ? [end[0].slice(head.text.length), ...end.slice(1)]
        : end.slice(head.count)
  const tail = takeTail(rest, maxLines - head.count, maxBytes - size(head.text))
  // Head and tail together keep every line whole: only the newline between them would be left out, so the text is
  // returned as it is, the same as under the limits.
  if (start === end && !head.partial && !tail.partial && head.count + tail.count === start.length) {
    return {
      cut: false,
      head: start.join("\n"),
      tail: "",
      removed: 0,
      removedLines: 0,
      removedBytes: 0,
      unit: "lines",
      lines,
      bytes,
    }
  }
  const hitBytes = head.hitBytes || tail.hitBytes
  const removedBytes = Math.max(0, bytes - size(head.text) - size(tail.text))
  const removedLines = Math.max(0, lines - head.count - tail.count)
  return {
    cut: true,
    head: head.text,
    tail: tail.text,
    removed: hitBytes ? removedBytes : removedLines,
    removedLines,
    removedBytes,
    unit: hitBytes ? "bytes" : "lines",
    lines,
    bytes,
  }
}

function cut(text: string, maxLines: number, maxBytes: number): Clip {
  const lines = text.split("\n")
  const bytes = size(text)
  if (lines.length <= maxLines && bytes <= maxBytes) {
    return {
      cut: false,
      head: text,
      tail: "",
      removed: 0,
      removedLines: 0,
      removedBytes: 0,
      unit: "lines",
      lines: lines.length,
      bytes,
    }
  }
  return split(lines, lines, maxLines, maxBytes, lines.length, bytes)
}

/** Keeps the start and the end of `text` within the limits and says how much was left out. */
export function clip(text: string, maxLines: number, maxBytes: number): Clip {
  const out = collector(maxLines, maxBytes)
  out.push(text)
  return out.done()
}

/**
 * Same result as `clip` for text that arrives in pieces, with bounded memory: it keeps the first `maxBytes` bytes,
 * the most recent `2 * maxBytes` bytes (or the last piece, if that is bigger) and running totals.
 */
export function collector(maxLines: number, maxBytes: number) {
  const keep = maxBytes * 2
  let head = ""
  let headBytes = 0
  let headFull = false
  const window: { text: string; size: number }[] = []
  let used = 0
  let dropped = false
  let bytes = 0
  let breaks = 0

  const recent = () => window.map((item) => item.text).join("")

  return {
    push(chunk: string) {
      if (!chunk) return
      const next = size(chunk)
      bytes += next
      breaks += newlines(chunk)

      if (!headFull) {
        const room = maxBytes - headBytes
        const part = next <= room ? chunk : prefixOf(chunk, room)
        head += part
        headBytes += size(part)
        // Once a piece did not fit whole, the head is full: adding later pieces would leave a gap after the cut.
        if (next > room) headFull = true
      }

      let item = { text: chunk, size: next }
      if (next > keep) {
        // Only the end of this piece is kept, so nothing before it can stay in the window without a gap.
        const text = suffixOf(chunk, keep)
        item = { text, size: size(text) }
        window.length = 0
        used = 0
        dropped = true
      }
      window.push(item)
      used += item.size
      while (window.length > 1 && used - window[0].size >= keep) {
        used -= window.shift()!.size
        dropped = true
      }
    },
    /** The most recent output: all of it until some was dropped, then about the last `2 * maxBytes` bytes. */
    recent,
    done(): Clip {
      const text = recent()
      if (!dropped) return cut(text, maxLines, maxBytes)
      return split(head.split("\n"), text.split("\n"), maxLines, maxBytes, breaks + 1, bytes)
    },
  }
}

export function formatBytes(bytes: number) {
  return bytes < 1024
    ? `${bytes} bytes`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** The one line that says how much of a long text was left out. */
export function marker(clip: Clip) {
  const n = clip.removed
  const unit = clip.unit === "lines" ? (n === 1 ? "line" : "lines") : n === 1 ? "byte" : "bytes"
  const lines = clip.lines === 1 ? "1 line" : `${clip.lines} lines`
  const total = formatBytes(clip.bytes)
  return `...${n} ${unit} truncated (full output: ${lines}, ${total})...`
}

/** Divider inserted between preserved segments with exact omitted counts and saved output path. */
export function divider(clip: Clip, outputPath?: string) {
  const omitted: string[] = []
  if (clip.removedLines !== undefined && clip.removedLines > 0) {
    omitted.push(clip.removedLines === 1 ? "1 line" : `${clip.removedLines} lines`)
  }
  if (clip.removedBytes !== undefined && clip.removedBytes > 0) {
    omitted.push(formatBytes(clip.removedBytes))
  }
  const omittedNote = omitted.length > 0 ? ` (${omitted.join(", ")} omitted)` : ""
  if (!outputPath) return `${marker(clip)}${omittedNote}`
  return `${marker(clip)}\nFull output saved to: ${outputPath}${omittedNote}`
}

function hasTaskTool(agent?: Agent.Info) {
  if (!agent?.permission) return false
  return evaluate("task", "*", agent.permission).action !== "deny"
}

export interface Interface {
  readonly cleanup: () => Effect.Effect<void>
  readonly write: (text: string) => Effect.Effect<string>
  /**
   * Returns output unchanged when it fits within the limits, otherwise writes the full text
   * to the truncation directory and returns a preview plus a hint to inspect the saved file.
   */
  readonly output: (text: string, options?: Options, agent?: Agent.Info) => Effect.Effect<Result>
  /**
   * Resolved truncation limits: values from `tool_output` in opencode config, or MAX_LINES / MAX_BYTES if unset.
   */
  readonly limits: () => Effect.Effect<{ maxLines: number; maxBytes: number }>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Truncate") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service

    const cleanup = Effect.fn("Truncate.cleanup")(function* () {
      const cutoff = Identifier.timestamp(
        Identifier.create("tool", "ascending", Date.now() - Duration.toMillis(RETENTION)),
      )
      const entries = yield* fs.readDirectory(TRUNCATION_DIR).pipe(
        Effect.map((all) => all.filter((name) => name.startsWith("tool_"))),
        Effect.catch(() => Effect.succeed([])),
      )
      for (const entry of entries) {
        if (Identifier.timestamp(entry) >= cutoff) continue
        yield* fs.remove(path.join(TRUNCATION_DIR, entry)).pipe(Effect.catch(() => Effect.void))
      }
    })

    const write = Effect.fn("Truncate.write")(function* (text: string) {
      const file = path.join(TRUNCATION_DIR, ToolID.ascending())
      yield* fs.ensureDir(TRUNCATION_DIR).pipe(Effect.orDie)
      yield* fs.writeFileString(file, text).pipe(Effect.orDie)
      return file
    })

    const limits = Effect.fn("Truncate.limits")(function* () {
      const configSvc = yield* Effect.serviceOption(Config.Service)
      if (Option.isNone(configSvc)) return { maxLines: MAX_LINES, maxBytes: MAX_BYTES }
      const cfg = yield* configSvc.value.get().pipe(Effect.catch(() => Effect.succeed(undefined)))
      return {
        maxLines: cfg?.tool_output?.max_lines ?? MAX_LINES,
        maxBytes: cfg?.tool_output?.max_bytes ?? MAX_BYTES,
      }
    })

    const output = Effect.fn("Truncate.output")(function* (text: string, options: Options = {}, agent?: Agent.Info) {
      const resolved = yield* limits()
      const maxLines = options.maxLines ?? resolved.maxLines
      const maxBytes = options.maxBytes ?? resolved.maxBytes
      const direction = options.direction ?? "middle"
      const lines = text.split("\n")
      const totalBytes = Buffer.byteLength(text, "utf-8")

      if (lines.length <= maxLines && totalBytes <= maxBytes) {
        return { content: text, truncated: false } as const
      }

      const hint = (file: string) =>
        hasTaskTool(agent)
          ? `The tool call succeeded but the output was truncated. Full output saved to: ${file}\nUse the Task tool to have explore agent process this file with Grep and Read (with offset/limit). Do NOT read the full file yourself - delegate to save context.`
          : `The tool call succeeded but the output was truncated. Full output saved to: ${file}\nUse Grep to search the full content or Read with offset/limit to view specific sections.`

      if (direction === "middle" || direction === "head") {
        const kept = clip(text, maxLines, maxBytes)
        if (!kept.cut) return { content: text, truncated: false } as const
        const file = yield* write(text)
        const body = [kept.head, divider(kept, file), kept.tail].filter(Boolean).join("\n\n")
        return {
          content: `${body}\n\n${hint(file)}`,
          truncated: true,
          outputPath: file,
        } as const
      }

      const out: string[] = []
      let i = 0
      let bytes = 0
      let hitBytes = false

      if (direction === "head-only") {
        for (i = 0; i < lines.length && i < maxLines; i++) {
          const size = Buffer.byteLength(lines[i], "utf-8") + (i > 0 ? 1 : 0)
          if (bytes + size > maxBytes) {
            hitBytes = true
            break
          }
          out.push(lines[i])
          bytes += size
        }
      } else {
        for (i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
          const size = Buffer.byteLength(lines[i], "utf-8") + (out.length > 0 ? 1 : 0)
          if (bytes + size > maxBytes) {
            hitBytes = true
            break
          }
          out.unshift(lines[i])
          bytes += size
        }
      }

      const preview = out.join("\n")
      const file = yield* write(text)
      const removedLines = Math.max(0, lines.length - out.length)
      const removedBytes = Math.max(0, totalBytes - size(preview))
      const note = divider(
        {
          cut: true,
          head: direction === "head-only" ? preview : "",
          tail: direction === "head-only" ? "" : preview,
          removed: hitBytes ? removedBytes : removedLines,
          removedLines,
          removedBytes,
          unit: hitBytes ? "bytes" : "lines",
          lines: lines.length,
          bytes: totalBytes,
        },
        file,
      )

      return {
        content:
          direction === "head-only"
            ? `${preview}\n\n${note}\n\n${hint(file)}`
            : `${note}\n\n${hint(file)}\n\n${preview}`,
        truncated: true,
        outputPath: file,
      } as const
    })

    yield* cleanup().pipe(
      Effect.catchCause((cause) => Effect.logError("truncation cleanup failed", { cause: Cause.pretty(cause) })),
      Effect.repeat(Schedule.spaced(Duration.hours(1))),
      Effect.delay(Duration.minutes(1)),
      Effect.forkScoped,
    )

    return Service.of({ cleanup, write, output, limits })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(FSUtil.defaultLayer), Layer.provide(NodePath.layer))

export const node = LayerNode.make(layer, [FSUtil.node])

export * as Truncate from "./truncate"
