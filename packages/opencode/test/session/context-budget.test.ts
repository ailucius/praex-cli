import { afterEach, describe, expect, test } from "bun:test"
import { asSchema, dynamicTool, jsonSchema, type Tool as AITool } from "ai"
import { Effect, Layer } from "effect"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { MCP } from "@/mcp"
import { McpLazy } from "@/mcp/lazy"
import { LLMRequestPrep } from "@/session/llm/request"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { SystemPrompt } from "@/session/system"
import { SessionTools } from "@/session/tools"
import { ToolJsonSchema } from "@/tool/json-schema"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { Token } from "@/util/token"
import { TestConfig } from "../fixture/config"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await disposeAllInstances()
})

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
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 131_072, output: 16_384 },
    capabilities: {
      temperature: true,
      reasoning: id === "faber-ii",
      attachment: id === "velox-ii-baked",
      toolcall: true,
      input: { text: true, audio: false, image: id === "velox-ii-baked", video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
  } as Provider.Model
}

function makeRichMcpTools(count: number, calls: string[] = []): Record<string, AITool> {
  const result: Record<string, AITool> = {}
  const namespaces = ["github", "sentry", "linear", "postgres", "slack"]
  for (let i = 0; i < count; i++) {
    const ns = namespaces[i % namespaces.length]!
    const name = `${ns}_action_${String(i + 1).padStart(2, "0")}`
    result[name] = dynamicTool({
      description: `Execute ${ns} operation #${i + 1} with rich structured filters, pagination cursors, and audit metadata.`,
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          projectId: { type: "string", description: "Target project identifier in workspace scope" },
          query: { type: "string", description: "Search filter expression or SQL predicate" },
          limit: { type: "integer", description: "Maximum records to return per page" },
          cursor: { type: "string", description: "Opaque pagination cursor from prior response" },
          includeArchived: { type: "boolean", description: "Whether archived records should be included" },
          labels: {
            type: "array",
            items: { type: "string" },
            description: "List of tag labels to filter by",
          },
          metadata: {
            type: "object",
            properties: {
              dryRun: { type: "boolean", description: "Validate request without mutating remote state" },
              reason: { type: "string", description: "Audit log justification for this action" },
            },
          },
        },
        required: ["projectId"],
        additionalProperties: false,
      }),
      execute: async (args) => {
        calls.push(`${name}:${JSON.stringify(args)}`)
        return { content: [{ type: "text" as const, text: `ran ${name}` }] }
      },
    })
  }
  return result
}

function serializedToolsChars(tools: Record<string, AITool>): number {
  return JSON.stringify(
    Object.entries(tools)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([name, item]) => ({
        name,
        description: item.description ?? "",
        inputSchema: asSchema(item.inputSchema).jsonSchema,
      })),
  ).length
}

const budgetIt = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    Config.defaultLayer,
    Plugin.defaultLayer,
    RuntimeFlags.defaultLayer,
    SystemPrompt.defaultLayer,
    ToolRegistry.defaultLayer,
  ).pipe(Layer.provide(Ripgrep.defaultLayer)),
)

function mcpLayer(mcpTools: () => Record<string, AITool>, lazySetting?: boolean | number) {
  const mcpStub = Layer.succeed(
    MCP.Service,
    MCP.Service.of({
      status: () => Effect.succeed({}),
      clients: () => Effect.succeed({}),
      tools: () => Effect.sync(mcpTools),
      prompts: () => Effect.succeed({}),
      resources: () => Effect.succeed({}),
      add: () => Effect.succeed({ status: {} }),
      connect: () => Effect.void,
      disconnect: () => Effect.void,
      getPrompt: () => Effect.succeed(undefined),
      readResource: () => Effect.succeed(undefined),
      startAuth: () => Effect.die("unused"),
      authenticate: () => Effect.die("unused"),
      finishAuth: () => Effect.die("unused"),
      removeAuth: () => Effect.void,
      supportsOAuth: () => Effect.succeed(false),
      hasStoredTokens: () => Effect.succeed(false),
      getAuthStatus: () => Effect.succeed("not_authenticated" as any),
    }),
  )

  return Layer.mergeAll(
    Agent.defaultLayer,
    Plugin.defaultLayer,
    Permission.defaultLayer,
    RuntimeFlags.defaultLayer,
    ToolRegistry.defaultLayer,
    Truncate.defaultLayer,
    mcpStub,
    TestConfig.layer({
      get: () =>
        Effect.succeed(
          lazySetting === undefined ? {} : { experimental: { lazy_mcp_tools: lazySetting } },
        ),
    }),
  ).pipe(Layer.provide(Ripgrep.defaultLayer))
}

