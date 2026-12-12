import { afterEach, describe, expect, mock, test } from "bun:test"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2Bridge } from "@/event-v2-bridge"
import { APICallError } from "ai"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import * as Stream from "effect/Stream"
import { Config } from "@/config/config"
import { Image } from "@/image/image"
import { Agent } from "../../src/agent/agent"
import { LLM } from "../../src/session/llm"
import { SessionCompaction } from "../../src/session/compaction"
import { NUDGE_TEXT } from "../../src/session/nudge"
import { Token } from "@/util/token"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { provideTmpdirInstance, TestInstance } from "../fixture/fixture"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"

import type { Provider } from "@/provider/provider"
import * as SessionProcessorModule from "../../src/session/processor"
import { Snapshot } from "../../src/snapshot"
import { ProviderTest } from "../fake/provider"
import { testEffect } from "../lib/effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { TestConfig } from "../fixture/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { BackgroundJob } from "@/background/job"
import * as BackgroundCommand from "@/tool/shell/background"
import { CheckpointLists } from "../../src/session/checkpoint-lists"
import os from "os"
import { LLMEvent, Usage } from "@opencode-ai/llm"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

const usage = (input: ConstructorParameters<typeof Usage>[0]) => new Usage(input)

const basicUsage = () => usage({ inputTokens: 1, outputTokens: 1, totalTokens: 2 })

afterEach(() => {
  mock.restore()
})

function createModel(opts: {
  context: number
  output: number
  input?: number
  cost?: Provider.Model["cost"]
  npm?: string
}): Provider.Model {
  return {
    id: "test-model",
    providerID: "test",
    name: "Test",
    limit: {
      context: opts.context,
      input: opts.input,
      output: opts.output,
    },
    cost: opts.cost ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
    capabilities: {
      toolcall: true,
      attachment: false,
      reasoning: false,
      temperature: true,
      input: { text: true, image: false, audio: false, video: false },
      output: { text: true, image: false, audio: false, video: false },
    },
    api: { npm: opts.npm ?? "@ai-sdk/anthropic" },
    options: {},
  } as Provider.Model
}

const wide = () => ProviderTest.fake({ model: createModel({ context: 100_000, output: 32_000 }) })

function createUserMessage(sessionID: SessionID, text: string, synthetic?: boolean) {
  return Effect.gen(function* () {
    const ssn = yield* SessionNs.Service
    const msg = yield* ssn.updateMessage({
      id: MessageID.ascending(),
      role: "user",
      sessionID,
      agent: "build",
      model: ref,
      time: { created: Date.now() },
    })
    yield* ssn.updatePart({
      id: PartID.ascending(),
      messageID: msg.id,
      sessionID,
      type: "text",
      text,
      ...(synthetic ? { synthetic } : {}),
    })
    return msg
  })
}

function createAssistantMessage(sessionID: SessionID, parentID: MessageID, root: string) {
  return SessionNs.Service.use((ssn) =>
    ssn.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      sessionID,
      mode: "build",
      agent: "build",
      path: { cwd: root, root },
      cost: 0,
      tokens: {
        output: 0,
        input: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      modelID: ref.modelID,
      providerID: ref.providerID,
      parentID,
      time: { created: Date.now() },
      finish: "end_turn",
    }),
  )
}

function createSummaryAssistantMessage(sessionID: SessionID, parentID: MessageID, root: string, text: string) {
  return SessionNs.Service.use((ssn) =>
    Effect.gen(function* () {
      const msg = yield* ssn.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        sessionID,
        mode: "compaction",
        agent: "compaction",
        path: { cwd: root, root },
        cost: 0,
        tokens: {
          output: 0,
          input: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        modelID: ref.modelID,
        providerID: ref.providerID,
        parentID,
        summary: true,
        time: { created: Date.now() },
        finish: "end_turn",
      })
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID,
        type: "text",
        text,
      })
      return msg
    }),
  )
}

function createCompactionMarker(sessionID: SessionID) {
  return SessionNs.Service.use((ssn) =>
    Effect.gen(function* () {
      const msg = yield* ssn.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        model: ref,
        sessionID,
        agent: "build",
        time: { created: Date.now() },
      })
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: false,
      })
    }),
  )
}

function fake(
  input: Parameters<SessionProcessorModule.SessionProcessor.Interface["create"]>[0],
  result: "continue" | "compact",
  ssn: SessionNs.Interface,
) {
  const msg = input.assistantMessage
  return {
    get message() {
      return msg
    },
    updateToolCall: Effect.fn("TestSessionProcessor.updateToolCall")(() => Effect.succeed(undefined)),
    completeToolCall: Effect.fn("TestSessionProcessor.completeToolCall")(() => Effect.void),
    // a finished summary has text, like the real processor writes (an empty one is retried, see compaction.ts)
    process: Effect.fn("TestSessionProcessor.process")(function* () {
      if (result === "continue")
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: msg.id,
          sessionID: msg.sessionID,
          type: "text",
          text: "summary",
        })
      return result
    }),
  } satisfies SessionProcessorModule.SessionProcessor.Handle
}

function layer(result: "continue" | "compact") {
  return Layer.effect(
    SessionProcessorModule.SessionProcessor.Service,
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      return SessionProcessorModule.SessionProcessor.Service.of({
        create: Effect.fn("TestSessionProcessor.create")((input) => Effect.succeed(fake(input, result, ssn))),
      })
    }),
  )
}

function cfg(compaction?: ConfigV1.Info["compaction"]) {
  const base = Schema.decodeUnknownSync(ConfigV1.Info)({}) as ConfigV1.Info
  return TestConfig.layer({
    get: () => Effect.succeed({ ...base, compaction }),
  })
}

const deps = Layer.mergeAll(
  wide().layer,
  layer("continue").pipe(Layer.provide(SessionNs.defaultLayer)),
  Agent.defaultLayer,
  Plugin.defaultLayer,
  EventV2Bridge.defaultLayer,
  Config.defaultLayer,
  RuntimeFlags.layer({ experimentalEventSystem: true }),
  Database.defaultLayer,
  EventV2Bridge.defaultLayer,
  llm().layer,
  BackgroundJob.defaultLayer,
)

const env = Layer.mergeAll(
  SessionNs.defaultLayer,
  Database.defaultLayer,
  EventV2Bridge.defaultLayer,
  CrossSpawnSpawner.defaultLayer,
  SessionCompaction.layer.pipe(Layer.provide(SessionNs.defaultLayer), Layer.provideMerge(deps)),
)

const it = testEffect(env)

const compactionEnv = Layer.mergeAll(
  SessionNs.defaultLayer,
  Database.defaultLayer,
  EventV2Bridge.defaultLayer,
  CrossSpawnSpawner.defaultLayer,
)
const itCompaction = testEffect(compactionEnv)

type CompactionProcessOptions = {
  result?: "continue" | "compact"
  llm?: Layer.Layer<LLM.Service>
  plugin?: Layer.Layer<Plugin.Service>
  provider?: ReturnType<typeof ProviderTest.fake>
  config?: Layer.Layer<Config.Service>
  flags?: Partial<RuntimeFlags.Info>
}

function withCompaction(options?: CompactionProcessOptions) {
  return Effect.provide(compactionProcessLayer(options))
}

function compactionProcessLayer(options?: CompactionProcessOptions) {
  const events = EventV2Bridge.defaultLayer
  const status = SessionStatus.layer.pipe(Layer.provide(events))
  const processor = options?.llm
    ? SessionProcessorModule.SessionProcessor.layer.pipe(
        Layer.provide(summary),
        Layer.provide(Image.defaultLayer),
        Layer.provide(RuntimeFlags.layer({ experimentalEventSystem: true, ...options?.flags })),
        Layer.provide(status),
      )
    : layer(options?.result ?? "continue")
  return Layer.mergeAll(SessionCompaction.layer.pipe(Layer.provide(processor)), processor, events, status).pipe(
    Layer.provide(SessionNs.defaultLayer),
    Layer.provide((options?.provider ?? wide()).layer),
    Layer.provide(Snapshot.defaultLayer),
    Layer.provide(options?.llm ?? LLM.defaultLayer),
    Layer.provide(Permission.defaultLayer),
    Layer.provide(Agent.defaultLayer),
    Layer.provide(options?.plugin ?? Plugin.defaultLayer),
    Layer.provide(status),
    Layer.provide(events),
    Layer.provide(options?.config ?? Config.defaultLayer),
    Layer.provide(RuntimeFlags.layer({ experimentalEventSystem: true, ...options?.flags })),
    // merged, not only provided: a test reaches the same job registry the compaction reads (checkpoint lists)
    Layer.provideMerge(BackgroundJob.defaultLayer),
    Layer.provide(EventV2Bridge.defaultLayer),
  )
}

function createSummaryCompaction(sessionID: SessionID) {
  return SessionCompaction.use.create({ sessionID, agent: "build", model: ref, auto: false })
}

function readCompactionPart(sessionID: SessionID) {
  return SessionNs.use
    .messages({ sessionID })
    .pipe(
      Effect.map((messages) =>
        messages.at(-2)?.parts.find((item): item is SessionV1.CompactionPart => item.type === "compaction"),
      ),
    )
}

function llm() {
  const queue: Array<
    Stream.Stream<LLMEvent, unknown> | ((input: LLM.StreamInput) => Stream.Stream<LLMEvent, unknown>)
  > = []

  return {
    push(stream: Stream.Stream<LLMEvent, unknown> | ((input: LLM.StreamInput) => Stream.Stream<LLMEvent, unknown>)) {
      queue.push(stream)
    },
    layer: Layer.succeed(
      LLM.Service,
      LLM.Service.of({
        stream: (input) => {
          const item = queue.shift() ?? Stream.empty
          const stream = typeof item === "function" ? item(input) : item
          return stream.pipe(Stream.mapEffect((event) => Effect.succeed(event)))
        },
      }),
    ),
  }
}

function reply(
  text: string,
  capture?: (input: LLM.StreamInput) => void,
): (input: LLM.StreamInput) => Stream.Stream<LLMEvent, unknown> {
  return (input) => {
    capture?.(input)
    return Stream.make(
      LLMEvent.textStart({ id: "txt-0" }),
      LLMEvent.textDelta({ id: "txt-0", text }),
      LLMEvent.textEnd({ id: "txt-0" }),
      LLMEvent.stepFinish({
        index: 0,
        reason: "stop",
        usage: basicUsage(),
      }),
      LLMEvent.finish({
        reason: "stop",
        usage: basicUsage(),
      }),
    )
  }
}

