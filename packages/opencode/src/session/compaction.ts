import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Session } from "./session"
import { SessionID, MessageID, PartID } from "./schema"
import { Provider } from "@/provider/provider"
import { MessageV2 } from "./message-v2"
import { Token } from "@/util/token"
import { SessionProcessor } from "./processor"
import { Agent } from "@/agent/agent"
import { Plugin } from "@/plugin"
import { Config } from "@/config/config"
import { NotFoundError } from "@/storage/storage"

import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Scope, Stream } from "effect"
import { LLMEvent, Usage, type ProviderMetadata } from "@opencode-ai/llm"
import { LLM } from "./llm"
import * as DateTime from "effect/DateTime"
import { InstanceState } from "@/effect/instance-state"
import { compactionPlan, isOverflow as overflow, usable } from "./overflow"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { EventV2 } from "@opencode-ai/core/event"
import { buildPrompt } from "@opencode-ai/core/session/compaction"
import { BackgroundJob } from "@/background/job"
import * as BackgroundCommand from "@/tool/shell/background"
import { CheckpointLists } from "./checkpoint-lists"
import { isHeadless } from "./nudge"

export const Event = {
  Compacted: EventV2.define({
    type: "session.compacted",
    schema: {
      sessionID: SessionID,
    },
  }),
}

export const PRUNE_MINIMUM = 20_000
export const PRUNE_PROTECT = 40_000
const TOOL_OUTPUT_MAX_CHARS = 2_000
const PRUNE_PROTECTED_TOOLS = ["skill"]
const DEFAULT_TAIL_TURNS = 2
const MIN_PRESERVE_RECENT_TOKENS = 2_000
const MAX_PRESERVE_RECENT_TOKENS = 32_000
const MAX_PINNED_TASK_TOKENS = 6_000

// 5 Dec: background compaction (design and measurements: ~/dev/praex-cli-release/bg-compaction-design-2026-12-05.md).
// A summary is written this many tokens before the threshold, at most a quarter of the usable window. In our TB2 logs
// (Velox III) the context grew 16.5k tokens a minute at p95 and every summary had 86 s or more before it was needed;
// upstream's 60k lead mostly bought summaries that were never used (30 of 37).
const BACKGROUND_LEAD = 25_000
// Small windows compact quickly anyway, and starting a summary at half the room would mostly be wasted.
const BACKGROUND_MIN_USABLE = 48_000
// The most of the usable window the verbatim tail beside a swapped-in summary may take; longer, it summarizes anew.
const BACKGROUND_TAIL_SHARE = 0.4
// Failed background summaries after which no new one starts until the next compaction.
const BACKGROUND_MAX_FAILURES = 2
// How long a due compaction waits for a summary still being written before it writes one itself.
const BACKGROUND_WAIT_MS = 120_000
// Sessions with a held summary at once; the oldest is dropped beyond this (a long-running server with many sessions).
const BACKGROUND_MAX_HELD = 32

type Written = { text: string; usage: Usage | undefined; metadata: ProviderMetadata | undefined }

// A summary written ahead of the threshold, held until compaction is due. It covers everything before `anchorID`,
// which is kept verbatim with what follows it.
type Held = {
  anchorID: MessageID
  // provider/model of the compaction model that writes it; a summary from another model is not swapped in
  model: string
  failures: number
  fiber: Fiber.Fiber<Written | undefined, unknown>
}
type Turn = {
  start: number
  end: number
  id: MessageID
}

type Tail = {
  start: number
  id: MessageID
}

type CompletedCompaction = {
  userIndex: number
  assistantIndex: number
  summary: string | undefined
}

const SUMMARY_TEXT_ONLY =
  "\n\nYour previous reply contained no summary text. Reply now with the summary as plain text only. Do not call any tools."

export const COMPACTION_CONTINUE_INTERACTIVE =
  "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed."

// 11 Dec: in a headless top-level run (`praex run` / `praex schedule`), nobody is watching to answer
// clarification questions. The interactive wording ("or stop and ask for clarification") caused
// models to stop immediately after compaction with work left; match praex.txt and nudge.ts ("question")
// so the session finishes the task before stopping.
export const COMPACTION_CONTINUE_HEADLESS =
  "Continue with your remaining next steps until the task is complete and verified. Nobody can answer questions in this run, so if anything is unclear, make the most reasonable choice and proceed; stop only when the requested work is finished."

export function compactionContinueText(input: { overflow?: boolean; headless?: boolean }) {
  const prefix = input.overflow
    ? "The previous request exceeded the provider's size limit due to large media attachments. The conversation was compacted and media files were removed from context. If the user was asking about attached images or files, explain that the attachments were too large to process and suggest they try again with smaller or fewer files.\n\n"
    : ""
  return prefix + (input.headless ? COMPACTION_CONTINUE_HEADLESS : COMPACTION_CONTINUE_INTERACTIVE)
}

function preserveFormat(format: SessionV1.OutputFormat | undefined): SessionV1.OutputFormat | undefined {
  if (!format) return undefined
  if (format.type === "json_schema") {
    return new SessionV1.OutputFormatJsonSchema({
      type: "json_schema",
      schema: format.schema,
      retryCount: format.retryCount,
    })
  }
  return new SessionV1.OutputFormatText({ type: "text" })
}

