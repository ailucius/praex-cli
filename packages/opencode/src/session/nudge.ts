import type { SessionV1 } from "@opencode-ai/core/v1/session"

// 10-23 (agent loop): a turn ends when a step makes no tool call. Open models sometimes end a step by only
// announcing the next action ("Now I will run the tests:"), by writing a tool call as plain text that the
// server's parser did not pick up, or by hitting the output limit mid-message. The turn then stops with the
// work half done: 6 of 55 failures in the 22 Oct Terminal-Bench run, one of them after a single step. The
// loop answers such a step with a short hidden user message, at most MAX_NUDGES times per turn.
// 12-08: two more stops get one, both only after the turn used tools: an empty reply (14 of 491 Terminal-Bench
// trials ended that way), and a question at the end of a headless top-level run, where nobody can answer it
// (4 of 491, 2 of them with work left). Neither fired in 861 runs of the release check. The question nudge
// comes at most once per turn, and no nudge follows the agent's forced last step (prompt.ts).

export const MAX_NUDGES = 3

export type NudgeReason = "announce" | "tool-as-text" | "cut" | "empty" | "question"

export const NUDGE_TEXT: Record<NudgeReason, string> = {
  announce:
    "Continue: carry out the step you just described, using your tools. If the task is already complete, say so in one line.",
  "tool-as-text":
    "Your last message contained a tool call written as plain text or inside your thinking block, so it did not run. Close your thinking block cleanly and make the call again with the tool calling format.",
  // 10-23 A/B: most cut steps are a model thinking past the output limit before acting. "Continue" let it
  // keep deliberating until the task timed out; this asks for the next action instead.
  cut: "Your last message hit the output limit before you acted. Do not start the analysis over: take the next concrete step now with a tool call. Write large files in smaller parts.",
  // 12-08: the reply after an empty or question nudge is the turn's last message, and that is what a caller, a
  // subagent's parent task and a harness read. So when the work is done, both ask for the final reply in full.
  empty:
    "Your last reply was empty. If the task is not finished, continue with your tools. If it is, give your final reply.",
  // A closing offer after finished work ("Want me to also add X?") must be able to stop here without doing the
  // extra work, so the text only asks to finish what the request itself asked for, and an open point that was
  // asked as the question is kept in the repeated reply as a statement.
  question:
    "Nobody can answer questions in this run. If the request still needs work it asked for, make the most reasonable choice, say which in one line, and finish it. If it is done, give your final reply again, with any open point stated rather than asked.",
}

const ACTION_VERBS =
  "add|apply|build|change|check|clean|compile|configure|confirm|copy|create|debug|delete|download|edit|examine|execute|explore|extract|find|fix|generate|implement|inspect|install|investigate|launch|list|look|make|modify|move|open|patch|print|read|rebuild|refactor|remove|rename|replace|rerun|restart|retry|review|rewrite|run|search|see|set|start|switch|test|try|update|use|verify|view|write"

// "Let me run ...", "Now I'll check ...", "Next, I will try ...". "Let me know ..." is excluded by the verb list.
const ANNOUNCE = new RegExp(
  String.raw`^(?:(?:ok(?:ay)?|now|next|first|then|so|alright|great|good)[,.!]?\s+)*` +
    String.raw`(?:let me|let's|let us|i'll|i will|i'm going to|i am going to|i need to)\s+` +
    String.raw`(?:(?:now|first|also|quickly|then|just|actually)\s+)?(?:${ACTION_VERBS})\b`,
  "i",
)

// 15 Dec: "Saved. I'll use tabs ... going forward." is a promise about later work, not the next step of this turn;
// the nudge made the model answer a second time. A last sentence that says when the promise applies is left alone.
const STANDING =
  /\b(?:going forward|from now on|from here on|in (?:the )?future|in future sessions|next time|always|whenever|every time|each time)\b/i

const TOOL_AS_TEXT =
  /<\/?tool_call>|<function=[\w.-]+>|<\/function>|<invoke\s+name=|<[|｜]tool[_▁]call|<\/?[|｜]DSML[|｜]|<\|open\|>(?:tools<\|sep\|>|call\s+tool=)/i

