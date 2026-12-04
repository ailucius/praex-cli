import type { AssistantMessage, Message, Part } from "@opencode-ai/sdk/v2"
import { Token } from "@opencode-ai/core/util/token"
import { contextUsage } from "./context-usage"

// What fills the context, for /context. The total is exact: it is the same number the footer shows,
// taken from the last answered reply. The server does not report how that total splits, so the split
// is measured here from the text the TUI holds (about 4 characters per token) and every part of it is
// marked as an estimate. The system prompt and the tool definitions are not held here at all: they are
// what is left of the total after the measured parts.

export type ContextCategory = {
  id: "system" | "messages" | "tools" | "files"
  label: string
  tokens: number
  estimate: true
}

export type ContextBreakdown = {
  /** the footer's text, "12.0K of 131.1K" */
  label: string
  total: number
  limit?: number
  pct?: number
  free?: number
  categories: ContextCategory[]
  /** the measured parts add up to more than the exact total, so the split is rough */
  rough: boolean
  /** images are in the total but cannot be measured from text */
  images: number
  /** an earlier part of the session was replaced by a summary */
  compacted: boolean
}

// The messages the model was sent on the last turn: after a finished compaction, the kept tail, the
// summary and what came after it (the same reading as filterCompacted on the server).
function sent(messages: readonly Message[], parts: Record<string, readonly Part[] | undefined>) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role !== "user") continue
    const part = parts[message.id]?.find((item) => item.type === "compaction")
    if (!part || part.type !== "compaction") continue
    const done = messages.some(
      (item) => item.role === "assistant" && item.summary && item.finish && !item.error && item.parentID === message.id,
    )
    if (!done) continue
    const tail = part.tail_start_id ? messages.findIndex((item) => item.id === part.tail_start_id) : -1
    return { list: messages.slice(tail >= 0 && tail < index ? tail : index), compacted: true }
  }
  return { list: messages, compacted: false }
}

export function contextBreakdown(input: {
  messages: readonly Message[]
  parts: Record<string, readonly Part[] | undefined>
  limit?: number
}): ContextBreakdown | undefined {
  const assistants = input.messages.filter((item): item is AssistantMessage => item.role === "assistant")
  const usage = contextUsage(assistants, input.limit)
  if (!usage) return
  const last = assistants.findLast((item) => item.tokens.output > 0)!
  const { list, compacted } = sent(input.messages, input.parts)

  // Only earlier replies' answers are sent back; the last reply's thinking is in the total, exactly.
  let messages = last.tokens.reasoning
  let tools = 0
  let files = 0
  let images = 0
  for (const message of list) {
    if (message.id > last.id) break
    const own = input.parts[message.id] ?? []
    const attached = own.some((part) => part.type === "file")
    for (const part of own) {
      if (part.type === "text") {
        if (part.ignored) continue
        if (part.synthetic && attached) files += Token.estimate(part.text)
        else messages += Token.estimate(part.text)
      }
      if (part.type === "file" && part.mime.startsWith("image/")) images += 1
      if (part.type === "tool") {
        tools += Token.estimate(JSON.stringify(part.state.input ?? {}))
        if (part.state.status === "completed" && !part.state.time.compacted) tools += Token.estimate(part.state.output)
        if (part.state.status === "error") tools += Token.estimate(part.state.error)
      }
    }
  }

  const measured = messages + tools + files
  const category = (id: ContextCategory["id"], label: string, tokens: number): ContextCategory => ({
    id,
    label,
    tokens,
    estimate: true,
  })
  return {
    label: usage.label,
    total: usage.tokens,
    limit: input.limit && input.limit > 0 ? input.limit : undefined,
    pct: usage.pct,
    free: input.limit && input.limit > 0 ? Math.max(0, input.limit - usage.tokens) : undefined,
    categories: [
      category("system", "System and tool definitions", Math.max(0, usage.tokens - measured)),
      category("messages", "Messages", messages),
      category("tools", "Tool calls and results", tools),
      category("files", "Files", files),
    ],
    rough: measured > usage.tokens,
    images,
    compacted,
  }
}

/** A plain bar: "██████░░░░" for a share of 0 to 1. Any share above zero shows at least one block. */
export function bar(share: number, width: number) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(share) ? share : 0))
  const filled = clamped > 0 ? Math.max(1, Math.round(clamped * width)) : 0
  return { filled: "█".repeat(filled), empty: "░".repeat(Math.max(0, width - filled)) }
}