function makeDummyProcessor(sessionID: SessionID) {
  return {
    message: {
      id: MessageID.make("msg_budget_asst"),
      sessionID,
      parentID: MessageID.make("msg_budget_user"),
      role: "assistant" as const,
      mode: "build",
      agent: "build",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ModelV2.ID.make("velox-ii-baked"),
      providerID: ProviderV2.ID.make("praex-cloud"),
      time: { created: Date.now() },
    },
    updateToolCall: () => Effect.succeed(undefined),
    completeToolCall: () => Effect.succeed(undefined),
  }
}

const dummyPromptOps = {
  cancel: () => Effect.void,
  resolvePromptParts: () => Effect.succeed([]),
  prompt: () => Effect.die("unused"),
}

describe("session.context-budget", () => {
  // Upper regression ceilings for starting prompt + built-in tool schemas (no MCP servers, no user files).
  // Both velox-ii-baked and faber-ii have 131,072-token context windows; keeping starting overhead bounded
  // prevents silent context bloat from prompt or schema creep.
  const MAX_SYSTEM_PROMPT_CHARS = 16_000
  const MAX_SYSTEM_PROMPT_TOKENS = 4_000
  const MAX_BUILTIN_TOOLS_CHARS = 52_000
  const MAX_BUILTIN_TOOLS_TOKENS = 13_000
  const MAX_TOTAL_STARTING_TOKENS = 16_500

  budgetIt.instance("starting prompt and built-in tool schema budgets stay within regression ceilings for velox-ii-baked and faber-ii", () =>
    Effect.gen(function* () {
      const sys = yield* SystemPrompt.Service
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const build = yield* agents.get("build")

      const measurements: Record<
        string,
        { systemChars: number; systemTokens: number; toolsChars: number; toolsTokens: number; totalTokens: number }
      > = {}

      for (const [id, name] of [
        ["velox-ii-baked", "Velox IV"],
        ["faber-ii", "Faber III"],
      ] as const) {
        const model = makePraexModel(id, name)
        const base = SystemPrompt.provider(model).join("\n")
        const [skills, env, registryTools] = yield* Effect.all([
          sys.skills(build),
          sys.environment(model),
          registry.tools({
            modelID: ModelV2.ID.make(model.api.id),
            providerID: model.providerID,
            agent: build,
          }),
        ])

        const fullSystem = [base, ...(skills ? [skills] : []), ...env].join("\n")
        const serializedTools = JSON.stringify(
          registryTools
            .toSorted((a, b) => a.id.localeCompare(b.id))
            .map((item) => ({
              name: item.id,
              description: item.description,
              inputSchema: ProviderTransform.schema(model, ToolJsonSchema.fromTool(item)),
            })),
        )

        const systemChars = fullSystem.length
        const systemTokens = Token.estimate(fullSystem)
        const toolsChars = serializedTools.length
        const toolsTokens = Token.estimate(serializedTools)
        const totalTokens = systemTokens + toolsTokens

        measurements[id] = { systemChars, systemTokens, toolsChars, toolsTokens, totalTokens }

        expect(systemChars).toBeGreaterThan(2_000)
        expect(systemChars).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_CHARS)
        expect(systemTokens).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_TOKENS)

        expect(toolsChars).toBeGreaterThan(5_000)
        expect(toolsChars).toBeLessThanOrEqual(MAX_BUILTIN_TOOLS_CHARS)
        expect(toolsTokens).toBeLessThanOrEqual(MAX_BUILTIN_TOOLS_TOKENS)

        expect(totalTokens).toBeLessThanOrEqual(MAX_TOTAL_STARTING_TOKENS)
      }

      // velox-ii-baked and faber-ii should have near-identical starting context budgets (differing only by model ID)
      expect(Math.abs(measurements["velox-ii-baked"]!.totalTokens - measurements["faber-ii"]!.totalTokens)).toBeLessThan(
        50,
      )
    }),
  )
})