// 10-24 (audit C10): tool-call markup quoted in a code block or `inline code` is an explanation, not a call.
const withoutCode = (text: string) => text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ")

// Strip fenced and inline code from the last `limit` characters while preserving fence parity
// across the slice boundary so an opening ``` before the tail does not invert parity inside it.
function tailWithoutCode(text: string, limit = 4000): string {
  if (text.length <= limit) return withoutCode(text)
  let cut = text.length - limit
  while (cut > 0 && text[cut - 1] === "`") cut--
  const prefix = text.slice(0, cut)
  let insideFence = false
  let i = 0
  while (i < prefix.length) {
    if (prefix.startsWith("```", i)) {
      insideFence = !insideFence
      i += 3
      continue
    }
    if (!insideFence && prefix[i] === "`") {
      const end = prefix.indexOf("`", i + 1)
      const nl = prefix.indexOf("\n", i + 1)
      if (end !== -1 && (nl === -1 || end < nl)) {
        i = end + 1
        continue
      }
    }
    i++
  }
  const tail = text.slice(cut)
  return withoutCode(insideFence ? "```" + tail : tail)
}

// Why a step that ended the turn should get a nudge, or undefined when it really looks finished.
// 12-08: ctx.usedTools says the turn made at least one tool call; ctx.headless says nobody can answer a question
// (a headless top-level run). An empty reply gets "empty" after tool use, a closing question gets "question"
// after tool use in a headless run. Without ctx neither applies. "？" (full width) counts wherever "?" does.
export function nudgeReason(
  finish: string | undefined,
  text: string,
  ctx?: { usedTools?: boolean; headless?: boolean; reasoning?: string },
): NudgeReason | undefined {
  const t = text.trim()
  const r = ctx?.reasoning?.trim() ?? ""
  if (finish === "length") return "cut"
  if (finish !== "stop") return
  // 12-14: Kimi-K3 XTML can skip <|close|>think<|sep|> and emit <|open|>tools<|sep|> inside reasoning_content,
  // leaving text empty and tool_calls=[] even on Step 1. Catch it before the empty-text exit.
  if (r && TOOL_AS_TEXT.test(tailWithoutCode(r))) return "tool-as-text"
  // An empty reply with no tool use in the turn (a bare chat answer) still ends the turn, except in headless
  // runs when the model produced reasoning with zero visible output or a synthetic placeholder stub.
  if (!t) return ctx?.usedTools || (ctx?.headless && r.length > 0) ? "empty" : undefined
  if (ctx?.headless && !ctx?.usedTools && /^placeholder\s+only\b/i.test(t)) return "empty"
  if (TOOL_AS_TEXT.test(tailWithoutCode(t))) return "tool-as-text"
  if (t.endsWith("```")) return
  const lines = t
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
  const last = (lines.at(-1) ?? "").replace(/^[\s>*_#-]+|[\s*_]+$/g, "")
  if (!last) return
  // A question is never an announcement. A tool-less question is a real one (bare Q&A or a clarification).
  if (/[?？]$/.test(last)) return ctx?.headless && ctx.usedTools ? "question" : undefined
  const sentence =
    last
      .split(/(?<=[.!])\s+/)
      .filter(Boolean)
      .at(-1) ?? last
  if (!ANNOUNCE.test(sentence)) return
  if (STANDING.test(sentence)) return
  // An announcement that ends the message: "Let me run the tests:" or "Now I'll fix the import." (a short
  // last sentence; a long one is usually part of a finished explanation).
  if (/[:…]$|\.\.\.$/.test(last) || sentence.length <= 160) return "announce"
}

// 12-08: set by `praex run` (cli/cmd/run.ts) when nobody is watching the run. It gates the "question" nudge
// and automatic pre-exit fresh-context verification.
// The loop passes it as ctx.headless only for a top-level session (a subagent's question goes to its parent).
export const isHeadless = () => process.env.PRAEX_HEADLESS === "1"

// 12-15: catch degenerate periodic repetition loops inside reasoning streams (e.g. `= **IV = **IV...`
// running 65,536 tokens / ~19 min to finish="length") so the processor can abort after ~250 tokens,
// compact the poisoned reasoning block, and nudge the model into a fresh concrete tool call.
export function detectReasoningRepetition(text: string): boolean {
  if (text.length < 1024) return false
  const tail = text.slice(-600)
  const n = tail.length
  for (let p = 4; p <= 120; p++) {
    const unit = tail.slice(n - p)
    const alnum = new Set(unit.match(/[a-zA-Z0-9]/g) ?? [])
    if (alnum.size < 2) continue
    let repeats = 1
    let pos = n - p * 2
    while (pos >= 0 && tail.startsWith(unit, pos)) {
      repeats++
      pos -= p
    }
    if (repeats >= 12 && repeats * p >= 480) return true
  }
  return false
}

// 12-16: fresh-context blind verification won the paired ab20 A/B (+3 net tasks, +4 net trials,
// 0 guard collapses) and is now the single default pre-exit verifier for headless `praex run`.
export function shouldVerifyBeforeFinish(input: {
  alreadyRan?: boolean
  roundsRun?: number
  maxRounds?: number
  headless: boolean
  parentID?: unknown
  agent: string
  atStepLimit: boolean
  orphan: boolean
  hasError: boolean
  isSummary: boolean
  editedFiles: boolean
  toolCallCount: number
}): boolean {
  if (input.roundsRun !== undefined) {
    if (input.roundsRun >= (input.maxRounds ?? 2)) return false
  } else if (input.alreadyRan) {
    return false
  }
  if (!input.headless || input.parentID) return false
  if (input.agent === "plan") return false
  if (input.atStepLimit || input.orphan || input.hasError || input.isSummary) return false
  return input.editedFiles || input.toolCallCount >= 5
}

// 12-17: the stall push. One ab20 trial made 495 steps in 2 h 35 min and never wrote a file, while the other
// sample of the same task passed in 31 min. The loop detector (doom-loop.ts) only sees repeats, and every probe
// was a little different. After STALL_TOOL_CALLS tool calls in a row with no file written, a headless top-level
// run gets one hidden user message that asks for a first working version, at most MAX_STALL_PUSHES times a turn.
// The loop (prompt.ts) first checks the workspace itself, so files written through the shell count as progress.
export const STALL_TOOL_CALLS = 40
export const MAX_STALL_PUSHES = 3

const WRITE_TOOLS = new Set(["edit", "write", "apply_patch"])

// Tool calls of the current turn since its last completed file-writing tool, and when that one finished.
export function dryToolCalls(
  messages: readonly SessionV1.WithParts[],
  realUserID: string,
): { calls: number; lastWriteAt: number | undefined } {
  let calls = 0
  let lastWriteAt: number | undefined
  for (const msg of messages) {
    if (msg.info.role !== "assistant" || msg.info.id <= realUserID) continue
    for (const part of msg.parts) {
      if (part.type !== "tool") continue
      if (part.state.status !== "completed" && part.state.status !== "error") continue
      if (part.state.status === "completed" && WRITE_TOOLS.has(part.tool)) {
        calls = 0
        lastWriteAt = part.state.time.end
        continue
      }
      calls++
    }
  }
  return { calls, lastWriteAt }
}

// `mark` is the streak length at the last push (or at the last workspace check that found new files).
export function shouldPushStall(input: {
  calls: number
  mark: number
  pushes: number
  headless: boolean
  parentID?: unknown
  agent: string
}): boolean {
  if (!input.headless || input.parentID) return false
  if (input.agent === "plan") return false
  if (input.pushes >= MAX_STALL_PUSHES) return false
  return input.calls - input.mark >= STALL_TOOL_CALLS
}

// A run that only reads (an audit, a question) or that changes things outside the workspace (system
// configuration, a database) also goes a long time without a file here, so the text tells it to carry on.
export const stallText = (calls: number) =>
  `You have made ${calls} tool calls in a row without changing any file in the workspace. ` +
  "If the request asks you to produce or change files there and you have not started, stop exploring: write the simplest version that could work now, run it, and improve it from what you observe. " +
  "If your changes are being made elsewhere, or the request does not ask for files, ignore this message and carry on."