function emptyReply(): (input: LLM.StreamInput) => Stream.Stream<LLMEvent, unknown> {
  return () =>
    Stream.make(
      LLMEvent.stepFinish({ index: 0, reason: "stop", usage: basicUsage() }),
      LLMEvent.finish({ reason: "stop", usage: basicUsage() }),
    )
}

function plugin(ready: Deferred.Deferred<void>) {
  return Layer.mock(Plugin.Service)({
    trigger: <Name extends string, Input, Output>(name: Name, _input: Input, output: Output) => {
      if (name !== "experimental.session.compacting") return Effect.succeed(output)
      return Effect.sync(() => Deferred.doneUnsafe(ready, Effect.void)).pipe(
        Effect.andThen(Effect.never),
        Effect.as(output),
      )
    },
    list: () => Effect.succeed([]),
    init: () => Effect.void,
  })
}

function autocontinue(enabled: boolean) {
  return Layer.mock(Plugin.Service)({
    trigger: <Name extends string, Input, Output>(name: Name, _input: Input, output: Output) => {
      if (name !== "experimental.compaction.autocontinue") return Effect.succeed(output)
      return Effect.sync(() => {
        ;(output as { enabled: boolean }).enabled = enabled
        return output
      })
    },
    list: () => Effect.succeed([]),
    init: () => Effect.void,
  })
}

describe("session.compaction.isOverflow", () => {
  it.live(
    "returns true when token count exceeds usable context",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 100_000, output: 32_000 })
        const tokens = { input: 75_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(true)
      }),
    ),
  )

  it.live(
    "returns false when token count within usable context",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 200_000, output: 32_000 })
        const tokens = { input: 100_000, output: 10_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(false)
      }),
    ),
  )

  it.live(
    "includes cache.read in token count",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 100_000, output: 32_000 })
        const tokens = { input: 60_000, output: 10_000, reasoning: 0, cache: { read: 10_000, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(true)
      }),
    ),
  )

  it.live(
    "respects input limit for input caps",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 400_000, input: 272_000, output: 128_000 })
        const tokens = { input: 271_000, output: 1_000, reasoning: 0, cache: { read: 2_000, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(true)
      }),
    ),
  )

  it.live(
    "returns false when input/output are within input caps",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 400_000, input: 272_000, output: 128_000 })
        const tokens = { input: 200_000, output: 20_000, reasoning: 0, cache: { read: 10_000, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(false)
      }),
    ),
  )

  it.live(
    "returns false when output within limit with input caps",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 200_000, input: 120_000, output: 10_000 })
        const tokens = { input: 50_000, output: 9_999, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(false)
      }),
    ),
  )

  // ─── Bug reproduction tests ───────────────────────────────────────────
  // These tests demonstrate that when limit.input is set, isOverflow()
  // does not subtract any headroom for the next model response. This means
  // compaction only triggers AFTER we've already consumed the full input
  // budget, leaving zero room for the next API call's output tokens.
  //
  // Compare: without limit.input, usable = context - output (reserves space).
  // With limit.input, usable = limit.input (reserves nothing).
  //
  // Related issues: #10634, #8089, #11086, #12621
  // Open PRs: #6875, #12924

  it.live(
    "BUG: no headroom when limit.input is set — compaction should trigger near boundary but does not",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        // Simulate Claude with prompt caching: input limit = 200K, output limit = 32K
        const model = createModel({ context: 200_000, input: 200_000, output: 32_000 })

        // We've used 198K tokens total. Only 2K under the input limit.
        // On the next turn, the full conversation (198K) becomes input,
        // plus the model needs room to generate output — this WILL overflow.
        const tokens = { input: 180_000, output: 15_000, reasoning: 0, cache: { read: 3_000, write: 0 } }
        // count = 180K + 3K + 15K = 198K
        // usable = limit.input = 200K (no output subtracted!)
        // 198K > 200K = false → no compaction triggered

        // WITHOUT limit.input: usable = 200K - 32K = 168K, and 198K > 168K = true ✓
        // WITH limit.input: usable = 200K, and 198K > 200K = false ✗

        // With 198K used and only 2K headroom, the next turn will overflow.
        // Compaction MUST trigger here.
        expect(yield* compact.isOverflow({ tokens, model })).toBe(true)
      }),
    ),
  )

  it.live(
    "BUG: without limit.input, same token count correctly triggers compaction",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        // Same model but without limit.input — uses context - output instead
        const model = createModel({ context: 200_000, output: 32_000 })

        // Same token usage as above
        const tokens = { input: 180_000, output: 15_000, reasoning: 0, cache: { read: 3_000, write: 0 } }
        // count = 198K
        // usable = context - output = 200K - 32K = 168K
        // 198K > 168K = true → compaction correctly triggered

        const result = yield* compact.isOverflow({ tokens, model })
        expect(result).toBe(true) // ← Correct: headroom is reserved
      }),
    ),
  )

  it.live(
    "BUG: asymmetry — limit.input model allows 30K more usage before compaction than equivalent model without it",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        // Two models with identical context/output limits, differing only in limit.input
        const withInputLimit = createModel({ context: 200_000, input: 200_000, output: 32_000 })
        const withoutInputLimit = createModel({ context: 200_000, output: 32_000 })

        // 170K total tokens — well above context-output (168K) but below input limit (200K)
        const tokens = { input: 166_000, output: 10_000, reasoning: 0, cache: { read: 5_000, write: 0 } }

        const withLimit = yield* compact.isOverflow({ tokens, model: withInputLimit })
        const withoutLimit = yield* compact.isOverflow({ tokens, model: withoutInputLimit })

        // Both models have identical real capacity — they should agree:
        expect(withLimit).toBe(true) // should compact (170K leaves no room for 32K output)
        expect(withoutLimit).toBe(true) // correctly compacts (170K > 168K)
      }),
    ),
  )

  it.live(
    "returns false when model context limit is 0",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 0, output: 32_000 })
        const tokens = { input: 100_000, output: 10_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(false)
      }),
    ),
  )

  it.live(
    "returns false when compaction.auto is disabled",
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const model = createModel({ context: 100_000, output: 32_000 })
          const tokens = { input: 75_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } }
          expect(yield* compact.isOverflow({ tokens, model })).toBe(false)
        }),
      {
        config: {
          compaction: { auto: false },
        },
      },
    ),
  )
})

describe("session.compaction.create", () => {
  it.live(
    "creates a compaction user message and part",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const ssn = yield* SessionNs.Service

        const info = yield* ssn.create({})

        yield* compact.create({
          sessionID: info.id,
          agent: "build",
          model: ref,
          auto: true,
          overflow: true,
        })

        const msgs = yield* ssn.messages({ sessionID: info.id })
        expect(msgs).toHaveLength(1)
        expect(msgs[0].info.role).toBe("user")
        expect(msgs[0].parts).toHaveLength(1)
        expect(msgs[0].parts[0]).toMatchObject({
          type: "compaction",
          auto: true,
          overflow: true,
        })
      }),
    ),
  )

  it.live.skip(
    "projects a compaction message to v2 (v2 projector disabled)",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const ssn = yield* SessionNs.Service
        const info = yield* ssn.create({})

        yield* compact.create({
          sessionID: info.id,
          agent: "build",
          model: ref,
          auto: true,
          overflow: true,
        })

        const v2 = yield* SessionV2.Service.use((svc) => svc.messages({ sessionID: info.id })).pipe(
          Effect.provide(SessionExecution.noopLayer),
          Effect.provide(SessionV2.defaultLayer),
        )
        expect(v2.at(-1)).toMatchObject({
          type: "compaction",
          reason: "auto",
          summary: "",
        })
      }),
    ),
  )
})

describe("session.compaction.prune", () => {
  it.live(
    "compacts old completed tool output",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const ssn = yield* SessionNs.Service
          const info = yield* ssn.create({})
          const a = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: a.id,
            sessionID: info.id,
            type: "text",
            text: "first",
          })
          const b: SessionV1.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: info.id,
            mode: "build",
            agent: "build",
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: {
              output: 0,
              input: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            modelID: ref.modelID,
            providerID: ref.providerID,
            parentID: a.id,
            time: { created: Date.now() },
            finish: "end_turn",
          }
          yield* ssn.updateMessage(b)
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: b.id,
            sessionID: info.id,
            type: "tool",
            callID: crypto.randomUUID(),
            tool: "bash",
            state: {
              status: "completed",
              input: {},
              output: "x".repeat(200_000),
              title: "done",
              metadata: {},
              time: { start: Date.now(), end: Date.now() },
            },
          })
          for (const text of ["second", "third"]) {
            const msg = yield* ssn.updateMessage({
              id: MessageID.ascending(),
              role: "user",
              sessionID: info.id,
              agent: "build",
              model: ref,
              time: { created: Date.now() },
            })
            yield* ssn.updatePart({
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: info.id,
              type: "text",
              text,
            })
          }

          yield* compact.prune({ sessionID: info.id })

          const msgs = yield* ssn.messages({ sessionID: info.id })
          const part = msgs.flatMap((msg) => msg.parts).find((part) => part.type === "tool")
          expect(part?.type).toBe("tool")
          expect(part?.state.status).toBe("completed")
          if (part?.type === "tool" && part.state.status === "completed") {
            expect(part.state.time.compacted).toBeNumber()
          }
        }),

      {
        config: {
          compaction: { prune: true },
        },
      },
    ),
  )

  it.live(
    "skips protected skill tool output",
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const ssn = yield* SessionNs.Service
        const info = yield* ssn.create({})
        const a = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: info.id,
          agent: "build",
          model: ref,
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: a.id,
          sessionID: info.id,
          type: "text",
          text: "first",
        })
        const b: SessionV1.Assistant = {
          id: MessageID.ascending(),
          role: "assistant",
          sessionID: info.id,
          mode: "build",
          agent: "build",
          path: { cwd: dir, root: dir },
          cost: 0,
          tokens: {
            output: 0,
            input: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          modelID: ref.modelID,
          providerID: ref.providerID,
          parentID: a.id,
          time: { created: Date.now() },
          finish: "end_turn",
        }
        yield* ssn.updateMessage(b)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: b.id,
          sessionID: info.id,
          type: "tool",
          callID: crypto.randomUUID(),
          tool: "skill",
          state: {
            status: "completed",
            input: {},
            output: "x".repeat(200_000),
            title: "done",
            metadata: {},
            time: { start: Date.now(), end: Date.now() },
          },
        })
        for (const text of ["second", "third"]) {
          const msg = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: msg.id,
            sessionID: info.id,
            type: "text",
            text,
          })
        }

        yield* compact.prune({ sessionID: info.id })

        const msgs = yield* ssn.messages({ sessionID: info.id })
        const part = msgs.flatMap((msg) => msg.parts).find((part) => part.type === "tool")
        expect(part?.type).toBe("tool")
        if (part?.type === "tool" && part.state.status === "completed") {
          expect(part.state.time.compacted).toBeUndefined()
        }
      }),
    ),
  )
})

