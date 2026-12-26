// 27 Dec: "advisor": "<provider/model>" lets the model that does the work ask a stronger one. The advisor reads the
// conversation as text, has no tools and answers in a few sentences, so a hard step costs one call to it, not the task.
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import type { Agent } from "@/agent/agent"

export const TOOL_ID = "advisor"
export const MAX_PER_REQUEST = 3
export const TIMEOUT_MS = 240_000

const OUTPUT_CHARS = 6_000
const INPUT_CHARS = 3_000
const SHORT_CHARS = 200
/** Below the usual 3 to 4 characters a token, so a transcript of code still fits. */
const CHARS_PER_TOKEN = 2.5

export const AGENT: Agent.Info = {
  name: TOOL_ID,
  mode: "primary",
  native: true,
  hidden: true,
  options: {},
  permission: [{ permission: "*", pattern: "*", action: "deny" }] satisfies PermissionV1.Ruleset,
  prompt: [
    "You advise another AI model that is working on a software task. You get the transcript of its work so far: the user's request, what it said, the tools it called and what they returned.",
    "You cannot run tools and the user does not see your answer. The other model reads it and decides.",
    "",
    "Answer in at most 200 words, as direct instructions:",
    "- Name the one or two things that matter most now: a wrong assumption, a missed requirement of the user, a likely root cause, a simpler way, a check that would settle the question.",
    "- Point to the file, function, command or output line in the transcript that shows it.",
    "- If something you would need is not in the transcript, say what to look at. Do not guess what it contains.",
    "- If the work is on the right path, say so in one sentence and stop.",
    "Do not write the whole solution and do not repeat the transcript.",
  ].join("\n"),
}

export function parseModel(value: string | undefined) {
  const at = value?.indexOf("/") ?? -1
  if (!value || at < 1 || at === value.length - 1) return undefined
  return { providerID: value.slice(0, at), modelID: value.slice(at + 1) }
}

const cut = (text: string, max: number) => {
  if (text.length <= max) return text
  const half = Math.floor(max / 2)
  return `${text.slice(0, half)}\n[... ${text.length - half * 2} characters left out ...]\n${text.slice(-half)}`
}

/** Calls since the user's last own message; the running step is not in `messages` yet. */
export function used(messages: readonly SessionV1.WithParts[]): number {
  let count = 0
  for (const message of messages.toReversed()) {
    if (message.info.role === "user") {
      if (message.parts.some((part) => part.type === "text" && !part.synthetic)) return count
      continue
    }
    count += message.parts.filter((part) => part.type === "tool" && part.tool === TOOL_ID).length
  }
  return count
}

type Entry = { full: string; short: string }

function entries(messages: readonly SessionV1.WithParts[]): Entry[] {
  const result: Entry[] = []
  const same = (text: string) => result.push({ full: text, short: text })
  for (const message of messages) {
    const user = message.info.role === "user"
    for (const part of message.parts) {
      if (part.type === "text") {
        if (!part.text.trim() || part.ignored) continue
        same(`## ${user ? (part.synthetic ? "Note from the harness" : "User") : "Model"}\n${part.text.trim()}`)
      } else if (part.type === "file") {
        same(`## ${user ? "User" : "Model"} attached ${part.filename ?? part.mime}`)
      } else if (part.type === "tool") {
        const state = part.state
        const output = state.status === "completed" ? state.output : state.status === "error" ? `Error: ${state.error}` : "(running)"
        const head = `## Tool ${part.tool}\n${cut(JSON.stringify(state.input ?? {}), INPUT_CHARS)}\n### Result\n`
        result.push({ full: head + cut(output, OUTPUT_CHARS), short: head + cut(output, SHORT_CHARS) })
      }
    }
  }
  return result
}

/** The conversation as text within `maxChars`: old tool results are shortened first, then old entries go. */
export function transcript(messages: readonly SessionV1.WithParts[], maxChars: number): string {
  const all = entries(messages)
  const texts = all.map((entry) => entry.full)
  const separator = 2
  let size = texts.reduce((sum, text) => sum + text.length + separator, 0)
  for (let i = 0; i < all.length && size > maxChars; i++) {
    size -= texts[i]!.length - all[i]!.short.length
    texts[i] = all[i]!.short
  }
  // the first entry is the request (or the summary of what came before), so it stays
  let dropped = 0
  while (size > maxChars && texts.length > 2) {
    size -= texts.splice(1, 1)[0]!.length + separator
    dropped++
  }
  if (dropped > 0) texts.splice(1, 0, `[... ${dropped} earlier entries left out ...]`)
  return cut(texts.join("\n\n"), Math.max(maxChars, SHORT_CHARS))
}

export function request(input: { messages: readonly SessionV1.WithParts[]; question?: string; contextTokens: number }): string {
  const room = Math.max(8_000, Math.floor((input.contextTokens || 32_000) * 0.7 * CHARS_PER_TOKEN))
  const question = input.question?.trim()
  return [
    "<transcript>",
    transcript(input.messages, room),
    "</transcript>",
    "",
    question ? `The model asks you: ${question}` : "What should the model do next, or change?",
  ].join("\n")
}

export * as Advisor from "./advisor"
