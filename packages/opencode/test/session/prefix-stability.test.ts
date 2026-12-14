import { afterEach, describe, expect, test } from "bun:test"
import { asSchema, jsonSchema, tool as aiTool, type ModelMessage, type Tool } from "ai"
import { Effect, Layer } from "effect"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { LLMRequestPrep } from "@/session/llm/request"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { SystemPrompt } from "@/session/system"
import { ToolJsonSchema } from "@/tool/json-schema"
import { ToolRegistry } from "@/tool/registry"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await disposeAllInstances()
})

const it = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    Config.defaultLayer,
    Plugin.defaultLayer,
    RuntimeFlags.defaultLayer,
    SystemPrompt.defaultLayer,
    ToolRegistry.defaultLayer,
  ).pipe(Layer.provide(Ripgrep.defaultLayer)),
)

const PRAEX_MODELS = [
  { id: "velox-ii-baked", name: "Velox IV" },
  { id: "faber-ii", name: "Faber III" },
] as const

function makePraexModel(id: "velox-ii-baked" | "faber-ii", name: string): Provider.Model {
  return {
    id,
    providerID: ProviderV2.ID.make("praex-cloud"),
    name,
    api: {
      id,
      url: "https://api.praex.ai/v1",
      npm: "@ai-sdk/openai-compatible",
    },
    status: "active",
    headers: {},
    options: {},
    cost: {
      input: 0,
      output: 0,
      cache: { read: 0, write: 0 },
    },
    limit: {
      context: 131_072,
      output: 16_384,
    },
    capabilities: {
      temperature: true,
      reasoning: id === "faber-ii",
      attachment: id === "velox-ii-baked",
      toolcall: true,
      input: {
        text: true,
        audio: false,
        image: id === "velox-ii-baked",
        video: false,
        pdf: false,
      },
      output: {
        text: true,
        audio: false,
        image: false,
        video: false,
        pdf: false,
      },
      interleaved: false,
    },
  } as Provider.Model
}

function serializeTools(tools: Record<string, Tool>) {
  return JSON.stringify(
    Object.entries(tools).map(([name, t]) => ({
      name,
      description: t.description ?? "",
      inputSchema: asSchema(t.inputSchema).jsonSchema,
    })),
  )
}

function buildConversationTurns(sessionID: SessionID, model: Provider.Model): SessionV1.WithParts[][] {
  const user1Id = MessageID.make("msg_01turn1_user")
  const asst1Id = MessageID.make("msg_02turn1_asst")
  const user2Id = MessageID.make("msg_03turn2_user")
  const asst2Id = MessageID.make("msg_04turn2_asst")
  const user3Id = MessageID.make("msg_05turn3_user")

  const makeUser = (id: MessageID, text: string, created: number): SessionV1.WithParts => ({
    info: {
      id,
      sessionID,
      role: "user",
      time: { created },
      agent: "build",
      model: { providerID: model.providerID, modelID: ModelV2.ID.make(model.id) },
    },
    parts: [
      {
        id: PartID.make(`prt_${id}_text`),
        sessionID,
        messageID: id,
        type: "text",
        text,
      },
    ],
  })

  const makeAssistantWithTool = (
    id: MessageID,
    parentID: MessageID,
    callID: string,
    toolName: string,
    input: Record<string, unknown>,
    output: string,
    replyText: string,
    created: number,
  ): SessionV1.WithParts => ({
    info: {
      id,
      sessionID,
      parentID,
      role: "assistant",
      mode: "build",
      agent: "build",
      path: { cwd: "/tmp/project", root: "/tmp/project" },
      cost: 0,
      tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ModelV2.ID.make(model.id),
      providerID: model.providerID,
      time: { created, completed: created + 10 },
      finish: "stop",
    },
    parts: [
      {
        id: PartID.make(`prt_${id}_tool`),
        sessionID,
        messageID: id,
        type: "tool",
        callID,
        tool: toolName,
        state: {
          status: "completed",
          input,
          output,
          title: toolName,
          metadata: {},
          time: { start: created + 1, end: created + 5 },
        },
      },
      {
        id: PartID.make(`prt_${id}_text`),
        sessionID,
        messageID: id,
        type: "text",
        text: replyText,
      },
    ],
  })

  const u1 = makeUser(user1Id, "Inspect src/index.ts", 1_700_000_000_000)
  const a1 = makeAssistantWithTool(
    asst1Id,
    user1Id,
    "call_turn1_read",
    "read",
    { filePath: "/tmp/project/src/index.ts" },
    "export const ok = true\n",
    "I read src/index.ts and it exports ok = true.",
    1_700_000_001_000,
  )
  const u2 = makeUser(user2Id, "Search for ok across the codebase", 1_700_000_002_000)
  const a2 = makeAssistantWithTool(
    asst2Id,
    user2Id,
    "call_turn2_grep",
    "grep",
    { pattern: "ok" },
    "src/index.ts:1:export const ok = true",
    "Found one occurrence in src/index.ts:1.",
    1_700_000_003_000,
  )
  const u3 = makeUser(user3Id, "Summarize what you found", 1_700_000_004_000)

  // 3 consecutive turns: user -> (assistant+tool) -> user -> (assistant+tool) -> user
  return [
    [u1],
    [u1, a1, u2],
    [u1, a1, u2, a2, u3],
  ]
}