function summaryText(message: SessionV1.WithParts) {
  const text = message.parts
    .filter((part): part is SessionV1.TextPart => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim()
  return text || undefined
}

function completedCompactions(messages: SessionV1.WithParts[]) {
  const users = new Map<MessageID, number>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (!msg.parts.some((part) => part.type === "compaction")) continue
    users.set(msg.info.id, i)
  }

  return messages.flatMap((msg, assistantIndex): CompletedCompaction[] => {
    if (msg.info.role !== "assistant") return []
    if (!msg.info.summary || !msg.info.finish || msg.info.error) return []
    const userIndex = users.get(msg.info.parentID)
    if (userIndex === undefined) return []
    return [{ userIndex, assistantIndex, summary: summaryText(msg) }]
  })
}

function preserveRecentBudget(input: { cfg: ConfigV1.Info; model: Provider.Model }) {
  return (
    input.cfg.compaction?.preserve_recent_tokens ??
    Math.min(MAX_PRESERVE_RECENT_TOKENS, Math.max(MIN_PRESERVE_RECENT_TOKENS, Math.floor(usable(input) * 0.15)))
  )
}

export type MicrocompactPlan = {
  toolParts: SessionV1.ToolPart[]
  reasoningParts: SessionV1.ReasoningPart[]
  freed: number
  total: number
  minFreed: number
  worthwhile: boolean
}

function hasThinkingSignature(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false
  if (typeof metadata.signature === "string" && metadata.signature.length > 0) return true
  if (typeof metadata.thoughtSignature === "string" && metadata.thoughtSignature.length > 0) return true
  if (typeof metadata.redactedData === "string" && metadata.redactedData.length > 0) return true
  for (const key of ["anthropic", "bedrock", "vertex", "google"]) {
    const nested = metadata[key]
    if (nested && typeof nested === "object") {
      const rec = nested as Record<string, unknown>
      if (
        (typeof rec.signature === "string" && rec.signature.length > 0) ||
        (typeof rec.thoughtSignature === "string" && rec.thoughtSignature.length > 0) ||
        (typeof rec.redactedData === "string" && rec.redactedData.length > 0)
      ) {
        return true
      }
    }
  }
  return false
}

// 12 Dec: pre-compaction microcompaction for long-horizon single-turn runs (measured on 201 TB 4.1.0 trials:
// stale tool outputs + stale interleaved reasoning consumed a median 105K tokens before first compaction, and
// 100% of compacted trials could free >= 50K tokens without losing the original task prompt or assistant steps).
// Clears older completed tool outputs and older reasoning parts beyond the protected recent budget while keeping
// full data in SQLite/UI/ATIF logs and protecting the newest assistant message verbatim.
export function selectMicrocompact(input: {
  messages: SessionV1.WithParts[]
  usable: number
}): MicrocompactPlan {
  const room = Math.max(0, input.usable)
  const protectBudget =
    room > 0 ? Math.min(PRUNE_PROTECT, Math.max(4_000, Math.floor(room * 0.25))) : PRUNE_PROTECT
  const minFreed =
    room > 0 ? Math.min(PRUNE_MINIMUM, Math.max(4_000, Math.floor(room * 0.15))) : PRUNE_MINIMUM

  const newestAssistantIdx = input.messages.findLastIndex(
    (msg) => msg.info.role === "assistant" && !msg.info.summary,
  )
  // Protect signed thinking/reasoning blocks across the entire active user turn
  // (required by Anthropic/Bedrock/Vertex Extended & Adaptive Thinking APIs).
  const latestUserIdx = input.messages.findLastIndex(
    (msg) => msg.info.role === "user" && !msg.parts.some((p) => p.type === "compaction"),
  )

  let total = 0
  let freed = 0
  const toolParts: SessionV1.ToolPart[] = []
  const reasoningParts: SessionV1.ReasoningPart[] = []

  loop: for (let msgIndex = input.messages.length - 1; msgIndex >= 0; msgIndex--) {
    const msg = input.messages[msgIndex]!
    if (msg.info.role === "assistant" && msg.info.summary) break loop
    const protectMsg = msgIndex === newestAssistantIdx
    const inActiveTurn = latestUserIdx >= 0 && msgIndex > latestUserIdx
    for (let partIndex = msg.parts.length - 1; partIndex >= 0; partIndex--) {
      const part = msg.parts[partIndex]!
      if (part.type === "tool") {
        if (part.state.status !== "completed") continue
        if (PRUNE_PROTECTED_TOOLS.includes(part.tool)) continue
        if (part.state.time.compacted) continue
        const est = Token.estimate(part.state.output)
        if (est <= 0) continue
        total += est
        if (protectMsg || total <= protectBudget) continue
        freed += est
        toolParts.push(part)
      } else if (part.type === "reasoning") {
        if (part.metadata?.compacted) continue
        const est = Token.estimate(part.text)
        if (est <= 0) continue
        total += est
        if (protectMsg || (inActiveTurn && hasThinkingSignature(part.metadata)) || total <= protectBudget) continue
        freed += est
        reasoningParts.push(part)
      }
    }
  }

  return {
    toolParts,
    reasoningParts,
    freed,
    total,
    minFreed,
    worthwhile: freed >= minFreed,
  }
}

function originalTaskText(
  messages: SessionV1.WithParts[],
  input: { beforeID: MessageID; tailStartID: MessageID | undefined; maxTokens: number },
): string | undefined {
  if (input.maxTokens <= 0) return undefined
  const first = messages.find(
    (msg) =>
      msg.info.role === "user" &&
      !msg.parts.some((p) => p.type === "compaction") &&
      msg.parts.some((p) => p.type === "text" && !p.synthetic && p.text.trim().length > 0),
  )
  if (!first) return undefined
  if (first.info.id >= input.beforeID) return undefined
  if (input.tailStartID && first.info.id >= input.tailStartID) return undefined
  const text = first.parts
    .filter((p): p is SessionV1.TextPart => p.type === "text" && !p.synthetic && p.text.trim().length > 0)
    .map((p) => p.text.trim())
    .join("\n\n")
  if (!text) return undefined
  if (Token.estimate(text) > input.maxTokens) return undefined
  return text
}