describe("session.compaction.process", () => {
  it.instance(
    "throws when parent is not a user message",
    Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const reply = yield* createAssistantMessage(session.id, msg.id, test.directory)
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const exit = yield* Effect.exit(
        SessionCompaction.use.process({
          parentID: reply.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        }),
      )

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause)
        expect(error).toBeInstanceOf(Error)
        if (error instanceof Error) {
          expect(error.message).toContain(`Compaction parent must be a user message: ${reply.id}`)
        }
      }
    }),
  )

  it.instance(
    "publishes compacted event on continue",
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })
      const done = yield* Deferred.make<void, Error>()
      let seen = false
      const unsub = yield* events.listen((evt) => {
        if (evt.type !== SessionCompaction.Event.Compacted.type) return Effect.void
        if ((evt.data as typeof SessionCompaction.Event.Compacted.data.Type).sessionID !== session.id)
          return Effect.void
        seen = true
        Deferred.doneUnsafe(done, Effect.void)
        return Effect.void
      })
      yield* Effect.addFinalizer(() => unsub)

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      yield* Deferred.await(done).pipe(Effect.timeout("500 millis"))
      expect(result).toBe("continue")
      expect(seen).toBe(true)
    }),
  )

  itCompaction.instance(
    "marks summary message as errored on compact result",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      const summary = (yield* ssn.messages({ sessionID: session.id })).find(
        (msg) => msg.info.role === "assistant" && msg.info.summary,
      )

      expect(result).toBe("stop")
      expect(summary?.info.role).toBe("assistant")
      if (summary?.info.role === "assistant") {
        expect(summary.info.finish).toBe("error")
        expect(JSON.stringify(summary.info.error)).toContain("Session too large to compact")
      }
    }).pipe(withCompaction({ result: "compact" })),
  )

  it.instance(
    "adds synthetic continue prompt when auto is enabled",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
      })

      const all = yield* ssn.messages({ sessionID: session.id })
      const last = all.at(-1)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("user")
      expect(last?.parts[0]).toMatchObject({
        type: "text",
        synthetic: true,
        metadata: { compaction_continue: true },
      })
      if (last?.parts[0]?.type === "text") {
        expect(last.parts[0].text).toContain("Continue if you have next steps")
      }
    }),
  )

  it.instance(
    "uses autonomous continue prompt in headless top-level runs and preserves user message settings",
    Effect.gen(function* () {
      const prev = process.env.PRAEX_HEADLESS
      process.env.PRAEX_HEADLESS = "1"
      try {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        const format = new SessionV1.OutputFormatJsonSchema({
          type: "json_schema",
          schema: { type: "object" },
          retryCount: 2,
        })
        const msg = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: session.id,
          agent: "build",
          model: ref,
          system: "custom system",
          tools: { bash: true },
          format,
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: msg.id,
          sessionID: session.id,
          type: "text",
          text: "hello",
        })
        const msgs = yield* ssn.messages({ sessionID: session.id })

        const result = yield* SessionCompaction.use.process({
          parentID: msg.id,
          messages: msgs,
          sessionID: session.id,
          auto: true,
        })

        const all = yield* ssn.messages({ sessionID: session.id })
        const last = all.at(-1)

        expect(result).toBe("continue")
        expect(last?.info.role).toBe("user")
        if (last?.info.role === "user") {
          expect(last.info.system).toBe("custom system")
          expect(last.info.tools).toEqual({ bash: true })
          expect(last.info.format).toEqual(format)
        }
        expect(last?.parts[0]).toMatchObject({
          type: "text",
          synthetic: true,
          metadata: { compaction_continue: true },
        })
        if (last?.parts[0]?.type === "text") {
          expect(last.parts[0].text).toBe(SessionCompaction.COMPACTION_CONTINUE_HEADLESS)
          expect(last.parts[0].text).not.toContain("ask for clarification")
        }
      } finally {
        if (prev === undefined) delete process.env.PRAEX_HEADLESS
        else process.env.PRAEX_HEADLESS = prev
      }
    }),
  )

  it.instance(
    "keeps interactive continue prompt for subagents even when PRAEX_HEADLESS is set",
    Effect.gen(function* () {
      const prev = process.env.PRAEX_HEADLESS
      process.env.PRAEX_HEADLESS = "1"
      try {
        const ssn = yield* SessionNs.Service
        const parent = yield* ssn.create({})
        const child = yield* ssn.create({ parentID: parent.id })
        const msg = yield* createUserMessage(child.id, "subtask")
        const msgs = yield* ssn.messages({ sessionID: child.id })

        const result = yield* SessionCompaction.use.process({
          parentID: msg.id,
          messages: msgs,
          sessionID: child.id,
          auto: true,
        })

        const all = yield* ssn.messages({ sessionID: child.id })
        const last = all.at(-1)

        expect(result).toBe("continue")
        expect(last?.info.role).toBe("user")
        if (last?.parts[0]?.type === "text") {
          expect(last.parts[0].text).toBe(SessionCompaction.COMPACTION_CONTINUE_INTERACTIVE)
        }
      } finally {
        if (prev === undefined) delete process.env.PRAEX_HEADLESS
        else process.env.PRAEX_HEADLESS = prev
      }
    }),
  )

  test("compactionContinueText handles overflow and headless combinations", () => {
    expect(SessionCompaction.compactionContinueText({})).toBe(SessionCompaction.COMPACTION_CONTINUE_INTERACTIVE)
    expect(SessionCompaction.compactionContinueText({ headless: true })).toBe(
      SessionCompaction.COMPACTION_CONTINUE_HEADLESS,
    )
    const overflowHeadless = SessionCompaction.compactionContinueText({ overflow: true, headless: true })
    expect(overflowHeadless).toContain("large media attachments")
    expect(overflowHeadless).toContain(SessionCompaction.COMPACTION_CONTINUE_HEADLESS)
    expect(overflowHeadless).not.toContain("ask for clarification")
  })

  itCompaction.instance(
    "persists tail_start_id for retained recent turns",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "first")
      const keep = yield* createUserMessage(session.id, "second")
      yield* createUserMessage(session.id, "third")
      yield* createSummaryCompaction(session.id)

      const msgs = yield* ssn.messages({ sessionID: session.id })
      const parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({
        parentID: parent!,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      const part = yield* readCompactionPart(session.id)
      expect(part?.type).toBe("compaction")
      expect(part?.tail_start_id).toBe(keep.id)
    }).pipe(withCompaction({ config: cfg({ tail_turns: 2, preserve_recent_tokens: 10_000 }) })),
  )

  itCompaction.instance(
    "10-24: hidden loop messages do not count as turns when picking the retained tail",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "first")
      const keep = yield* createUserMessage(session.id, "second")
      yield* createUserMessage(session.id, "Continue: carry out the step you just described.", true)
      yield* createUserMessage(session.id, "third")
      yield* createUserMessage(session.id, NUDGE_TEXT.empty, true)
      yield* createSummaryCompaction(session.id)

      const msgs = yield* ssn.messages({ sessionID: session.id })
      yield* SessionCompaction.use.process({
        parentID: msgs.at(-1)!.info.id,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      const part = yield* readCompactionPart(session.id)
      expect(part?.tail_start_id).toBe(keep.id)
    }).pipe(withCompaction({ config: cfg({ tail_turns: 2, preserve_recent_tokens: 10_000 }) })),
  )

  itCompaction.instance(
    "shrinks retained tail to fit preserve token budget",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "first")
      yield* createUserMessage(session.id, "x".repeat(2_000))
      const keep = yield* createUserMessage(session.id, "tiny")
      yield* createSummaryCompaction(session.id)

      const msgs = yield* ssn.messages({ sessionID: session.id })
      const parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({
        parentID: parent!,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      const part = yield* readCompactionPart(session.id)
      expect(part?.type).toBe("compaction")
      expect(part?.tail_start_id).toBe(keep.id)
    }).pipe(withCompaction({ config: cfg({ tail_turns: 2, preserve_recent_tokens: 100 }) })),
  )

  itCompaction.instance(
    "falls back to full summary when even one recent turn exceeds preserve token budget",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "first")
        yield* createUserMessage(session.id, "y".repeat(2_000))
        yield* createSummaryCompaction(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        const part = yield* readCompactionPart(session.id)
        expect(part?.type).toBe("compaction")
        expect(part?.tail_start_id).toBeUndefined()
        expect(captured).toContain("yyyy")
      }).pipe(withCompaction({ llm: stub.layer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 20 }) }))
    },
    { git: true },
  )

  // 10-24 (audit C07): a summary with no text (the model answered with a tool call, which is dropped) must
  // never count as a finished compaction.
  itCompaction.instance(
    "10-24: an empty summary is retried once with a text-only request, and the second summary is used",
    () => {
      const stub = llm()
      let retried = ""
      stub.push(emptyReply())
      stub.push(reply("real summary", (input) => (retried = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "first")
        yield* createUserMessage(session.id, "second")
        yield* createSummaryCompaction(session.id)
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const result = yield* SessionCompaction.use.process({
          parentID: msgs.at(-1)!.info.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })
        expect(result).toBe("continue")
        expect(retried).toContain("Your previous reply contained no summary text")
        const summaries = (yield* ssn.messages({ sessionID: session.id })).filter(
          (msg) => msg.info.role === "assistant" && msg.info.summary,
        )
        expect(summaries).toHaveLength(1)
        expect(summaries[0].parts.some((part) => part.type === "text" && part.text === "real summary")).toBe(true)
      }).pipe(withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "10-24: two empty summaries end with an error and the history is kept",
    () => {
      const stub = llm()
      stub.push(emptyReply())
      stub.push(emptyReply())
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "keep me")
        yield* createUserMessage(session.id, "second")
        yield* createSummaryCompaction(session.id)
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const result = yield* SessionCompaction.use.process({
          parentID: msgs.at(-1)!.info.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })
        expect(result).toBe("stop")
        const after = yield* ssn.messages({ sessionID: session.id })
        const summary = after.find((msg) => msg.info.role === "assistant" && msg.info.summary)
        expect(summary?.info.role === "assistant" && summary.info.finish).toBe("error")
        expect(JSON.stringify(summary?.info.role === "assistant" ? summary.info.error : "")).toContain("could not be summarized")
        const visible = MessageV2.filterCompacted(after)
        expect(visible.some((msg) => msg.parts.some((part) => part.type === "text" && part.text === "keep me"))).toBe(true)
      }).pipe(withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "falls back to full summary when retained tail media exceeds preserve token budget",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older")
        const recent = yield* createUserMessage(session.id, "recent image turn")
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: recent.id,
          sessionID: session.id,
          type: "file",
          mime: "image/png",
          filename: "big.png",
          url: `data:image/png;base64,${"a".repeat(4_000)}`,
        })
        yield* createSummaryCompaction(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        const part = yield* readCompactionPart(session.id)
        expect(part?.type).toBe("compaction")
        expect(part?.tail_start_id).toBeUndefined()
        expect(captured).toContain("recent image turn")
        expect(captured).toContain("Attached image/png: big.png")
      }).pipe(withCompaction({ llm: stub.layer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 100 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "retains a split turn suffix when a later message fits the preserve token budget",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const test = yield* TestInstance
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older")
        const recent = yield* createUserMessage(session.id, "recent turn")
        const large = yield* createAssistantMessage(session.id, recent.id, test.directory)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: large.id,
          sessionID: session.id,
          type: "text",
          text: "z".repeat(2_000),
        })
        const keep = yield* createAssistantMessage(session.id, recent.id, test.directory)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: keep.id,
          sessionID: session.id,
          type: "text",
          text: "keep tail",
        })
        yield* createSummaryCompaction(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        const part = yield* readCompactionPart(session.id)
        expect(part?.type).toBe("compaction")
        expect(part?.tail_start_id).toBe(keep.id)
        expect(captured).toContain("zzzz")
        expect(captured).not.toContain("keep tail")

        const filtered = MessageV2.filterCompacted(yield* MessageV2.stream(session.id))
        expect(filtered.map((msg) => msg.info.id).slice(0, 3)).toEqual([parent!, expect.any(String), keep.id])
        expect(filtered[1]?.info.role).toBe("assistant")
        expect(filtered[1]?.info.role === "assistant" ? filtered[1].info.summary : false).toBe(true)
        expect(filtered.map((msg) => msg.info.id)).not.toContain(large.id)
      }).pipe(withCompaction({ llm: stub.layer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 100 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "allows plugins to disable synthetic continue prompt",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
      })

      const all = yield* ssn.messages({ sessionID: session.id })
      const last = all.at(-1)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("assistant")
      expect(
        all.some(
          (msg) =>
            msg.info.role === "user" &&
            msg.parts.some(
              (part) => part.type === "text" && part.synthetic && part.text.includes("Continue if you have next steps"),
            ),
        ),
      ).toBe(false)
    }).pipe(withCompaction({ plugin: autocontinue(false) })),
  )

  it.instance(
    "replays the prior user turn on overflow when earlier context exists",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "root")
      const replay = yield* createUserMessage(session.id, "image")
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: replay.id,
        sessionID: session.id,
        type: "file",
        mime: "image/png",
        filename: "cat.png",
        url: "https://example.com/cat.png",
      })
      const msg = yield* createUserMessage(session.id, "current")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
        overflow: true,
      })

      const last = (yield* ssn.messages({ sessionID: session.id })).at(-1)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("user")
      expect(last?.parts.some((part) => part.type === "file")).toBe(false)
      expect(
        last?.parts.some((part) => part.type === "text" && part.text.includes("Attached image/png: cat.png")),
      ).toBe(true)
    }),
  )

  it.instance(
    "falls back to overflow guidance when no replayable turn exists",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "earlier")
      const msg = yield* createUserMessage(session.id, "current")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
        overflow: true,
      })

      const last = (yield* ssn.messages({ sessionID: session.id })).at(-1)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("user")
      if (last?.parts[0]?.type === "text") {
        expect(last.parts[0].text).toContain("previous request exceeded the provider's size limit")
      }
    }),
  )

  itCompaction.instance(
    "stops quickly when aborted during retry backoff",
    () => {
      const stub = llm()
      stub.push(
        Stream.fromAsyncIterable(
          {
            async *[Symbol.asyncIterator]() {
              yield LLMEvent.stepStart({ index: 0 })
              throw new APICallError({
                message: "boom",
                url: "https://example.com/v1/chat/completions",
                requestBodyValues: {},
                statusCode: 503,
                responseHeaders: { "retry-after-ms": "10000" },
                responseBody: '{"error":"boom"}',
                isRetryable: true,
              })
            },
          },
          (err) => err,
        ),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const events = yield* EventV2Bridge.Service
        const ready = yield* Deferred.make<void>()
        const session = yield* ssn.create({})
        const msg = yield* createUserMessage(session.id, "hello")
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const off = yield* events.listen((evt) => {
          if (evt.type !== SessionStatus.Event.Status.type) return Effect.void
          const data = evt.data as typeof SessionStatus.Event.Status.data.Type
          if (data.sessionID !== session.id || data.status.type !== "retry") return Effect.void
          Deferred.doneUnsafe(ready, Effect.void)
          return Effect.void
        })
        yield* Effect.addFinalizer(() => off)

        const fiber = yield* SessionCompaction.use
          .process({
            parentID: msg.id,
            messages: msgs,
            sessionID: session.id,
            auto: false,
          })
          .pipe(Effect.forkChild)

        yield* Deferred.await(ready).pipe(Effect.timeout("1 second"))
        const start = Date.now()
        yield* Fiber.interrupt(fiber)
        const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("250 millis"))

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterrupts(exit.cause)).toBe(true)
          expect(Date.now() - start).toBeLessThan(250)
        }
      }).pipe(withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "does not leave a summary assistant when aborted before processor setup",
    () =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>()
        return yield* Effect.gen(function* () {
          const ssn = yield* SessionNs.Service
          const session = yield* ssn.create({})
          const msg = yield* createUserMessage(session.id, "hello")
          const msgs = yield* ssn.messages({ sessionID: session.id })
          const fiber = yield* SessionCompaction.use
            .process({
              parentID: msg.id,
              messages: msgs,
              sessionID: session.id,
              auto: false,
            })
            .pipe(Effect.forkChild)

          yield* Deferred.await(ready).pipe(Effect.timeout("1 second"))
          yield* Fiber.interrupt(fiber)
          const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("250 millis"))
          const all = yield* ssn.messages({ sessionID: session.id })

          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) expect(Cause.hasInterrupts(exit.cause)).toBe(true)
          expect(all.some((msg) => msg.info.role === "assistant" && msg.info.summary)).toBe(false)
        }).pipe(withCompaction({ plugin: plugin(ready) }))
      }),
    { git: true },
  )

  itCompaction.instance(
    "silently drops reasoning-delta arriving without prior reasoning-start",
    () => {
      // Regression: PR initially auto-created a reasoning Part for orphan deltas (no preceding
      // reasoning-start). Reverted to match dev — drop silently. Pinned here so any future
      // change to processor.ts reasoning-delta handling triggers this test.
      const stub = llm()
      stub.push(
        Stream.make(
          LLMEvent.reasoningDelta({ id: "orphan-1", text: "stray reasoning" }),
          LLMEvent.textStart({ id: "txt-0" }),
          LLMEvent.textDelta({ id: "txt-0", text: "summary" }),
          LLMEvent.textEnd({ id: "txt-0" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop", usage: basicUsage() }),
          LLMEvent.finish({ reason: "stop", usage: basicUsage() }),
        ),
      )
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        const msg = yield* createUserMessage(session.id, "hello")
        const msgs = yield* ssn.messages({ sessionID: session.id })
        yield* SessionCompaction.use.process({
          parentID: msg.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        const summary = (yield* ssn.messages({ sessionID: session.id })).find(
          (item) => item.info.role === "assistant" && item.info.summary,
        )
        expect(summary?.parts.some((part) => part.type === "reasoning")).toBe(false)
        // Sanity: the text part still got through.
        expect(summary?.parts.some((part) => part.type === "text" && part.text === "summary")).toBe(true)
      }).pipe(withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "does not allow tool calls while generating the summary",
    () => {
      const stub = llm()
      stub.push(
        Stream.make(
          LLMEvent.toolCall({ id: "call-1", name: "_noop", input: {} }),
          LLMEvent.stepFinish({
            index: 0,
            reason: "tool-calls",
            usage: basicUsage(),
          }),
          LLMEvent.finish({
            reason: "tool-calls",
            usage: basicUsage(),
          }),
        ),
      )
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        const msg = yield* createUserMessage(session.id, "hello")
        const msgs = yield* ssn.messages({ sessionID: session.id })
        yield* SessionCompaction.use.process({ parentID: msg.id, messages: msgs, sessionID: session.id, auto: false })

        const summary = (yield* ssn.messages({ sessionID: session.id })).find(
          (item) => item.info.role === "assistant" && item.info.summary,
        )

        expect(summary?.info.role).toBe("assistant")
        expect(summary?.parts.some((part) => part.type === "tool")).toBe(false)
      }).pipe(withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "summarizes only the head while keeping recent tail out of summary input",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(
        reply("summary", (input) => {
          captured = JSON.stringify(input.messages)
        }),
      )
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older context")
        yield* createUserMessage(session.id, "keep this turn")
        yield* createUserMessage(session.id, "and this one too")
        yield* createCompactionMarker(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({
          parentID: parent!,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        expect(captured).toContain("older context")
        expect(captured).not.toContain("keep this turn")
        expect(captured).not.toContain("and this one too")
        expect(captured).not.toContain("What did we do so far?")
      }).pipe(withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "anchors repeated compactions with the previous summary",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary one"))
      stub.push(
        reply("summary two", (input) => {
          captured = JSON.stringify(input.messages)
        }),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older context")
        yield* createUserMessage(session.id, "keep this turn")
        yield* createCompactionMarker(session.id)

        let msgs = yield* ssn.messages({ sessionID: session.id })
        let parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        yield* createUserMessage(session.id, "latest turn")
        yield* createCompactionMarker(session.id)

        msgs = MessageV2.filterCompacted(yield* MessageV2.stream(session.id))
        parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        expect(captured).toContain("<previous-summary>")
        expect(captured).toContain("summary one")
        expect(captured.match(/summary one/g)?.length).toBe(1)
        expect(captured).toContain("## Constraints & Preferences")
        expect(captured).toContain("## Progress")
      }).pipe(withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )

  itCompaction.instance("keeps recent pre-compaction turns across repeated compactions", () => {
    const stub = llm()
    stub.push(reply("summary one"))
    stub.push(reply("summary two"))

    return Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* createUserMessage(session.id, "one")
      const u2 = yield* createUserMessage(session.id, "two")
      const u3 = yield* createUserMessage(session.id, "three")
      yield* createCompactionMarker(session.id)

      let msgs = yield* ssn.messages({ sessionID: session.id })
      let parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

      const u4 = yield* createUserMessage(session.id, "four")
      yield* createCompactionMarker(session.id)

      msgs = MessageV2.filterCompacted(yield* MessageV2.stream(session.id))
      parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

      const filtered = MessageV2.filterCompacted(yield* MessageV2.stream(session.id))
      const ids = filtered.map((msg) => msg.info.id)

      expect(ids).not.toContain(u1.id)
      expect(ids).not.toContain(u2.id)
      expect(ids).toContain(u3.id)
      expect(ids).toContain(u4.id)
      expect(filtered.some((msg) => msg.info.role === "assistant" && msg.info.summary)).toBe(true)
      expect(
        filtered.some((msg) => msg.info.role === "user" && msg.parts.some((part) => part.type === "compaction")),
      ).toBe(true)
    }).pipe(withCompaction({ llm: stub.layer, config: cfg({ tail_turns: 2, preserve_recent_tokens: 10_000 }) }))
  })

  itCompaction.instance(
    "ignores previous summaries when sizing the retained tail",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const test = yield* TestInstance
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "older")
      const keep = yield* createUserMessage(session.id, "keep this turn")
      const keepReply = yield* createAssistantMessage(session.id, keep.id, test.directory)
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: keepReply.id,
        sessionID: session.id,
        type: "text",
        text: "keep reply",
      })

      yield* createCompactionMarker(session.id)
      const firstCompaction = (yield* ssn.messages({ sessionID: session.id })).at(-1)?.info.id
      expect(firstCompaction).toBeTruthy()
      yield* createSummaryAssistantMessage(session.id, firstCompaction!, test.directory, "summary ".repeat(800))

      const recent = yield* createUserMessage(session.id, "recent turn")
      const recentReply = yield* createAssistantMessage(session.id, recent.id, test.directory)
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: recentReply.id,
        sessionID: session.id,
        type: "text",
        text: "recent reply",
      })

      yield* createCompactionMarker(session.id)
      const msgs = yield* ssn.messages({ sessionID: session.id })
      const parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

      const part = yield* readCompactionPart(session.id)
      expect(part?.type).toBe("compaction")
      expect(part?.tail_start_id).toBe(keep.id)
    }).pipe(withCompaction({ config: cfg({ tail_turns: 2, preserve_recent_tokens: 500 }) })),
  )
})