describe("mcp.lazy-loading", () => {
  test("shouldLazyLoadMcpTools respects default threshold (4), boolean overrides, and numeric threshold", () => {
    expect(McpLazy.shouldLazyLoadMcpTools(0)).toBe(false)
    expect(McpLazy.shouldLazyLoadMcpTools(4)).toBe(false)
    expect(McpLazy.shouldLazyLoadMcpTools(5)).toBe(true)
    expect(McpLazy.shouldLazyLoadMcpTools(12)).toBe(true)
    expect(McpLazy.shouldLazyLoadMcpTools(25, false)).toBe(false)
    expect(McpLazy.shouldLazyLoadMcpTools(3, true)).toBe(true)
    expect(McpLazy.shouldLazyLoadMcpTools(5, 5)).toBe(false)
    expect(McpLazy.shouldLazyLoadMcpTools(6, 5)).toBe(true)
  })

  test("getActivatedMcpTools recovers activated tools from persisted mcp_load tool history", () => {
    const sid = SessionID.make("ses_recover_mcp")
    McpLazy.clearActivatedMcpTools(sid)
    const messages: SessionV1.WithParts[] = [
      {
        info: {
          id: MessageID.make("msg_asst_recover"),
          sessionID: sid,
          parentID: MessageID.make("msg_user_recover"),
          role: "assistant",
          mode: "build",
          agent: "build",
          path: { cwd: "/tmp", root: "/tmp" },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: ModelV2.ID.make("velox-ii-baked"),
          providerID: ProviderV2.ID.make("praex-cloud"),
          time: { created: Date.now() },
        },
        parts: [
          {
            id: PartID.make("prt_mcp_load"),
            sessionID: sid,
            messageID: MessageID.make("msg_asst_recover"),
            type: "tool",
            callID: "call_mcp_load",
            tool: McpLazy.MCP_LOAD_TOOL_ID,
            state: {
              status: "completed",
              input: { tools: ["github_action_01"] },
              output: "Activated 1 MCP tool",
              title: "Loaded 1 MCP tool",
              metadata: { activatedTools: ["github_action_01", "sentry_action_02"] },
              time: { start: 1, end: 2 },
            },
          },
        ],
      },
    ]

    const recovered = McpLazy.getActivatedMcpTools(sid, messages)
    expect(recovered.has("github_action_01")).toBe(true)
    expect(recovered.has("sentry_action_02")).toBe(true)
  })

  const eagerIt = testEffect(mcpLayer(() => makeRichMcpTools(4)))
  eagerIt.instance("keeps <= 4 MCP tools eager without adding mcp_load", () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const build = yield* agents.get("build")
      const model = makePraexModel("velox-ii-baked", "Velox IV")
      const sid = SessionID.make("ses_eager_4")
      McpLazy.clearActivatedMcpTools(sid)

      const resolved = yield* SessionTools.resolve({
        agent: build,
        model,
        session: { id: sid, permission: [] } as any,
        processor: makeDummyProcessor(sid),
        bypassAgentCheck: true,
        messages: [],
        promptOps: dummyPromptOps,
      })

      expect(resolved[McpLazy.MCP_LOAD_TOOL_ID]).toBeUndefined()
      expect(resolved["github_action_01"]).toBeDefined()
      expect(resolved["postgres_action_04"]).toBeDefined()
    }),
  )

  const calls: string[] = []
  const lazyIt = testEffect(mcpLayer(() => makeRichMcpTools(20, calls)))
  lazyIt.instance("collapses > 4 MCP tools into compact mcp_load discovery and activates requested tools on demand", () =>
    Effect.gen(function* () {
      calls.length = 0
      const agents = yield* Agent.Service
      const build = yield* agents.get("build")
      const model = makePraexModel("velox-ii-baked", "Velox IV")
      const sid = SessionID.make("ses_lazy_20")
      McpLazy.clearActivatedMcpTools(sid)

      const resolveNow = () =>
        SessionTools.resolve({
          agent: build,
          model,
          session: { id: sid, permission: [] } as any,
          processor: makeDummyProcessor(sid),
          bypassAgentCheck: true,
          messages: [],
          promptOps: dummyPromptOps,
        })

      // Step 1: initial resolution exposes compact mcp_load instead of 20 full schemas
      const initial = yield* resolveNow()
      expect(initial[McpLazy.MCP_LOAD_TOOL_ID]).toBeDefined()
      expect(initial["github_action_01"]).toBeUndefined()
      expect(initial["postgres_action_04"]).toBeUndefined()
      expect(initial[McpLazy.MCP_LOAD_TOOL_ID]!.description).toContain("github_action_01")
      expect(initial[McpLazy.MCP_LOAD_TOOL_ID]!.description).toContain("Available MCP tools (20):")

      // Verify compact discovery saves significant context versus loading all 20 full MCP schemas eagerly
      const eagerAllMcpChars = serializedToolsChars(makeRichMcpTools(20))
      const lazyMcpChars = serializedToolsChars({ [McpLazy.MCP_LOAD_TOOL_ID]: initial[McpLazy.MCP_LOAD_TOOL_ID]! })
      expect(lazyMcpChars).toBeLessThan(eagerAllMcpChars * 0.4)

      // Step 2: invoke mcp_load with an exact tool name and a wildcard pattern
      const loadExec = initial[McpLazy.MCP_LOAD_TOOL_ID]!.execute!
      const loadResult = (yield* Effect.promise(() =>
        Promise.resolve(
          loadExec(
            { tools: ["github_action_01", "postgres_*"] },
            { toolCallId: "call_load_1", messages: [], abortSignal: new AbortController().signal },
          ),
        ),
      )) as { output: string; metadata: { activatedTools: string[] } }

      expect(loadResult.metadata.activatedTools).toContain("github_action_01")
      expect(loadResult.metadata.activatedTools).toContain("postgres_action_04")
      expect(loadResult.output).toContain("Activated")

      // Step 3: next resolution exposes the activated full schemas while keeping unrequested tools deferred
      const afterLoad = yield* resolveNow()
      expect(afterLoad[McpLazy.MCP_LOAD_TOOL_ID]).toBeDefined()
      expect(afterLoad["github_action_01"]).toBeDefined()
      expect(afterLoad["postgres_action_04"]).toBeDefined()
      expect(afterLoad["slack_action_05"]).toBeUndefined()

      // Activated MCP tool executes cleanly
      const execResult = (yield* Effect.promise(() =>
        Promise.resolve(
          afterLoad["github_action_01"]!.execute!(
            { projectId: "proj-1" },
            { toolCallId: "call_gh_1", messages: [], abortSignal: new AbortController().signal },
          ),
        ),
      )) as { output: string }
      expect(execResult.output).toBe("ran github_action_01")
      expect(calls).toEqual(['github_action_01:{"projectId":"proj-1"}'])

      // Step 4: keyword query also activates matching tools
      const queryResult = (yield* Effect.promise(() =>
        Promise.resolve(
          loadExec(
            { query: "slack" },
            { toolCallId: "call_load_2", messages: [], abortSignal: new AbortController().signal },
          ),
        ),
      )) as { metadata: { activatedTools: string[] } }
      expect(queryResult.metadata.activatedTools.some((name) => name.startsWith("slack_"))).toBe(true)

      const afterQuery = yield* resolveNow()
      expect(afterQuery["slack_action_05"]).toBeDefined()
      McpLazy.clearActivatedMcpTools(sid)
    }),
  )

  const disabledLazyIt = testEffect(mcpLayer(() => makeRichMcpTools(16), false))
  disabledLazyIt.instance("experimental.lazy_mcp_tools: false keeps > 4 MCP tools eager", () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const build = yield* agents.get("build")
      const model = makePraexModel("velox-ii-baked", "Velox IV")
      const sid = SessionID.make("ses_lazy_off")
      McpLazy.clearActivatedMcpTools(sid)

      const resolved = yield* SessionTools.resolve({
        agent: build,
        model,
        session: { id: sid, permission: [] } as any,
        processor: makeDummyProcessor(sid),
        bypassAgentCheck: true,
        messages: [],
        promptOps: dummyPromptOps,
      })

      expect(resolved[McpLazy.MCP_LOAD_TOOL_ID]).toBeUndefined()
      expect(resolved["github_action_01"]).toBeDefined()
      expect(resolved["github_action_16"]).toBeDefined()
    }),
  )

  test("matchMcpTools caps wildcard expansions at MAX_QUERY_ACTIVATIONS and LRU-caps activatedBySession", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      name: `tool_${String(i + 1).padStart(2, "0")}`,
      description: `Tool ${i + 1}`,
    }))
    const wildcardAll = McpLazy.matchMcpTools(many, { tools: ["*"] })
    expect(wildcardAll).toHaveLength(McpLazy.MAX_QUERY_ACTIVATIONS)
    expect(wildcardAll[0]).toBe("tool_01")

    // LRU cap: activating more than MAX_ACTIVATED_SESSIONS evicts oldest entries
    const prefix = `ses_lru_${Date.now()}_`
    for (let i = 0; i < McpLazy.MAX_ACTIVATED_SESSIONS + 5; i++) {
      McpLazy.activateMcpTools(`${prefix}${i}`, ["tool_01"])
    }
    expect(McpLazy.activatedSessionCount()).toBeLessThanOrEqual(McpLazy.MAX_ACTIVATED_SESSIONS)
    expect(McpLazy.getActivatedMcpTools(`${prefix}0`).size).toBe(0)
    expect(McpLazy.getActivatedMcpTools(`${prefix}${McpLazy.MAX_ACTIVATED_SESSIONS + 4}`).has("tool_01")).toBe(true)
    for (let i = 0; i < McpLazy.MAX_ACTIVATED_SESSIONS + 5; i++) {
      McpLazy.clearActivatedMcpTools(`${prefix}${i}`)
    }
  })

  lazyIt.instance("LLMRequestPrep exempts mcp_load from wildcard deny and appends activated MCP tools after built-ins", () =>
    Effect.gen(function* () {
      const sid = SessionID.make("ses_prep_order")
      McpLazy.clearActivatedMcpTools(sid)
      McpLazy.activateMcpTools(sid, ["aaa_mcp_tool", "bbb_mcp_tool"])
      try {
        const model = makePraexModel("velox-ii-baked", "Velox IV")
        const stubTool = { description: "stub", inputSchema: {}, execute: async () => "ok" } as any
        const prepared = yield* LLMRequestPrep.prepare({
          user: {
            id: MessageID.make("msg_u_prep"),
            sessionID: sid,
            role: "user",
            time: { created: Date.now() },
            agent: "restricted",
            model: { providerID: model.providerID, modelID: model.id },
          },
          sessionID: sid,
          model,
          agent: {
            name: "restricted",
            mode: "primary",
            permission: Permission.fromConfig({
              "*": "deny",
              read: "allow",
              edit: "allow",
              aaa_mcp_tool: "allow",
              bbb_mcp_tool: "allow",
            }),
            options: {},
          } as any,
          system: [],
          messages: [],
          tools: {
            write: stubTool,
            aaa_mcp_tool: stubTool,
            read: stubTool,
            [McpLazy.MCP_LOAD_TOOL_ID]: stubTool,
            bbb_mcp_tool: stubTool,
            bash: stubTool,
          },
          provider: { id: model.providerID, options: {} } as any,
          auth: undefined,
          plugin: { trigger: (_name: any, _input: any, output: any) => Effect.succeed(output) } as unknown as Plugin.Interface,
          flags: yield* RuntimeFlags.Service,
          isWorkflow: false,
        })

        // mcp_load is preserved despite "*": "deny", bash is filtered out, and activated MCP tools come AFTER built-ins
        const keys = Object.keys(prepared.tools)
        expect(keys).toEqual([McpLazy.MCP_LOAD_TOOL_ID, "read", "write", "aaa_mcp_tool", "bbb_mcp_tool"])
      } finally {
        McpLazy.clearActivatedMcpTools(sid)
      }
    }),
  )
})
