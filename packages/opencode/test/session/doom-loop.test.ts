import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { EventV2Bridge } from "@/event-v2-bridge"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Permission } from "@/permission"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { LLMEvent } from "@opencode-ai/llm"
import { describe, expect, test } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import type { Agent } from "../../src/agent/agent"
import { detectDoomLoop, toolCallSignature, type DoomLoopEntry } from "../../src/session/doom-loop"
import { LLM } from "../../src/session/llm"
import { SessionProcessor } from "../../src/session/processor"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const entry = (tool: string, input: unknown): DoomLoopEntry => ({
  tool,
  signature: toolCallSignature(tool, input),
})

describe("session.doom-loop detector", () => {
  test("detects period-1 single-call repeats at threshold 3", () => {
    const a = entry("bash", { command: "python3 -m unittest" })
    expect(detectDoomLoop([a, a])).toBeUndefined()
    expect(detectDoomLoop([a, a, a])).toEqual({ kind: "cycle", period: 1, repeats: 3, window: 3 })
  })

  test("ignores bash description rephrasing on identical commands", () => {
    const a1 = entry("bash", { command: "python3 -m unittest", description: "Run tests first" })
    const a2 = entry("bash", { command: "python3 -m unittest", description: "Re-run unit tests" })
    const a3 = entry("bash", { command: "python3 -m unittest", description: "Check tests again" })
    expect(detectDoomLoop([a1, a2, a3])).toEqual({ kind: "cycle", period: 1, repeats: 3, window: 3 })
  })

  test("ignores a single period-2 re-check and catches 3 consecutive pairs", () => {
    const a = entry("read", { filePath: "a.py" })
    const b = entry("bash", { command: "pytest" })
    expect(detectDoomLoop([a, b, a, b])).toBeUndefined()
    expect(detectDoomLoop([a, b, a, b, a, b])).toEqual({ kind: "cycle", period: 2, repeats: 3, window: 6 })
  })

  test("catches period-3 through period-10 cycles on second full pass", () => {
    const cycle8 = Array.from({ length: 8 }, (_, i) => entry("bash", { command: `probe-${i}` }))
    const prefix = [entry("read", { filePath: "engine.py" })]
    expect(detectDoomLoop([...prefix, ...cycle8, ...cycle8.slice(0, 7)])).toBeUndefined()
    expect(detectDoomLoop([...prefix, ...cycle8, ...cycle8])).toEqual({
      kind: "cycle",
      period: 8,
      repeats: 2,
      window: 16,
    })
  })

  test("catches no-progress probe churn without false-triggering when files are edited or a new command runs", () => {
    const repeat = entry("bash", { command: "python3 -c 'print(1)'" })
    const probes = Array.from({ length: 12 }, (_, i) => entry("bash", { command: `check-${i}` }))
    // 16 non-mutating calls with `repeat` appearing 4 times, ending on `repeat`
    const churn = [repeat, ...probes.slice(0, 4), repeat, ...probes.slice(4, 8), repeat, ...probes.slice(8, 12), repeat]
    expect(churn).toHaveLength(16)
    expect(detectDoomLoop(churn)).toEqual({ kind: "churn", period: 0, repeats: 4, window: 16 })

    // Ending on a brand-new probe does not fire churn on that fresh command
    expect(detectDoomLoop([...churn.slice(1), entry("bash", { command: "fresh-cmd" })])).toBeUndefined()

    // An edit inside the 16-call window means progress is being attempted, so churn does not fire
    const withEdit = [...churn]
    withEdit[5] = entry("edit", { filePath: "engine.py", oldString: "a", newString: "b" })
    expect(detectDoomLoop(withEdit)).toBeUndefined()
  })

  test("canonicalizes object key order in tool inputs", () => {
    const s1 = entry("edit", { filePath: "x.py", oldString: "a", newString: "b" })
    const s2 = entry("edit", { newString: "b", filePath: "x.py", oldString: "a" })
    expect(s1.signature).toBe(s2.signature)
    expect(detectDoomLoop([s1, s2, s1])).toEqual({ kind: "cycle", period: 1, repeats: 3, window: 3 })
  })

  test("does not false-positive when inputs change between turns", () => {
    const calls = [
      entry("read", { filePath: "a.py" }),
      entry("edit", { filePath: "a.py", oldString: "v1", newString: "v2" }),
      entry("bash", { command: "pytest" }),
      entry("read", { filePath: "a.py" }),
      entry("edit", { filePath: "a.py", oldString: "v2", newString: "v3" }),
      entry("bash", { command: "pytest" }),
    ]
    expect(detectDoomLoop(calls)).toBeUndefined()
  })

  test("catches todowrite bookkeeping churn even when wording changes on every call", () => {
    const consecutive = [
      entry("todowrite", { todos: [{ id: "1", content: "Attempt 1", status: "in_progress" }] }),
      entry("todowrite", { todos: [{ id: "1", content: "Attempt 2", status: "in_progress" }] }),
      entry("todowrite", { todos: [{ id: "1", content: "Attempt 3", status: "in_progress" }] }),
      entry("todowrite", { todos: [{ id: "1", content: "Attempt 4", status: "in_progress" }] }),
    ]
    expect(detectDoomLoop(consecutive.slice(0, 3))).toBeUndefined()
    expect(detectDoomLoop(consecutive)).toEqual({ kind: "churn", period: 0, repeats: 4, window: 4 })

    // Interleaved todowrite + read-only probes with zero edits across 16 calls triggers churn at 6 todowrites
    const interleaved: DoomLoopEntry[] = []
    for (let i = 0; i < 15; i++) {
      if (i % 3 === 0) {
        interleaved.push(entry("todowrite", { todos: [{ id: "1", content: `Step ${i}`, status: "in_progress" }] }))
      } else {
        interleaved.push(entry("read", { filePath: `file_${i}.py` }))
      }
    }
    interleaved.push(entry("todowrite", { todos: [{ id: "1", content: "Step 15", status: "in_progress" }] }))
    expect(interleaved).toHaveLength(16)
    expect(detectDoomLoop(interleaved)).toEqual({ kind: "churn", period: 0, repeats: 6, window: 16 })

    // Making an actual file edit in the window clears bookkeeping churn
    const withEdit = [...interleaved]
    withEdit[4] = entry("edit", { filePath: "proof.lean", oldString: "sorry", newString: "rfl" })
    expect(detectDoomLoop(withEdit)).toBeUndefined()
  })
})

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