// 5 Dec: background compaction. The wide test model has a usable window of 68k tokens (100k context, 32k output),
// so a summary starts for a finished response at 51k to 68k tokens.
const bgModel = () => createModel({ context: 100_000, output: 32_000 })

function assistantAt(sessionID: SessionID, parentID: MessageID, root: string, input: number, text: string) {
  return Effect.gen(function* () {
    const ssn = yield* SessionNs.Service
    const msg = yield* createAssistantMessage(sessionID, parentID, root)
    const info = { ...msg, tokens: { ...msg.tokens, input } }
    yield* ssn.updateMessage(info)
    yield* ssn.updatePart({ id: PartID.ascending(), messageID: msg.id, sessionID, type: "text", text })
    return info
  })
}

// A task with enough history (about 21k tokens) that a summary frees what the loop asks of one (8k here).
function bigTask(sessionID: SessionID, label: string) {
  return createUserMessage(sessionID, `${label}\n${"lorem ipsum ".repeat(7_000)}`)
}

function precomputeNow(sessionID: SessionID) {
  return Effect.gen(function* () {
    const messages = yield* SessionNs.Service.use((ssn) => ssn.messages({ sessionID }))
    yield* SessionCompaction.use.precompute({ sessionID, messages, model: bgModel() })
  })
}