function assertValidMessageOrdering(messages: ModelMessage[]) {
  expect(messages.length).toBeGreaterThan(0)
  let seenNonSystem = false
  let pendingToolCalls = new Set<string>()
  let prevRole: ModelMessage["role"] | undefined

  for (const msg of messages) {
    if (msg.role === "system") {
      expect(seenNonSystem).toBe(false)
      expect(typeof msg.content === "string" && msg.content.trim().length > 0).toBe(true)
    } else {
      seenNonSystem = true
    }

    if (msg.role === "user") {
      expect(pendingToolCalls.size).toBe(0)
      expect(prevRole).not.toBe("user")
    }

    if (msg.role === "assistant") {
      pendingToolCalls = new Set<string>()
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part.type === "tool-call") pendingToolCalls.add(part.toolCallId)
        }
      }
    }

    if (msg.role === "tool") {
      expect(prevRole).toBe("assistant")
      expect(Array.isArray(msg.content)).toBe(true)
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part.type === "tool-result") {
            expect(pendingToolCalls.has(part.toolCallId)).toBe(true)
            pendingToolCalls.delete(part.toolCallId)
          }
        }
      }
    }

    prevRole = msg.role
  }

  expect(pendingToolCalls.size).toBe(0)
  expect(messages.at(-1)?.role).toBe("user")
}