const dummyModel: Provider.Model = {
  id: ref.modelID,
  providerID: ref.providerID,
  api: { id: "test-model", url: "http://localhost:1/v1", npm: "@ai-sdk/openai-compatible" },
  name: "Test Model",
  capabilities: {
    temperature: false,
    reasoning: false,
    attachment: false,
    toolcall: true,
    input: { text: true, audio: false, image: false, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 100000, output: 10000 },
  status: "active",
  options: {},
  headers: {},
  release_date: "2025-01-01",
}

const buildAgent: Agent.Info = {
  name: "build",
  mode: "primary",
  options: {},
  permission: [
    { permission: "*", pattern: "*", action: "allow" },
    { permission: "doom_loop", pattern: "*", action: "ask" },
  ],
}

type QueuedCall = { tool: string; input: Record<string, unknown> }
let queuedCalls: QueuedCall[] = []
let askedDoomLoops: Array<{ permission: string; patterns: string[]; metadata: Record<string, unknown> }> = []

const scriptedLLM = Layer.succeed(
  LLM.Service,
  LLM.Service.of({
    stream: () => {
      const next = queuedCalls.shift()
      if (!next) {
        return Stream.make(LLMEvent.stepStart({ index: 0 }), LLMEvent.finish({ reason: "stop" }))
      }
      const id = `call-${Math.random().toString(36).slice(2, 10)}`
      return Stream.make(
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolInputStart({ id, name: next.tool }),
        LLMEvent.toolInputEnd({ id, name: next.tool }),
        LLMEvent.toolCall({ id, name: next.tool, input: next.input }),
        LLMEvent.toolResult({
          id,
          name: next.tool,
          result: { type: "text", value: "ok" },
        }),
        LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
        LLMEvent.finish({ reason: "tool-calls" }),
      )
    },
  }),
)

const spyPermission = Layer.succeed(
  Permission.Service,
  Permission.Service.of({
    ask: (req) =>
      Effect.sync(() => {
        if (req.permission === "doom_loop") {
          askedDoomLoops.push({
            permission: req.permission,
            patterns: [...req.patterns],
            metadata: { ...(req.metadata ?? {}) },
          })
        }
      }),
    reply: () => Effect.void,
    list: () => Effect.succeed([]),
    saved: () => Effect.succeed([]),
    forget: () => Effect.void,
  }),
)

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const root = LayerNode.group([
  SessionProcessor.node,
  Session.node,
  SessionProjector.node,
  Provider.node,
  Database.node,
  EventV2Bridge.node,
  SessionStatus.node,
  CrossSpawnSpawner.node,
])

const env = LayerNode.buildLayer(root, {
  replacements: [
    LayerNode.replace(SessionSummary.node, summary),
    LayerNode.replace(LLM.node, scriptedLLM),
    LayerNode.replace(Permission.node, spyPermission),
    LayerNode.replace(RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: false })),
  ],
})