// Creates the compaction request and runs it the way prompt.ts does; returns the compaction message's id.
function compactNow(sessionID: SessionID, input: { auto: boolean; overflow?: boolean; model?: typeof ref }) {
  return Effect.gen(function* () {
    yield* SessionCompaction.use.create({
      sessionID,
      agent: "build",
      model: input.model ?? ref,
      auto: input.auto,
      overflow: input.overflow,
    })
    const msgs = yield* SessionNs.Service.use((ssn) => ssn.messages({ sessionID }))
    const parentID = msgs.at(-1)!.info.id
    const result = yield* SessionCompaction.use.process({
      parentID,
      messages: msgs,
      sessionID,
      auto: input.auto,
      overflow: input.overflow,
    })
    expect(result).toBe("continue")
    return parentID
  })
}

function summaryOf(sessionID: SessionID) {
  return SessionNs.Service.use((ssn) => ssn.messages({ sessionID })).pipe(
    Effect.map((all) => {
      const msg = all.findLast((item) => item.info.role === "assistant" && item.info.summary)
      return {
        info: msg?.info,
        text: msg?.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
      }
    }),
  )
}

function compactionPartOf(sessionID: SessionID, parentID: MessageID) {
  return SessionNs.Service.use((ssn) => ssn.messages({ sessionID })).pipe(
    Effect.map((all) =>
      all
        .find((msg) => msg.info.id === parentID)
        ?.parts.find((part): part is SessionV1.CompactionPart => part.type === "compaction"),
    ),
  )
}

function failing(calls: unknown[]): (input: LLM.StreamInput) => Stream.Stream<LLMEvent, unknown> {
  return (input) => {
    calls.push(input)
    return Stream.fail(new Error("provider down"))
  }
}