// 10-24 (audit C09): the loop's hidden nudges are user messages made only of synthetic text; they continue the
// person's turn and must not count as turns of their own. When no real turn comes before (history already
// summarized), the first one still opens a turn so the recent tail can be kept. The overflow replay below still
// picks them: replaying the nudge keeps the turn's work in the summary.
function syntheticOnly(msg: SessionV1.WithParts) {
  return msg.info.role === "user" && msg.parts.length > 0 && msg.parts.every((p) => p.type === "text" && p.synthetic)
}

function turns(messages: SessionV1.WithParts[]) {
  const result: Turn[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (msg.parts.some((part) => part.type === "compaction")) continue
    if (syntheticOnly(msg) && result.length) continue
    result.push({
      start: i,
      end: messages.length,
      id: msg.info.id,
    })
  }
  for (let i = 0; i < result.length - 1; i++) {
    result[i].end = result[i + 1].start
  }
  return result
}

function splitTurn(input: {
  messages: SessionV1.WithParts[]
  turn: Turn
  model: Provider.Model
  budget: number
  estimate: (input: { messages: SessionV1.WithParts[]; model: Provider.Model }) => Effect.Effect<number>
}) {
  return Effect.gen(function* () {
    if (input.budget <= 0) return undefined
    if (input.turn.end - input.turn.start <= 1) return undefined
    for (let start = input.turn.start + 1; start < input.turn.end; start++) {
      const size = yield* input.estimate({
        messages: input.messages.slice(start, input.turn.end),
        model: input.model,
      })
      if (size > input.budget) continue
      return {
        start,
        id: input.messages[start]!.info.id,
      } satisfies Tail
    }
    return undefined
  })
}