const it = testEffect(env)

const addUser = Effect.fn("doomLoopTest.user")(function* (sessionID: SessionID, text: string) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
  })
  return msg
})

const runStep = Effect.fn("doomLoopTest.step")(function* (
  sessionID: SessionID,
  parentID: MessageID,
  dir: string,
  userMsg: SessionV1.User,
) {
  const session = yield* Session.Service
  const processors = yield* SessionProcessor.Service
  const msg: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    sessionID,
    mode: "build",
    agent: "build",
    path: { cwd: dir, root: dir },
    cost: 0,
    tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    parentID,
    time: { created: Date.now() },
  }
  yield* session.updateMessage(msg)
  const handle = yield* processors.create({
    assistantMessage: msg,
    sessionID,
    model: dummyModel,
  })
  yield* handle.process({
    user: userMsg,
    sessionID,
    model: dummyModel,
    agent: buildAgent,
    system: [],
    messages: [],
    tools: {},
  })
})

it.live("SessionProcessor catches cross-turn period-1 and period-3 doom loops and resets on new user turn", () =>
  provideTmpdirInstance((dir) =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const created = yield* session.create({})

      // 1. Cross-turn period-1 loop across 3 distinct assistant messageIDs
      askedDoomLoops = []
      queuedCalls = [
        { tool: "bash", input: { command: "python3 -m unittest" } },
        { tool: "bash", input: { command: "python3 -m unittest" } },
        { tool: "bash", input: { command: "python3 -m unittest" } },
      ]
      const u1 = yield* addUser(created.id, "fix bug")
      yield* runStep(created.id, u1.id, dir, u1)
      yield* runStep(created.id, u1.id, dir, u1)
      expect(askedDoomLoops).toHaveLength(0)
      yield* runStep(created.id, u1.id, dir, u1)
      expect(askedDoomLoops).toHaveLength(1)
      expect(askedDoomLoops[0]?.metadata).toMatchObject({ tool: "bash", period: 1, repeats: 3 })

      // 2. New user turn resets history window (same call twice does not re-trigger)
      askedDoomLoops = []
      queuedCalls = [
        { tool: "bash", input: { command: "python3 -m unittest" } },
        { tool: "bash", input: { command: "python3 -m unittest" } },
      ]
      const u2 = yield* addUser(created.id, "try again")
      yield* runStep(created.id, u2.id, dir, u2)
      yield* runStep(created.id, u2.id, dir, u2)
      expect(askedDoomLoops).toHaveLength(0)

      // 3. Cross-turn period-3 cycle across 6 distinct assistant messageIDs (A, B, C, A, B, C)
      askedDoomLoops = []
      const cycle: QueuedCall[] = [
        { tool: "bash", input: { command: "python3 -c 'print(1)'" } },
        { tool: "read", input: { filePath: "engine.py" } },
        { tool: "bash", input: { command: "python3 -c 'print(2)'" } },
      ]
      queuedCalls = [...cycle, ...cycle]
      const u3 = yield* addUser(created.id, "debug cycle")
      for (let i = 0; i < 5; i++) {
        yield* runStep(created.id, u3.id, dir, u3)
      }
      expect(askedDoomLoops).toHaveLength(0)
      yield* runStep(created.id, u3.id, dir, u3)
      expect(askedDoomLoops).toHaveLength(1)
      expect(askedDoomLoops[0]?.metadata).toMatchObject({ tool: "bash", period: 3, repeats: 2 })
    }),
  ),
)