describe("session.compaction background", () => {
  itCompaction.instance("swaps in the summary written ahead of the threshold", () => {
    const stub = llm()
    const calls: LLM.StreamInput[] = []
    stub.push(reply("held summary", (input) => calls.push(input)))
    stub.push(reply("fresh summary", (input) => calls.push(input)))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* bigTask(session.id, "first task")
      const a1 = yield* assistantAt(session.id, u1.id, test.directory, 60_000, "first reply")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(1)
      const request = JSON.stringify(calls[0].messages)
      expect(request).toContain("first task")
      expect(request).not.toContain("first reply")

      // a later step in the window keeps the summary already held
      const a2 = yield* assistantAt(session.id, u1.id, test.directory, 64_000, "second reply")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(1)

      const a3 = yield* assistantAt(session.id, u1.id, test.directory, 70_000, "third reply")
      const parentID = yield* compactNow(session.id, { auto: true })

      expect(calls).toHaveLength(1)
      const summary = yield* summaryOf(session.id)
      expect(summary.text).toBe("held summary")
      expect(summary.info?.role === "assistant" ? summary.info.finish : undefined).toBe("stop")
      expect(summary.info?.role === "assistant" ? summary.info.tokens.output : undefined).toBe(1)
      expect((yield* compactionPartOf(session.id, parentID))?.tail_start_id).toBe(a1.id)

      const filtered = MessageV2.filterCompacted(yield* MessageV2.stream(session.id))
      const ids = filtered.map((msg) => msg.info.id)
      expect(ids.slice(0, 5)).toEqual([parentID, summary.info!.id, a1.id, a2.id, a3.id])
      expect(ids).not.toContain(u1.id)
    }).pipe(withCompaction({ llm: stub.layer }))
  })

  itCompaction.instance("starts only in the lead window before the threshold", () => {
    const stub = llm()
    const calls: LLM.StreamInput[] = []
    stub.push(reply("held summary", (input) => calls.push(input)))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* bigTask(session.id, "task")
      yield* assistantAt(session.id, u1.id, test.directory, 40_000, "early")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(0)
      yield* assistantAt(session.id, u1.id, test.directory, 68_000, "at the threshold")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(0)
      yield* assistantAt(session.id, u1.id, test.directory, 52_000, "in the window")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(1)
    }).pipe(withCompaction({ llm: stub.layer }))
  })

  itCompaction.instance("does not start when a summary would free too little", () => {
    const stub = llm()
    const calls: LLM.StreamInput[] = []
    stub.push(reply("held summary", (input) => calls.push(input)))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      // 60k tokens used, but nearly all of it is the fixed prompt: the loop would not compact this
      const u1 = yield* createUserMessage(session.id, "short task")
      yield* assistantAt(session.id, u1.id, test.directory, 60_000, "reply")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(0)
    }).pipe(withCompaction({ llm: stub.layer }))
  })

  itCompaction.instance("does not start when switched off", () => {
    const stub = llm()
    const calls: LLM.StreamInput[] = []
    stub.push(reply("held summary", (input) => calls.push(input)))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* bigTask(session.id, "task")
      yield* assistantAt(session.id, u1.id, test.directory, 60_000, "reply")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(0)
    }).pipe(withCompaction({ llm: stub.layer, flags: { backgroundCompaction: false } }))
  })

  itCompaction.instance("does not start when automatic compaction is off", () => {
    const stub = llm()
    const calls: LLM.StreamInput[] = []
    stub.push(reply("held summary", (input) => calls.push(input)))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* bigTask(session.id, "task")
      yield* assistantAt(session.id, u1.id, test.directory, 60_000, "reply")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(0)
    }).pipe(withCompaction({ llm: stub.layer, config: cfg({ auto: false }) }))
  })

  for (const background of [false, true]) {
    itCompaction.instance(`follows compaction.background = ${background} in the config`, () => {
      const stub = llm()
      const calls: LLM.StreamInput[] = []
      stub.push(reply("held summary", (input) => calls.push(input)))
      return Effect.gen(function* () {
        const test = yield* TestInstance
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        const u1 = yield* bigTask(session.id, "task")
        yield* assistantAt(session.id, u1.id, test.directory, 60_000, "reply")
        yield* precomputeNow(session.id)
        expect(calls).toHaveLength(background ? 1 : 0)
      }).pipe(withCompaction({ llm: stub.layer, config: cfg({ background }) }))
    })
  }

  itCompaction.instance("writes a fresh summary for /compact and for a provider overflow", () => {
    const stub = llm()
    const calls: LLM.StreamInput[] = []
    stub.push(reply("held summary", (input) => calls.push(input)))
    stub.push(reply("manual summary", (input) => calls.push(input)))
    stub.push(reply("held summary two", (input) => calls.push(input)))
    stub.push(reply("overflow summary", (input) => calls.push(input)))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* bigTask(session.id, "task")
      yield* assistantAt(session.id, u1.id, test.directory, 60_000, "reply")
      yield* precomputeNow(session.id)
      yield* assistantAt(session.id, u1.id, test.directory, 70_000, "more")
      yield* compactNow(session.id, { auto: false })
      expect(calls).toHaveLength(2)
      expect((yield* summaryOf(session.id)).text).toBe("manual summary")

      const u2 = yield* bigTask(session.id, "next task")
      yield* assistantAt(session.id, u2.id, test.directory, 60_000, "next reply")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(3)
      yield* compactNow(session.id, { auto: true, overflow: true })
      expect(calls).toHaveLength(4)
      expect((yield* summaryOf(session.id)).text).toBe("overflow summary")
    }).pipe(withCompaction({ llm: stub.layer }))
  })

  itCompaction.instance("writes a fresh summary when the held one no longer fits", () => {
    const stub = llm()
    const calls: LLM.StreamInput[] = []
    stub.push(reply("held summary", (input) => calls.push(input)))
    stub.push(reply("fresh summary", (input) => calls.push(input)))
    stub.push(reply("held summary two", (input) => calls.push(input)))
    stub.push(reply("fresh summary two", (input) => calls.push(input)))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      // the verbatim tail since the summary's start is longer than 40% of the usable window (27.2k tokens)
      const u1 = yield* bigTask(session.id, "task")
      yield* assistantAt(session.id, u1.id, test.directory, 60_000, "reply")
      yield* precomputeNow(session.id)
      yield* assistantAt(session.id, u1.id, test.directory, 70_000, "z".repeat(120_000))
      yield* compactNow(session.id, { auto: true })
      expect(calls).toHaveLength(2)
      expect((yield* summaryOf(session.id)).text).toBe("fresh summary")

      // its start message is gone (reverted) by the time compaction is due
      const u2 = yield* bigTask(session.id, "next task")
      const a2 = yield* assistantAt(session.id, u2.id, test.directory, 60_000, "next reply")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(3)
      yield* ssn.removeMessage({ sessionID: session.id, messageID: a2.id })
      yield* assistantAt(session.id, u2.id, test.directory, 70_000, "other reply")
      yield* compactNow(session.id, { auto: true })
      expect(calls).toHaveLength(4)
      expect((yield* summaryOf(session.id)).text).toBe("fresh summary two")
    }).pipe(withCompaction({ llm: stub.layer }))
  })

  itCompaction.instance("writes a fresh summary when the compaction model changed", () => {
    const stub = llm()
    const calls: LLM.StreamInput[] = []
    stub.push(reply("held summary", (input) => calls.push(input)))
    stub.push(reply("fresh summary", (input) => calls.push(input)))
    const base = bgModel()
    const other = { ...base, id: ModelV2.ID.make("other-model") }
    const provider = ProviderTest.fake({
      model: base,
      getModel: (_providerID, modelID) => Effect.succeed(modelID === other.id ? other : base),
    })
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* bigTask(session.id, "task")
      yield* assistantAt(session.id, u1.id, test.directory, 60_000, "reply")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(1)
      yield* assistantAt(session.id, u1.id, test.directory, 70_000, "more")
      yield* compactNow(session.id, { auto: true, model: { providerID: ref.providerID, modelID: other.id } })
      expect(calls).toHaveLength(2)
      expect((yield* summaryOf(session.id)).text).toBe("fresh summary")
    }).pipe(withCompaction({ llm: stub.layer, provider }))
  })

  itCompaction.instance("a cancelled compaction stops the summary it was waiting for", () => {
    const stub = llm()
    let stopped = false
    stub.push(() => Stream.never.pipe(Stream.ensuring(Effect.sync(() => (stopped = true)))))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* bigTask(session.id, "task")
      yield* assistantAt(session.id, u1.id, test.directory, 60_000, "reply")
      yield* precomputeNow(session.id)
      yield* assistantAt(session.id, u1.id, test.directory, 70_000, "more")
      yield* SessionCompaction.use.create({ sessionID: session.id, agent: "build", model: ref, auto: true })
      const msgs = yield* ssn.messages({ sessionID: session.id })
      const fiber = yield* SessionCompaction.use
        .process({ parentID: msgs.at(-1)!.info.id, messages: msgs, sessionID: session.id, auto: true })
        .pipe(Effect.forkChild)
      yield* Effect.sleep("50 millis")
      expect(stopped).toBe(false)
      yield* Fiber.interrupt(fiber)
      expect(stopped).toBe(true)
    }).pipe(withCompaction({ llm: stub.layer }))
  })

  itCompaction.instance("holds summaries for at most 32 sessions", () => {
    const stub = llm()
    const stopped: number[] = []
    for (let i = 0; i < 33; i++)
      stub.push(() => Stream.never.pipe(Stream.ensuring(Effect.sync(() => stopped.push(i)))))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      for (let i = 0; i < 33; i++) {
        const session = yield* ssn.create({})
        const u = yield* bigTask(session.id, `task ${i}`)
        yield* assistantAt(session.id, u.id, test.directory, 60_000, "reply")
        yield* precomputeNow(session.id)
      }
      yield* Effect.sleep("20 millis")
      expect(stopped).toEqual([0])
    }).pipe(withCompaction({ llm: stub.layer }))
  })

  itCompaction.instance("falls back after a failed summary and stops after two failures", () => {
    const stub = llm()
    const calls: unknown[] = []
    stub.push(failing(calls))
    stub.push(reply("fresh summary", (input) => calls.push(input)))
    stub.push(failing(calls))
    stub.push(failing(calls))
    stub.push(failing(calls))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* bigTask(session.id, "task")
      yield* assistantAt(session.id, u1.id, test.directory, 60_000, "reply")
      yield* precomputeNow(session.id)
      yield* assistantAt(session.id, u1.id, test.directory, 70_000, "more")
      yield* compactNow(session.id, { auto: true })
      expect(calls).toHaveLength(2)
      expect((yield* summaryOf(session.id)).text).toBe("fresh summary")

      const u2 = yield* bigTask(session.id, "next task")
      yield* assistantAt(session.id, u2.id, test.directory, 60_000, "one")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(3)
      yield* Effect.sleep("20 millis")
      // the same start again would repeat the failed request
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(3)
      yield* assistantAt(session.id, u2.id, test.directory, 62_000, "two")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(4)
      yield* Effect.sleep("20 millis")
      yield* assistantAt(session.id, u2.id, test.directory, 64_000, "three")
      yield* precomputeNow(session.id)
      expect(calls).toHaveLength(4)
    }).pipe(withCompaction({ llm: stub.layer }))
  })
})

describe("util.token.estimate", () => {
  test("estimates tokens from text (4 chars per token)", () => {
    const text = "x".repeat(4000)
    expect(Token.estimate(text)).toBe(1000)
  })

  test("estimates tokens from larger text", () => {
    const text = "y".repeat(20_000)
    expect(Token.estimate(text)).toBe(5000)
  })

  test("returns 0 for empty string", () => {
    expect(Token.estimate("")).toBe(0)
  })
})