describe("session.prefix-stability", () => {
  for (const spec of PRAEX_MODELS) {
    it.instance(`3-turn request prefix (system + tools + history prefix) is byte-identical for ${spec.id}`, () =>
      Effect.gen(function* () {
        const sys = yield* SystemPrompt.Service
        const registry = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const build = yield* agents.get("build")
        const model = makePraexModel(spec.id, spec.name)
        const sessionID = SessionID.make(`ses_prefix_${spec.id}`)
        const turns = buildConversationTurns(sessionID, model)

        const noopPlugin = {
          trigger: (_name: string, _input: unknown, output: unknown) => Effect.succeed(output),
          list: () => Effect.succeed([]),
          init: () => Effect.void,
        } as any
        const provider = { id: "praex-cloud", options: {} } as any
        const flags = { outputTokenMax: 16_384, client: "cli" } as any

        const preparedTurns: Array<{
          system: string[]
          toolsJson: string
          messages: ModelMessage[]
          transformed: ModelMessage[]
        }> = []

        for (const history of turns) {
          const [skills, env, registryTools, modelMsgs] = yield* Effect.all([
            sys.skills(build),
            sys.environment(model),
            registry.tools({
              modelID: ModelV2.ID.make(model.api.id),
              providerID: model.providerID,
              agent: build,
            }),
            MessageV2.toModelMessagesEffect(history, model),
          ])

          const tools: Record<string, Tool> = {}
          for (const item of registryTools) {
            const schema = ProviderTransform.schema(model, ToolJsonSchema.fromTool(item))
            tools[item.id] = aiTool({
              description: item.description,
              inputSchema: jsonSchema(schema),
              execute: async () => ({ output: "", title: "", metadata: {} }),
            })
          }

          const userMsg = history.findLast((m) => m.info.role === "user")!.info as SessionV1.User
          const systemParts = [...(skills ? [skills] : []), ...env]
          const prepared = yield* LLMRequestPrep.prepare({
            user: userMsg,
            sessionID,
            model,
            agent: build,
            permission: Permission.fromConfig({ "*": "allow" }),
            system: systemParts,
            messages: modelMsgs,
            tools,
            provider,
            auth: undefined,
            plugin: noopPlugin,
            flags,
            isWorkflow: false,
          })

          const transformed = ProviderTransform.message(
            structuredClone(prepared.messages),
            model,
            prepared.messageTransformOptions,
          )

          preparedTurns.push({
            system: prepared.system,
            toolsJson: serializeTools(prepared.tools),
            messages: prepared.messages,
            transformed,
          })
        }

        const [turn1, turn2, turn3] = preparedTurns

        // Static base system prompt and full system blocks must be byte-identical across all 3 turns
        expect(turn1.system.length).toBeGreaterThanOrEqual(2)
        expect(turn2.system[0]).toBe(turn1.system[0])
        expect(turn3.system[0]).toBe(turn1.system[0])
        expect(JSON.stringify(turn2.system)).toBe(JSON.stringify(turn1.system))
        expect(JSON.stringify(turn3.system)).toBe(JSON.stringify(turn1.system))

        // Serialized tools array (names, descriptions, schemas) must be byte-identical across all 3 turns
        expect(turn2.toolsJson).toBe(turn1.toolsJson)
        expect(turn3.toolsJson).toBe(turn1.toolsJson)

        // KV-cache prefix monotonicity: earlier turns remain byte-identical prefixes of later turns
        expect(JSON.stringify(turn2.transformed.slice(0, turn1.transformed.length))).toBe(
          JSON.stringify(turn1.transformed),
        )
        expect(JSON.stringify(turn3.transformed.slice(0, turn2.transformed.length))).toBe(
          JSON.stringify(turn2.transformed),
        )

        // Role ordering and alternation parity
        assertValidMessageOrdering(turn1.transformed)
        assertValidMessageOrdering(turn2.transformed)
        assertValidMessageOrdering(turn3.transformed)

        // Zero leaked OpenCode branding in static system prompt, dynamic prompt copy, or tool descriptions
        expect(turn3.system[0]).not.toMatch(/\bopencode\b/i)
        for (const block of turn3.system.slice(1)) {
          expect(block).not.toMatch(/opencode\.ai|you are opencode|opencode cli/i)
        }
        const parsedTools = JSON.parse(turn3.toolsJson) as Array<{ name: string; description: string }>
        for (const t of parsedTools) {
          expect(t.description).not.toMatch(/\bopencode\b/i)
        }
      }),
    )
  }

  test("velox-ii-baked and faber-ii share identical static Praex base prompt template with zero OpenCode leaks", () => {
    const velox = makePraexModel("velox-ii-baked", "Velox IV")
    const faber = makePraexModel("faber-ii", "Faber III")

    expect(SystemPrompt.isPraexModel(velox.api.id)).toBe(true)
    expect(SystemPrompt.isPraexModel(faber.api.id)).toBe(true)

    const veloxPrompt = SystemPrompt.provider(velox)
    const faberPrompt = SystemPrompt.provider(faber)

    expect(veloxPrompt).toEqual(faberPrompt)
    expect(veloxPrompt.length).toBe(1)
    expect(veloxPrompt[0]).toContain("praex")
    expect(veloxPrompt[0]).not.toMatch(/\bopencode\b/i)
    expect(veloxPrompt[0]).not.toContain("—")
    expect(veloxPrompt[0]).not.toContain("–")
  })
})