export interface Interface {
  readonly isOverflow: (input: {
    tokens: SessionV1.Assistant["tokens"]
    model: Provider.Model
  }) => Effect.Effect<boolean>
  /** Whether compacting would free meaningful room, and how much the fixed prompt uses. */
  readonly plan: (input: {
    messages: SessionV1.WithParts[]
    tokens: SessionV1.Assistant["tokens"]
    model: Provider.Model
  }) => Effect.Effect<{ worthwhile: boolean; overhead: number; freed: number; context: number }>
  readonly prune: (input: { sessionID: SessionID }) => Effect.Effect<void>
  /**
   * Pre-compaction in-place pruning of stale tool outputs and stale reasoning parts beyond the
   * protected recent window. Runs right at the overflow boundary before falling back to lossy
   * summary compaction so single-turn/long-horizon runs keep the verbatim prompt and history intact.
   */
  readonly microcompact: (input: {
    sessionID: SessionID
    messages: SessionV1.WithParts[]
    model: Provider.Model
  }) => Effect.Effect<{ compacted: boolean; freed: number; toolCount: number; reasoningCount: number }>
  /**
   * Near the threshold, starts writing the next summary in the background so automatic compaction can swap it in
   * instead of making the agent wait. Never waits for it.
   */
  readonly precompute: (input: {
    sessionID: SessionID
    messages: SessionV1.WithParts[]
    model: Provider.Model
  }) => Effect.Effect<void>
  readonly process: (input: {
    parentID: MessageID
    messages: SessionV1.WithParts[]
    sessionID: SessionID
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<"continue" | "stop">
  readonly create: (input: {
    sessionID: SessionID
    agent: string
    model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionCompaction") {}

export const use = serviceUse(Service)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const session = yield* Session.Service
    const agents = yield* Agent.Service
    const plugin = yield* Plugin.Service
    const processors = yield* SessionProcessor.Service
    const provider = yield* Provider.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const llm = yield* LLM.Service
    const jobs = yield* BackgroundJob.Service
    const scope = yield* Scope.Scope
    const held = new Map<SessionID, Held>()

    const isOverflow = Effect.fn("SessionCompaction.isOverflow")(function* (input: {
      tokens: SessionV1.Assistant["tokens"]
      model: Provider.Model
    }) {
      return overflow({
        cfg: yield* config.get(),
        tokens: input.tokens,
        model: input.model,
        outputTokenMax: flags.outputTokenMax,
      })
    })

    const estimate = Effect.fn("SessionCompaction.estimate")(function* (input: {
      messages: SessionV1.WithParts[]
      model: Provider.Model
    }) {
      const msgs = yield* MessageV2.toModelMessagesEffect(input.messages, input.model)
      return Token.estimate(JSON.stringify(msgs))
    })

    const plan = Effect.fn("SessionCompaction.plan")(function* (input: {
      messages: SessionV1.WithParts[]
      tokens: SessionV1.Assistant["tokens"]
      model: Provider.Model
    }) {
      const cfg = yield* config.get()
      const count =
        input.tokens.total ||
        input.tokens.input + input.tokens.output + input.tokens.cache.read + input.tokens.cache.write
      const history = input.messages.filter(
        (msg) => !(msg.info.role === "user" && msg.parts.every((part) => part.type === "compaction")),
      )
      const conversation = history.length ? yield* estimate({ messages: history, model: input.model }) : 0
      const result = compactionPlan({
        count,
        conversation,
        usable: usable({ cfg, model: input.model, outputTokenMax: flags.outputTokenMax }),
        preserve: preserveRecentBudget({ cfg, model: input.model }),
      })
      return { ...result, context: input.model.limit.context }
    })

    const select = Effect.fn("SessionCompaction.select")(function* (input: {
      messages: SessionV1.WithParts[]
      cfg: ConfigV1.Info
      model: Provider.Model
    }) {
      const limit = input.cfg.compaction?.tail_turns ?? DEFAULT_TAIL_TURNS
      if (limit <= 0) return { head: input.messages, tail_start_id: undefined }
      const budget = preserveRecentBudget({ cfg: input.cfg, model: input.model })
      const all = turns(input.messages)
      if (!all.length) return { head: input.messages, tail_start_id: undefined }
      const recent = all.slice(-limit)
      const sizes = yield* Effect.forEach(
        recent,
        (turn) =>
          estimate({
            messages: input.messages.slice(turn.start, turn.end),
            model: input.model,
          }),
        { concurrency: 1 },
      )

      let total = 0
      let keep: Tail | undefined
      for (let i = recent.length - 1; i >= 0; i--) {
        const turn = recent[i]!
        const size = sizes[i]
        if (total + size <= budget) {
          total += size
          keep = { start: turn.start, id: turn.id }
          continue
        }
        const remaining = budget - total
        const split = yield* splitTurn({
          messages: input.messages,
          turn,
          model: input.model,
          budget: remaining,
          estimate,
        })
        if (split) keep = split
        else if (!keep) {
          yield* Effect.logInfo("tail fallback", { budget, size, total })
        }
        break
      }

      if (!keep || keep.start === 0) return { head: input.messages, tail_start_id: undefined }
      return {
        head: input.messages.slice(0, keep.start),
        tail_start_id: keep.id,
      }
    })

    // goes backwards through parts until there are PRUNE_PROTECT tokens worth of tool
    // calls, then erases output of older tool calls to free context space
    const prune = Effect.fn("SessionCompaction.prune")(function* (input: { sessionID: SessionID }) {
      const cfg = yield* config.get()
      if (!cfg.compaction?.prune) return
      yield* Effect.logInfo("pruning")

      const msgs = yield* session
        .messages({ sessionID: input.sessionID })
        .pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed(undefined)))
      if (!msgs) return

      let total = 0
      let pruned = 0
      const toPrune: SessionV1.ToolPart[] = []
      let turns = 0

      loop: for (let msgIndex = msgs.length - 1; msgIndex >= 0; msgIndex--) {
        const msg = msgs[msgIndex]
        if (msg.info.role === "user") turns++
        if (turns < 2) continue
        if (msg.info.role === "assistant" && msg.info.summary) break loop
        for (let partIndex = msg.parts.length - 1; partIndex >= 0; partIndex--) {
          const part = msg.parts[partIndex]
          if (part.type !== "tool") continue
          if (part.state.status !== "completed") continue
          if (PRUNE_PROTECTED_TOOLS.includes(part.tool)) continue
          if (part.state.time.compacted) break loop
          const estimate = Token.estimate(part.state.output)
          total += estimate
          if (total <= PRUNE_PROTECT) continue
          pruned += estimate
          toPrune.push(part)
        }
      }

      yield* Effect.logInfo("found", { pruned, total })
      if (pruned > PRUNE_MINIMUM) {
        for (const part of toPrune) {
          if (part.state.status === "completed") {
            part.state.time.compacted = Date.now()
            yield* session.updatePart(part)
          }
        }
        yield* Effect.logInfo("pruned", { count: toPrune.length })
      }
    })

    const microcompact = Effect.fn("SessionCompaction.microcompact")(function* (input: {
      sessionID: SessionID
      messages: SessionV1.WithParts[]
      model: Provider.Model
    }) {
      const cfg = yield* config.get()
      // Enabled automatically on overflow unless the user explicitly opted out with compaction.prune = false.
      if (cfg.compaction?.prune === false) {
        return { compacted: false, freed: 0, toolCount: 0, reasoningCount: 0 }
      }
      const room = usable({ cfg, model: input.model, outputTokenMax: flags.outputTokenMax })
      const selected = selectMicrocompact({ messages: input.messages, usable: room })
      if (!selected.worthwhile) {
        return { compacted: false, freed: 0, toolCount: 0, reasoningCount: 0 }
      }
      const now = Date.now()
      for (const part of selected.toolParts) {
        if (part.state.status === "completed") {
          yield* session.updatePart({
            ...part,
            state: {
              ...part.state,
              time: { ...part.state.time, compacted: now },
            },
          })
        }
      }
      for (const part of selected.reasoningParts) {
        yield* session.updatePart({
          ...part,
          metadata: { ...part.metadata, compacted: true },
        })
      }
      yield* Effect.logInfo("microcompacted", {
        sessionID: input.sessionID,
        freed: selected.freed,
        toolCount: selected.toolParts.length,
        reasoningCount: selected.reasoningParts.length,
      })
      return {
        compacted: true,
        freed: selected.freed,
        toolCount: selected.toolParts.length,
        reasoningCount: selected.reasoningParts.length,
      }
    })

    const compactionModel = Effect.fn("SessionCompaction.compactionModel")(function* (user: SessionV1.User) {
      const agent = yield* agents.get("compaction")
      const model = agent.model
        ? yield* provider.getModel(agent.model.providerID, agent.model.modelID).pipe(Effect.orDie)
        : yield* provider.getModel(user.model.providerID, user.model.modelID).pipe(Effect.orDie)
      return { agent, model }
    })

    // The summary request for `head`, the history a summary replaces with earlier summaries left out: the same for a
    // compaction that is due and for one written in the background.
    const summaryRequest = Effect.fn("SessionCompaction.summaryRequest")(function* (input: {
      sessionID: SessionID
      head: SessionV1.WithParts[]
      previousSummary: string | undefined
      model: Provider.Model
    }) {
      // Allow plugins to inject context or replace compaction prompt.
      const compacting = yield* plugin.trigger(
        "experimental.session.compacting",
        { sessionID: input.sessionID },
        { context: [], prompt: undefined },
      )
      const prompt =
        compacting.prompt ?? buildPrompt({ previousSummary: input.previousSummary, context: compacting.context })
      const msgs = structuredClone(input.head)
      yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })
      const messages = yield* MessageV2.toModelMessagesEffect(msgs, input.model, {
        stripMedia: true,
        toolOutputMaxChars: TOOL_OUTPUT_MAX_CHARS,
        checkpointLists: false,
      })
      return { prompt, messages }
    })