describe("SessionNs.getUsage", () => {
  test("normalizes standard usage to token format", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }),
    })

    expect(result.tokens.input).toBe(1000)
    expect(result.tokens.output).toBe(500)
    expect(result.tokens.reasoning).toBe(0)
    expect(result.tokens.cache.read).toBe(0)
    expect(result.tokens.cache.write).toBe(0)
  })

  test("extracts cached tokens to cache.read", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500, cacheReadInputTokens: 200 }),
    })

    expect(result.tokens.input).toBe(800)
    expect(result.tokens.cache.read).toBe(200)
  })

  test("handles anthropic cache write metadata", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }),
      metadata: {
        anthropic: {
          cacheCreationInputTokens: 300,
        },
      },
    })

    expect(result.tokens.cache.write).toBe(300)
  })

  test("subtracts cached tokens for anthropic provider", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    // AI SDK v6 normalizes inputTokens to include cached tokens for all providers
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500, cacheReadInputTokens: 200 }),
      metadata: {
        anthropic: {},
      },
    })

    expect(result.tokens.input).toBe(800)
    expect(result.tokens.cache.read).toBe(200)
  })

  test("separates reasoning tokens from output tokens", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, reasoningTokens: 100, totalTokens: 1500 }),
    })

    expect(result.tokens.input).toBe(1000)
    expect(result.tokens.output).toBe(400)
    expect(result.tokens.reasoning).toBe(100)
    expect(result.tokens.total).toBe(1500)
  })

  test("does not double count reasoning tokens in cost", () => {
    const model = createModel({
      context: 100_000,
      output: 32_000,
      cost: {
        input: 0,
        output: 15,
        cache: { read: 0, write: 0 },
      },
    })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 0, outputTokens: 1_000_000, reasoningTokens: 250_000, totalTokens: 1_000_000 }),
    })

    expect(result.tokens.output).toBe(750_000)
    expect(result.tokens.reasoning).toBe(250_000)
    expect(result.cost).toBe(15)
  })

  test("handles undefined optional values gracefully", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
    })

    expect(result.tokens.input).toBe(0)
    expect(result.tokens.output).toBe(0)
    expect(result.tokens.reasoning).toBe(0)
    expect(result.tokens.cache.read).toBe(0)
    expect(result.tokens.cache.write).toBe(0)
    expect(Number.isNaN(result.cost)).toBe(false)
  })

  test("calculates cost correctly", () => {
    const model = createModel({
      context: 100_000,
      output: 32_000,
      cost: {
        input: 3,
        output: 15,
        cache: { read: 0.3, write: 3.75 },
      },
    })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1_000_000, outputTokens: 100_000, totalTokens: 1_100_000 }),
    })

    expect(result.cost).toBe(3 + 1.5)
  })

  test("uses authoritative Copilot billed cost when provided", () => {
    const result = SessionNs.getUsage({
      model: createModel({
        context: 100_000,
        output: 32_000,
        cost: { input: 3, output: 15, cache: { read: 0.3, write: 0.3 } },
      }),
      usage: usage({ inputTokens: 11_774, outputTokens: 39, totalTokens: 11_813 }),
      metadata: { copilot: { totalNanoAiu: 4_473_525_000 } },
    })

    expect(result.cost).toBe(0.04473525)
  })

  test("uses matching context cost tier before over-200k fallback", () => {
    const model = createModel({
      context: 1_000_000,
      output: 32_000,
      cost: {
        input: 1,
        output: 2,
        cache: { read: 0.1, write: 0.5 },
        tiers: [
          {
            input: 3,
            output: 4,
            cache: { read: 0.3, write: 1.5 },
            tier: { type: "context", size: 200_000 },
          },
          {
            input: 5,
            output: 6,
            cache: { read: 0.5, write: 2.5 },
            tier: { type: "context", size: 500_000 },
          },
        ],
        experimentalOver200K: {
          input: 100,
          output: 100,
          cache: { read: 100, write: 100 },
        },
      },
    })
    const result = SessionNs.getUsage({
      model,
      usage: usage({
        inputTokens: 650_000,
        outputTokens: 100_000,
        totalTokens: 750_000,
        cacheReadInputTokens: 100_000,
      }),
    })

    expect(result.tokens.input).toBe(550_000)
    expect(result.cost).toBe(2.75 + 0.6 + 0.05)
  })

  test("falls back to over-200k pricing when no cost tier matches", () => {
    const model = createModel({
      context: 1_000_000,
      output: 32_000,
      cost: {
        input: 1,
        output: 2,
        cache: { read: 0.1, write: 0.5 },
        tiers: [
          {
            input: 5,
            output: 6,
            cache: { read: 0.5, write: 2.5 },
            tier: { type: "context", size: 500_000 },
          },
        ],
        experimentalOver200K: {
          input: 3,
          output: 4,
          cache: { read: 0.3, write: 1.5 },
        },
      },
    })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 300_000, outputTokens: 100_000, totalTokens: 400_000 }),
    })

    expect(result.cost).toBe(0.9 + 0.4)
  })

  test.each(["@ai-sdk/anthropic", "@ai-sdk/amazon-bedrock", "@ai-sdk/google-vertex/anthropic"])(
    "computes total from components for %s models",
    (npm) => {
      const model = createModel({ context: 100_000, output: 32_000, npm })
      // AI SDK v6: inputTokens includes cached tokens for all providers
      const item = usage({
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        cacheReadInputTokens: 200,
      })
      if (npm === "@ai-sdk/amazon-bedrock") {
        const result = SessionNs.getUsage({
          model,
          usage: item,
          metadata: {
            bedrock: {
              usage: {
                cacheWriteInputTokens: 300,
              },
            },
          },
        })

        // inputTokens (1000) includes cache, so adjusted = 1000 - 200 - 300 = 500
        expect(result.tokens.input).toBe(500)
        expect(result.tokens.cache.read).toBe(200)
        expect(result.tokens.cache.write).toBe(300)
        // total = adjusted (500) + output (500) + cacheRead (200) + cacheWrite (300)
        expect(result.tokens.total).toBe(1500)
        return
      }

      const result = SessionNs.getUsage({
        model,
        usage: item,
        metadata: {
          anthropic: {
            cacheCreationInputTokens: 300,
          },
        },
      })

      // inputTokens (1000) includes cache, so adjusted = 1000 - 200 - 300 = 500
      expect(result.tokens.input).toBe(500)
      expect(result.tokens.cache.read).toBe(200)
      expect(result.tokens.cache.write).toBe(300)
      // total = adjusted (500) + output (500) + cacheRead (200) + cacheWrite (300)
      expect(result.tokens.total).toBe(1500)
    },
  )

  test("extracts cache write tokens from vertex metadata key", () => {
    const model = createModel({ context: 100_000, output: 32_000, npm: "@ai-sdk/google-vertex/anthropic" })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500, cacheReadInputTokens: 200 }),
      metadata: {
        vertex: {
          cacheCreationInputTokens: 300,
        },
      },
    })

    expect(result.tokens.input).toBe(500)
    expect(result.tokens.cache.read).toBe(200)
    expect(result.tokens.cache.write).toBe(300)
  })
})

// 6 Dec: hand-port of upstream #65136 (see src/session/checkpoint-lists.ts)
describe("compaction checkpoint lists", () => {
  itCompaction.instance(
    "6 Dec: the summary keeps subagent ids and background commands, the model sees them, the next compaction does not copy them",
    () => {
      const stub = llm()
      let secondInput = ""
      stub.push(reply("first summary"))
      stub.push(reply("second summary", (input) => (secondInput = JSON.stringify(input.messages))))
      const started: { pid: number; owner: string }[] = []
      let jobID: string | undefined
      const cleanup = Effect.gen(function* () {
        for (const item of started) BackgroundCommand.stop(item.pid, item.owner, 0)
        if (jobID) yield* (yield* BackgroundJob.Service).cancel(jobID)
      })
      const run = (owner: string) => {
        const out = BackgroundCommand.start({
          shell: "/bin/sh",
          command: "sleep 30",
          cwd: os.tmpdir(),
          env: process.env,
          owner,
          onExit: () => {},
        })
        started.push({ pid: out.pid, owner })
        return out
      }
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const jobs = yield* BackgroundJob.Service
        const session = yield* ssn.create({})
        const searching = yield* ssn.create({ parentID: session.id, title: "Find the config loader", agent: "explore" })
        const serving = yield* ssn.create({ parentID: session.id, title: "Run the dev server", agent: "general" })
        const done = yield* ssn.create({ parentID: session.id, title: "Old research" })
        jobID = searching.id
        yield* jobs.start({
          id: searching.id,
          type: "task",
          metadata: { parentSessionId: session.id, background: true },
          run: Effect.never,
        })
        run(serving.id)
        const own = run(session.id)

        yield* createUserMessage(session.id, "first")
        yield* createUserMessage(session.id, "second")
        yield* createSummaryCompaction(session.id)
        let msgs = yield* ssn.messages({ sessionID: session.id })
        expect(
          yield* SessionCompaction.use.process({ parentID: msgs.at(-1)!.info.id, messages: msgs, sessionID: session.id, auto: false }),
        ).toBe("continue")

        msgs = yield* ssn.messages({ sessionID: session.id })
        const summary = msgs.find((msg) => msg.info.role === "assistant" && msg.info.summary)!
        const text = summary.parts.find((part): part is SessionV1.TextPart => part.type === "text")!
        expect(text.text).toBe("first summary")
        const lists = CheckpointLists.read(text.metadata)!
        // running first (their order follows time.updated, which can tie inside one millisecond), idle after
        expect(lists.subagents.slice(0, 2).map((item) => item.id).sort()).toEqual([searching.id, serving.id].sort())
        expect(lists.subagents.slice(0, 2).every((item) => item.status === "running")).toBe(true)
        expect(lists.subagents[2]).toEqual({ id: done.id, title: "Old research", status: "idle" })
        expect(lists.subagents.find((item) => item.id === searching.id)).toMatchObject({
          agent: "explore",
          title: "Find the config loader",
        })
        expect(lists.commands).toEqual([{ pid: own.pid, command: "sleep 30", log: own.log }])

        // what the model is sent after the compaction
        const model = yield* MessageV2.toModelMessagesEffect(MessageV2.filterCompacted(msgs), createModel({ context: 100_000, output: 32_000 }))
        const sent = JSON.stringify(model)
        expect(sent).toContain("first summary")
        expect(sent).toContain(`- ${searching.id} (explore, running): Find the config loader`)
        expect(sent).toContain(`- ${done.id} (idle): Old research`)
        expect(sent).toContain(`- pid ${own.pid}: sleep 30 (output: ${own.log})`)
        expect(sent).not.toContain(CheckpointLists.METADATA_KEY)

        // a second compaction collects a fresh list and never carries the old block into its own input
        BackgroundCommand.stop(own.pid, session.id, 0)
        yield* createUserMessage(session.id, "third")
        yield* createSummaryCompaction(session.id)
        msgs = yield* ssn.messages({ sessionID: session.id })
        yield* SessionCompaction.use.process({ parentID: msgs.at(-1)!.info.id, messages: msgs, sessionID: session.id, auto: false })
        // the old summary text is handed on as <previous-summary>, without the list
        expect(secondInput).toContain("<previous-summary>")
        expect(secondInput).toContain("first summary")
        expect(secondInput).not.toContain("<subagents>")
        expect(secondInput).not.toContain(CheckpointLists.NOTE)
        msgs = yield* ssn.messages({ sessionID: session.id })
        const latest = msgs.findLast((msg) => msg.info.role === "assistant" && msg.info.summary)!
        const latestText = latest.parts.find((part): part is SessionV1.TextPart => part.type === "text")!
        expect(latestText.text).toBe("second summary")
        expect(CheckpointLists.read(latestText.metadata)?.commands).toEqual([])

        // the second compaction keeps turns from before the first summary, so the model is sent both summaries;
        // only the newest one carries a list (the old one would show the stopped command as still running)
        const after = JSON.stringify(yield* MessageV2.toModelMessagesEffect(MessageV2.filterCompacted(msgs), createModel({ context: 100_000, output: 32_000 })))
        expect(after).toContain("first summary")
        expect(after).toContain("second summary")
        expect(after.split("<subagents>").length - 1).toBe(1)
        expect(after).not.toContain(`pid ${own.pid}`)

        // a fork does not own the original's subagents: its copies of the summaries carry no list
        const forked = yield* ssn.fork({ sessionID: session.id })
        const forkedMsgs = yield* ssn.messages({ sessionID: forked.id })
        const forkedSummaries = forkedMsgs.filter((msg) => msg.info.role === "assistant" && msg.info.summary)
        expect(forkedSummaries).toHaveLength(2)
        for (const msg of forkedSummaries)
          for (const part of msg.parts) if (part.type === "text") expect(CheckpointLists.read(part.metadata)).toBeUndefined()
      }).pipe(Effect.ensuring(cleanup), withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )
})