    const precompute = Effect.fn("SessionCompaction.precompute")(function* (input: {
      sessionID: SessionID
      messages: SessionV1.WithParts[]
      model: Provider.Model
    }) {
      if (!flags.backgroundCompaction) return
      const cfg = yield* config.get()
      if (cfg.compaction?.auto === false || cfg.compaction?.background === false) return
      const room = usable({ cfg, model: input.model, outputTokenMax: flags.outputTokenMax })
      if (room < BACKGROUND_MIN_USABLE) return
      // The latest finished response: the summary covers everything before it, and it is kept verbatim.
      const anchorIndex = input.messages.findLastIndex(
        (msg) => msg.info.role === "assistant" && !!msg.info.finish && !msg.info.error && !msg.info.summary,
      )
      const anchor = input.messages[anchorIndex]?.info
      if (anchorIndex <= 0 || anchor?.role !== "assistant") return
      const t = anchor.tokens
      const count = t.total || t.input + t.output + t.cache.read + t.cache.write
      if (count >= room || count < room - Math.min(BACKGROUND_LEAD, Math.floor(room / 4))) return

      const user = input.messages.findLast((msg) => msg.info.role === "user")?.info
      if (user?.role !== "user") return
      const { agent, model } = yield* compactionModel(user)
      const key = `${model.providerID}/${model.id}`

      const existing = held.get(input.sessionID)
      let failures = existing?.failures ?? 0
      if (existing) {
        const exit = existing.fiber.pollUnsafe()
        const failed = exit !== undefined && (Exit.isFailure(exit) || exit.value === undefined)
        const kept = existing.model === key && input.messages.some((msg) => msg.info.id === existing.anchorID)
        if (kept && !failed) return
        if (failed) failures++
        // Summarizing up to the same response again would repeat the same request.
        if (kept && (existing.anchorID === anchor.id || failures >= BACKGROUND_MAX_FAILURES)) return
        yield* Fiber.interrupt(existing.fiber)
        held.delete(input.sessionID)
        yield* Effect.logInfo("background compaction replaced", {
          sessionID: input.sessionID,
          reason: kept ? "failed" : "history or model changed",
        })
      }

      // When microcompaction can still free significant room without summarizing, skip starting a
      // background summary that would be discarded at the threshold.
      if (cfg.compaction?.prune !== false && selectMicrocompact({ messages: input.messages, usable: room }).worthwhile)
        return

      // the same test the loop applies before it compacts: a summary that frees too little is never used
      if (!(yield* plan({ messages: input.messages, tokens: anchor.tokens, model: input.model })).worthwhile) return
      const head = input.messages.slice(0, anchorIndex)
      const prior = completedCompactions(head)
      const hidden = new Set(prior.flatMap((item) => [item.userIndex, item.assistantIndex]))
      const request = yield* summaryRequest({
        sessionID: input.sessionID,
        head: head.filter((_, index) => !hidden.has(index)),
        previousSummary: prior.at(-1)?.summary,
        model,
      })
      // Written off the critical path: nothing goes into the session until compaction swaps it in.
      const fiber = yield* llm
        .stream({
          agent,
          user,
          sessionID: input.sessionID,
          model,
          system: [],
          tools: {},
          messages: [...request.messages, { role: "user", content: [{ type: "text", text: request.prompt }] }],
        })
        .pipe(
          Stream.runFold(
            (): Written => ({ text: "", usage: undefined, metadata: undefined }),
            (acc, event) => {
              if (LLMEvent.is.textDelta(event)) acc.text += event.text
              if (LLMEvent.is.stepFinish(event)) {
                acc.usage = event.usage
                acc.metadata = event.providerMetadata
              }
              return acc
            },
          ),
          Effect.map((acc): Written | undefined => (acc.text.trim() ? { ...acc, text: acc.text.trim() } : undefined)),
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning("background compaction failed", { sessionID: input.sessionID, cause }),
          ),
          Effect.forkIn(scope),
        )
      held.set(input.sessionID, { anchorID: anchor.id, model: key, failures, fiber })
      for (const [sessionID, entry] of held) {
        if (held.size <= BACKGROUND_MAX_HELD) break
        held.delete(sessionID)
        yield* Fiber.interrupt(entry.fiber)
      }
      yield* Effect.logInfo("background compaction started", {
        sessionID: input.sessionID,
        anchorID: anchor.id,
        count,
        room,
      })
    })

    // Stops and forgets the session's held summary (a compaction it does not fit, or a manual one).
    const dropHeld = Effect.fn("SessionCompaction.dropHeld")(function* (sessionID: SessionID) {
      const entry = held.get(sessionID)
      if (!entry) return undefined
      held.delete(sessionID)
      yield* Fiber.interrupt(entry.fiber)
      return undefined
    })

    // The held summary when it still fits this compaction: its start is still in the history and the verbatim tail
    // since then is at most BACKGROUND_TAIL_SHARE of the usable window. Waits for one still being written.
    // Undefined otherwise; compaction then writes a summary as before.
    const takeHeld = Effect.fn("SessionCompaction.takeHeld")(function* (input: {
      sessionID: SessionID
      history: SessionV1.WithParts[]
      model: Provider.Model
      cfg: ConfigV1.Info
    }) {
      const entry = held.get(input.sessionID)
      if (!entry) return undefined
      held.delete(input.sessionID)
      const sameModel = entry.model === `${input.model.providerID}/${input.model.id}`
      const index = sameModel ? input.history.findIndex((msg) => msg.info.id === entry.anchorID) : -1
      const tail = index > 0 ? yield* estimate({ messages: input.history.slice(index), model: input.model }) : 0
      const limit =
        usable({ cfg: input.cfg, model: input.model, outputTokenMax: flags.outputTokenMax }) * BACKGROUND_TAIL_SHARE
      if (index <= 0 || tail > limit) {
        yield* Fiber.interrupt(entry.fiber)
        yield* Effect.logInfo("background compaction discarded", {
          sessionID: input.sessionID,
          reason: !sameModel ? "model changed" : index <= 0 ? "history changed" : "tail too long",
          tail,
          limit,
        })
        return undefined
      }
      const waited = yield* Fiber.await(entry.fiber).pipe(
        Effect.timeoutOption(BACKGROUND_WAIT_MS),
        Effect.onInterrupt(() => Fiber.interrupt(entry.fiber)),
      )
      if (Option.isNone(waited)) {
        yield* Fiber.interrupt(entry.fiber)
        yield* Effect.logInfo("background compaction discarded", { sessionID: input.sessionID, reason: "too slow" })
        return undefined
      }
      if (Exit.isFailure(waited.value) || !waited.value.value) return undefined
      return { ...waited.value.value, anchorID: entry.anchorID }
    })

    // 6 Dec: hand-port of upstream #65136, see checkpoint-lists.ts. The session's direct subagents (running: its
    // background job or one of its own background commands is still going) and its own running background commands.
    const checkpointLists = Effect.fn("SessionCompaction.checkpointLists")(function* (sessionID: SessionID) {
      const running = new Set((yield* jobs.list()).filter((job) => job.status === "running").map((job) => job.id))
      const children = (yield* session.children(sessionID))
        .filter((child) => !child.time.archived)
        .sort((a, b) => (b.time.updated ?? b.time.created) - (a.time.updated ?? a.time.created))
      const subagents = CheckpointLists.pick(
        children.map((child) => ({
          id: child.id,
          agent: child.agent,
          title: child.title,
          status:
            running.has(child.id) || BackgroundCommand.listOwned(child.id).length > 0
              ? ("running" as const)
              : ("idle" as const),
        })),
      )
      return { subagents, commands: CheckpointLists.commands(BackgroundCommand.listOwned(sessionID)) }
    })

    const processCompaction = Effect.fn("SessionCompaction.process")(function* (input: {
      parentID: MessageID
      messages: SessionV1.WithParts[]
      sessionID: SessionID
      auto: boolean
      overflow?: boolean
    }) {
      const parent = input.messages.findLast((m) => m.info.id === input.parentID)
      if (!parent || parent.info.role !== "user") {
        throw new Error(`Compaction parent must be a user message: ${input.parentID}`)
      }
      const userMessage = parent.info
      const compactionPart = parent.parts.find((part): part is SessionV1.CompactionPart => part.type === "compaction")

      let messages = input.messages
      let replay:
        | {
            info: SessionV1.User
            parts: SessionV1.Part[]
          }
        | undefined
      if (input.overflow) {
        const idx = input.messages.findIndex((m) => m.info.id === input.parentID)
        for (let i = idx - 1; i >= 0; i--) {
          const msg = input.messages[i]
          if (msg.info.role === "user" && !msg.parts.some((p) => p.type === "compaction")) {
            replay = { info: msg.info, parts: msg.parts }
            messages = input.messages.slice(0, i)
            break
          }
        }
        const hasContent =
          replay && messages.some((m) => m.info.role === "user" && !m.parts.some((p) => p.type === "compaction"))
        if (!hasContent) {
          replay = undefined
          messages = input.messages
        }
      }

      const { agent, model } = yield* compactionModel(userMessage)
      const cfg = yield* config.get()
      const history = compactionPart && messages.at(-1)?.info.id === input.parentID ? messages.slice(0, -1) : messages
      const ctx = yield* InstanceState.context
      // 5 Dec: automatic compaction at the threshold swaps in the summary written in the background, when it still
      // fits. A provider "too long" error (which replays the request) and /compact write their own.
      const swap =
        input.auto && !input.overflow
          ? yield* takeHeld({ sessionID: input.sessionID, history, model, cfg })
          : yield* dropHeld(input.sessionID)

      let msg!: SessionV1.Assistant
      let result!: SessionProcessor.Result
      let failed = false
      let tailStartID: MessageID | undefined
      let recent = ""
      const summaryMessage = (): SessionV1.Assistant => ({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: input.parentID,
        sessionID: input.sessionID,
        mode: "compaction",
        agent: "compaction",
        variant: userMessage.model.variant,
        summary: true,
        path: {
          cwd: ctx.directory,
          root: ctx.worktree,
        },
        cost: 0,
        tokens: {
          output: 0,
          input: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        modelID: model.id,
        providerID: model.providerID,
        time: {
          created: Date.now(),
        },
      })

      if (swap) {
        const now = Date.now()
        const usage = Session.getUsage({ model, usage: swap.usage ?? new Usage({}), metadata: swap.metadata })
        msg = {
          ...summaryMessage(),
          cost: usage.cost,
          tokens: usage.tokens,
          finish: "stop",
          time: { created: now, completed: now },
        }
        yield* session.updateMessage(msg)
        yield* session.updatePart({
          id: PartID.ascending(),
          messageID: msg.id,
          sessionID: input.sessionID,
          type: "text",
          text: swap.text,
          time: { start: now, end: now },
        })
        tailStartID = swap.anchorID
        const tailIndex = history.findIndex((message) => message.info.id === swap.anchorID)
        recent = JSON.stringify(
          yield* MessageV2.toModelMessagesEffect(history.slice(tailIndex), model, {
            stripMedia: true,
            toolOutputMaxChars: TOOL_OUTPUT_MAX_CHARS,
            checkpointLists: false,
          }),
        )
        result = "continue"
        yield* Effect.logInfo("background compaction used", { sessionID: input.sessionID, anchorID: swap.anchorID })
      } else {
        const prior = completedCompactions(history)
        const hidden = new Set(prior.flatMap((item) => [item.userIndex, item.assistantIndex]))
        const previousSummary = prior.at(-1)?.summary
        const selected = yield* select({
          messages: history.filter((_, index) => !hidden.has(index)),
          cfg,
          model,
        })
        tailStartID = selected.tail_start_id
        const request = yield* summaryRequest({
          sessionID: input.sessionID,
          head: selected.head,
          previousSummary,
          model,
        })
        const nextPrompt = request.prompt
        const modelMessages = request.messages
        const tailIndex = selected.tail_start_id
          ? history.findIndex((message) => message.info.id === selected.tail_start_id)
          : -1
        recent =
          tailIndex < 0
            ? ""
            : JSON.stringify(
                yield* MessageV2.toModelMessagesEffect(history.slice(tailIndex), model, {
                  stripMedia: true,
                  toolOutputMaxChars: TOOL_OUTPUT_MAX_CHARS,
                  checkpointLists: false,
                }),
              )
        // 10-24 (audit C07): a summary with no text must never count as a finished compaction (filterCompacted
        // would drop the older history with nothing in its place). Some open models answer the summary request
        // with only a tool call, which the processor drops; an empty first try is removed and asked again for
        // plain text, a second empty one ends the turn with an error and keeps the history.
        let processor!: SessionProcessor.Handle
        for (let attempt = 1; ; attempt++) {
          msg = summaryMessage()
          yield* session.updateMessage(msg)
          processor = yield* processors.create({
            assistantMessage: msg,
            sessionID: input.sessionID,
            model,
          })
          result = yield* processor.process({
            user: userMessage,
            agent,
            sessionID: input.sessionID,
            tools: {},
            system: [],
            messages: [
              ...modelMessages,
              {
                role: "user",
                content: [{ type: "text", text: attempt === 1 ? nextPrompt : nextPrompt + SUMMARY_TEXT_ONLY }],
              },
            ],
            model,
          })
          if (result !== "continue" || processor.message.error) break
          const written = (yield* session.messages({ sessionID: input.sessionID }).pipe(Effect.orDie)).find(
            (item) => item.info.id === msg.id,
          )
          if (written && summaryText(written)) break
          if (attempt === 1) {
            yield* session.removeMessage({ sessionID: input.sessionID, messageID: msg.id }).pipe(Effect.ignore)
            continue
          }
          processor.message.error = new SessionV1.ContextOverflowError({
            message: "The conversation could not be summarized to free space (the summary came back empty twice). Start a new session or try again.",
          }).toObject()
          processor.message.finish = "error"
          yield* session.updateMessage(processor.message)
          return "stop"
        }

        if (result === "compact") {
          processor.message.error = new SessionV1.ContextOverflowError({
            message: replay
              ? "Conversation history too large to compact - exceeds model context limit"
              : "Session too large to compact - context exceeds model limit even after stripping media",
          }).toObject()
          processor.message.finish = "error"
          yield* session.updateMessage(processor.message)
          return "stop"
        }

        failed = !!processor.message.error
      }

      if (compactionPart && tailStartID && compactionPart.tail_start_id !== tailStartID) {
        yield* session.updatePart({
          ...compactionPart,
          tail_start_id: tailStartID,
        })
      }

      if (result === "continue" && input.auto) {
        if (replay) {
          const original = replay.info
          const replayFormat = preserveFormat(original.format)
          const replayMsg = yield* session.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: input.sessionID,
            time: { created: Date.now() },
            agent: original.agent,
            model: original.model,
            ...(replayFormat ? { format: replayFormat } : {}),
            tools: original.tools,
            system: original.system,
          })
          for (const part of replay.parts) {
            if (part.type === "compaction") continue
            const replayPart =
              part.type === "file" && MessageV2.isMedia(part.mime)
                ? { type: "text" as const, text: `[Attached ${part.mime}: ${part.filename ?? "file"}]` }
                : part
            yield* session.updatePart({
              ...replayPart,
              id: PartID.ascending(),
              messageID: replayMsg.id,
              sessionID: input.sessionID,
            })
          }
        }

        if (!replay) {
          const info = yield* provider.getProvider(userMessage.model.providerID)
          if (
            (yield* plugin.trigger(
              "experimental.compaction.autocontinue",
              {
                sessionID: input.sessionID,
                agent: userMessage.agent,
                model: yield* provider
                  .getModel(userMessage.model.providerID, userMessage.model.modelID)
                  .pipe(Effect.orDie),
                provider: {
                  source: info.source,
                  info,
                  options: info.options,
                },
                message: userMessage,
                overflow: input.overflow === true,
              },
              { enabled: true },
            )).enabled
          ) {
            const headless = isHeadless()
              ? !(yield* session.get(input.sessionID).pipe(Effect.catchCause(() => Effect.succeed(undefined))))?.parentID
              : false
            const continueFormat = preserveFormat(userMessage.format)
            const continueMsg = yield* session.updateMessage({
              id: MessageID.ascending(),
              role: "user",
              sessionID: input.sessionID,
              time: { created: Date.now() },
              agent: userMessage.agent,
              model: userMessage.model,
              ...(continueFormat ? { format: continueFormat } : {}),
              ...(userMessage.tools ? { tools: userMessage.tools } : {}),
              ...(userMessage.system ? { system: userMessage.system } : {}),
            })
            const text = compactionContinueText({ overflow: input.overflow, headless })
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: continueMsg.id,
              sessionID: input.sessionID,
              type: "text",
              // Internal marker for auto-compaction followups so provider plugins
              // can distinguish them from manual post-compaction user prompts.
              // This is not a stable plugin contract and may change or disappear.
              metadata: { compaction_continue: true },
              synthetic: true,
              text,
              time: {
                start: Date.now(),
                end: Date.now(),
              },
            })
            // 12 Dec: when lossy compaction drops the initial user prompt in a headless top-level run,
            // re-pin the original task verbatim so exact paths, schemas, and pass criteria survive
            // across multiple compactions.
            if (headless && compactionPart) {
              const room = usable({ cfg, model, outputTokenMax: flags.outputTokenMax })
              const maxTaskTokens = Math.min(MAX_PINNED_TASK_TOKENS, Math.floor(room * 0.1))
              const allMsgs = yield* session
                .messages({ sessionID: input.sessionID })
                .pipe(Effect.catchCause(() => Effect.succeed(input.messages)))
              const pinned = originalTaskText(allMsgs, {
                beforeID: userMessage.id,
                tailStartID,
                maxTokens: maxTaskTokens,
              })
              if (pinned) {
                yield* session.updatePart({
                  id: PartID.ascending(),
                  messageID: continueMsg.id,
                  sessionID: input.sessionID,
                  type: "text",
                  metadata: { compaction_original_task: true },
                  synthetic: true,
                  text: `<original-task>\n${pinned}\n</original-task>`,
                  time: {
                    start: Date.now(),
                    end: Date.now(),
                  },
                })
              }
            }
          }
        }
      }

      if (failed) return "stop"
      if (result === "continue") {
        const written = (yield* session.messages({ sessionID: input.sessionID }).pipe(Effect.orDie)).find(
          (item) => item.info.id === msg.id,
        )
        const summary = summaryText(written ?? { info: msg, parts: [] })
        // Read when the compaction lands, not when its summary was written (a background summary may predate them).
        // A failure here never fails the compaction.
        const lists = yield* checkpointLists(input.sessionID).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
        const textPart = written?.parts.findLast(
          (part): part is SessionV1.TextPart => part.type === "text" && part.text.trim() !== "",
        )
        if (lists && textPart && (lists.subagents.length > 0 || lists.commands.length > 0))
          yield* session.updatePart({
            ...textPart,
            metadata: { ...textPart.metadata, [CheckpointLists.METADATA_KEY]: lists },
          })
        if (flags.experimentalEventSystem) {
          if (summary)
            yield* events.publish(SessionEvent.Compaction.Ended, {
              sessionID: input.sessionID,
              messageID: SessionMessage.ID.make(input.parentID),
              timestamp: DateTime.makeUnsafe(Date.now()),
              reason: input.auto ? "auto" : "manual",
              text: summary ?? "",
              recent,
            })
        }
        yield* events.publish(Event.Compacted, { sessionID: input.sessionID })
      }
      return result
    })

    const create = Effect.fn("SessionCompaction.create")(function* (input: {
      sessionID: SessionID
      agent: string
      model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
      auto: boolean
      overflow?: boolean
    }) {
      const msg = yield* session.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        model: input.model,
        sessionID: input.sessionID,
        agent: input.agent,
        time: { created: Date.now() },
      })
      yield* session.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: input.auto,
        overflow: input.overflow,
      })
      if (flags.experimentalEventSystem) {
        yield* events.publish(SessionEvent.Compaction.Started, {
          sessionID: input.sessionID,
          messageID: SessionMessage.ID.make(msg.id),
          timestamp: DateTime.makeUnsafe(Date.now()),
          reason: input.auto ? "auto" : "manual",
        })
      }
    })

    return Service.of({
      isOverflow,
      plan,
      prune,
      microcompact,
      precompute,
      process: processCompaction,
      create,
    })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Session.defaultLayer),
    Layer.provide(SessionProcessor.defaultLayer),
    Layer.provide(LLM.defaultLayer),
    Layer.provide(Agent.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(RuntimeFlags.defaultLayer),
    Layer.provide(EventV2Bridge.defaultLayer),
    Layer.provide(BackgroundJob.defaultLayer),
  ),
)

export const node = LayerNode.make(layer, [
  Config.node,
  Session.node,
  Agent.node,
  Plugin.node,
  SessionProcessor.node,
  LLM.node,
  Provider.node,
  EventV2Bridge.node,
  RuntimeFlags.node,
  BackgroundJob.node,
])

export * as SessionCompaction from "./compaction"