describe("session.compaction.microcompact", () => {
  it.live(
    "clears old tool outputs and stale reasoning in a single-turn session while protecting recent context and skill outputs",
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const ssn = yield* SessionNs.Service
        const info = yield* ssn.create({})
        const user = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: info.id,
          agent: "build",
          model: ref,
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: user.id,
          sessionID: info.id,
          type: "text",
          text: "Solve the exact multi-step task with /app/output.json",
        })

        // Older assistant step 1: large stale reasoning + large stale bash output + protected skill output
        const a1: SessionV1.Assistant = {
          id: MessageID.ascending(),
          role: "assistant",
          sessionID: info.id,
          mode: "build",
          agent: "build",
          path: { cwd: dir, root: dir },
          cost: 0,
          tokens: { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: ref.modelID,
          providerID: ref.providerID,
          parentID: user.id,
          time: { created: Date.now() },
          finish: "tool-calls",
        }
        yield* ssn.updateMessage(a1)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: a1.id,
          sessionID: info.id,
          type: "reasoning",
          text: "r".repeat(120_000),
          time: { start: Date.now(), end: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: a1.id,
          sessionID: info.id,
          type: "tool",
          callID: "call-old-bash",
          tool: "bash",
          state: {
            status: "completed",
            input: { command: "cat big.log" },
            output: "o".repeat(120_000),
            title: "big log",
            metadata: {},
            time: { start: Date.now(), end: Date.now() },
          },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: a1.id,
          sessionID: info.id,
          type: "tool",
          callID: "call-skill",
          tool: "skill",
          state: {
            status: "completed",
            input: { name: "domain" },
            output: "s".repeat(100_000),
            title: "skill",
            metadata: {},
            time: { start: Date.now(), end: Date.now() },
          },
        })

        // Newer assistant step 2 (the newest assistant message): always protected verbatim
        const a2: SessionV1.Assistant = {
          ...a1,
          id: MessageID.ascending(),
          time: { created: Date.now() + 1 },
        }
        yield* ssn.updateMessage(a2)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: a2.id,
          sessionID: info.id,
          type: "reasoning",
          text: "recent-thought-" + "t".repeat(100_000),
          time: { start: Date.now(), end: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: a2.id,
          sessionID: info.id,
          type: "tool",
          callID: "call-recent-bash",
          tool: "bash",
          state: {
            status: "completed",
            input: { command: "pytest" },
            output: "recent-output-" + "p".repeat(100_000),
            title: "pytest",
            metadata: {},
            time: { start: Date.now(), end: Date.now() },
          },
        })

        const model = createModel({ context: 262_144, output: 32_000 })
        const msgs = yield* ssn.messages({ sessionID: info.id })
        const res = yield* compact.microcompact({ sessionID: info.id, messages: msgs, model })
        expect(res.compacted).toBe(true)
        expect(res.toolCount).toBe(1)
        expect(res.reasoningCount).toBe(1)
        expect(res.freed).toBeGreaterThanOrEqual(50_000)

        const after = yield* ssn.messages({ sessionID: info.id })
        const afterA1 = after.find((m) => m.info.id === a1.id)!
        const afterA2 = after.find((m) => m.info.id === a2.id)!

        // Raw data stays in SQLite while compacted markers are set on stale parts only
        const oldReason = afterA1.parts.find((p): p is SessionV1.ReasoningPart => p.type === "reasoning")!
        expect(oldReason.metadata?.compacted).toBe(true)
        expect(oldReason.text.length).toBe(120_000)

        const oldBash = afterA1.parts.find((p): p is SessionV1.ToolPart => p.type === "tool" && p.callID === "call-old-bash")!
        expect(oldBash.state.status === "completed" && typeof oldBash.state.time.compacted === "number").toBe(true)

        const skillPart = afterA1.parts.find((p): p is SessionV1.ToolPart => p.type === "tool" && p.callID === "call-skill")!
        expect(skillPart.state.status === "completed" && skillPart.state.time.compacted).toBeUndefined()

        const newReason = afterA2.parts.find((p): p is SessionV1.ReasoningPart => p.type === "reasoning")!
        expect(newReason.metadata?.compacted).toBeUndefined()
        const newBash = afterA2.parts.find((p): p is SessionV1.ToolPart => p.type === "tool" && p.callID === "call-recent-bash")!
        expect(newBash.state.status === "completed" && newBash.state.time.compacted).toBeUndefined()

        // Model messages drop stale reasoning text and replace stale tool output, while keeping recent & original prompt
        const rendered = JSON.stringify(yield* MessageV2.toModelMessagesEffect(after, model))
        expect(rendered).toContain("Solve the exact multi-step task with /app/output.json")
        expect(rendered).toContain("[Old tool result content cleared]")
        expect(rendered).not.toContain("r".repeat(200))
        expect(rendered).not.toContain("o".repeat(200))
        expect(rendered).toContain("recent-thought-")
        expect(rendered).toContain("recent-output-")

        // Second microcompact pass has nothing left to prune
        const res2 = yield* compact.microcompact({ sessionID: info.id, messages: after, model })
        expect(res2.compacted).toBe(false)
      }),
    ),
  )

  it.live(
    "respects explicit compaction.prune = false opt-out",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const ssn = yield* SessionNs.Service
          const info = yield* ssn.create({})
          const user = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          const a1: SessionV1.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: info.id,
            mode: "build",
            agent: "build",
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: ref.modelID,
            providerID: ref.providerID,
            parentID: user.id,
            time: { created: Date.now() },
            finish: "tool-calls",
          }
          yield* ssn.updateMessage(a1)
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: a1.id,
            sessionID: info.id,
            type: "reasoning",
            text: "r".repeat(200_000),
            time: { start: Date.now(), end: Date.now() },
          })
          const a2: SessionV1.Assistant = { ...a1, id: MessageID.ascending(), time: { created: Date.now() + 1 } }
          yield* ssn.updateMessage(a2)
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: a2.id,
            sessionID: info.id,
            type: "reasoning",
            text: "n".repeat(200_000),
            time: { start: Date.now(), end: Date.now() },
          })
          const msgs = yield* ssn.messages({ sessionID: info.id })
          const res = yield* compact.microcompact({
            sessionID: info.id,
            messages: msgs,
            model: createModel({ context: 262_144, output: 32_000 }),
          })
          expect(res.compacted).toBe(false)
        }),
      { config: { compaction: { prune: false } } },
    ),
  )

  itCompaction.instance(
    "pins <original-task> verbatim in headless top-level compaction when initial prompt was dropped (including on compaction #2)",
    Effect.gen(function* () {
      const prev = process.env.PRAEX_HEADLESS
      process.env.PRAEX_HEADLESS = "1"
      try {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        const spec = "Write /app/result.json with exact schema {score: float >= 0.92} and verify with pytest."
        const u1 = yield* createUserMessage(session.id, spec)
        yield* createAssistantMessage(session.id, u1.id, "worked on step 1 " + "x".repeat(4_000))
        const u2 = yield* createUserMessage(session.id, "follow up " + "y".repeat(4_000))
        yield* createAssistantMessage(session.id, u2.id, "worked on step 2 " + "z".repeat(4_000))
        yield* createSummaryCompaction(session.id)

        const msgs1 = yield* ssn.messages({ sessionID: session.id })
        const compUser1 = msgs1.at(-1)!
        yield* SessionCompaction.use.process({
          parentID: compUser1.info.id,
          messages: msgs1,
          sessionID: session.id,
          auto: true,
        })

        const after1 = yield* ssn.messages({ sessionID: session.id })
        const cont1 = after1.at(-1)!
        expect(cont1.info.role).toBe("user")
        expect(cont1.parts[0]?.type === "text" && cont1.parts[0].text).toBe(
          SessionCompaction.COMPACTION_CONTINUE_HEADLESS,
        )
        const pinned1 = cont1.parts.find(
          (p): p is SessionV1.TextPart => p.type === "text" && p.metadata?.compaction_original_task === true,
        )
        expect(pinned1?.text).toContain("<original-task>")
        expect(pinned1?.text).toContain(spec)

        // Second compaction still retrieves and re-pins the original verbatim task from SQLite
        yield* createAssistantMessage(session.id, cont1.info.id, "worked on step 3 " + "w".repeat(4_000))
        yield* createSummaryCompaction(session.id)
        const msgs2 = MessageV2.filterCompacted([...(yield* ssn.messages({ sessionID: session.id }))].reverse())
        const compUser2 = msgs2.at(-1)!
        yield* SessionCompaction.use.process({
          parentID: compUser2.info.id,
          messages: msgs2,
          sessionID: session.id,
          auto: true,
        })
        const after2 = yield* ssn.messages({ sessionID: session.id })
        const cont2 = after2.at(-1)!
        const pinned2 = cont2.parts.find(
          (p): p is SessionV1.TextPart => p.type === "text" && p.metadata?.compaction_original_task === true,
        )
        expect(pinned2?.text).toContain(spec)
      } finally {
        if (prev === undefined) delete process.env.PRAEX_HEADLESS
        else process.env.PRAEX_HEADLESS = prev
      }
    }).pipe(withCompaction({ config: cfg({ tail_turns: 1, preserve_recent_tokens: 100 }) })),
  )
})
