import { afterEach, describe, expect, test } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Layer } from "effect"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Permission } from "@/permission"
import { Provider } from "@/provider/provider"
import type { SessionPrompt } from "@/session/prompt"
import { SessionRunState } from "@/session/run-state"
import { MessageID, PartID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { ToolRegistry } from "@/tool/registry"
import { isReadOnlySubagent, resolveSubagentModel, TaskTool, type TaskPromptOps } from "@/tool/task"
import { Truncate } from "@/tool/truncate"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await disposeAllInstances()
})

const parentModel = {
  providerID: ProviderV2.ID.make("praex-cloud"),
  modelID: ModelV2.ID.make("faber-ii"),
}

const it = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    BackgroundJob.defaultLayer,
    EventV2Bridge.defaultLayer,
    Config.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Session.defaultLayer,
    SessionRunState.defaultLayer,
    SessionStatus.defaultLayer,
    Truncate.defaultLayer,
    ToolRegistry.defaultLayer,
    Database.defaultLayer,
    RuntimeFlags.layer({}),
  ).pipe(Layer.provide(Ripgrep.defaultLayer)),
)

const seed = Effect.fn("TaskSubagentModelTest.seed")(function* () {
  const session = yield* Session.Service
  const chat = yield* session.create({ title: "Parent" })
  const user = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: chat.id,
    agent: "build",
    model: parentModel,
    time: { created: Date.now() },
  })
  const assistant: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: user.id,
    sessionID: chat.id,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: parentModel.modelID,
    providerID: parentModel.providerID,
    variant: "high",
    time: { created: Date.now() },
  }
  yield* session.updateMessage(assistant)
  return { chat, assistant }
})

function stubOps(onPrompt: (input: SessionPrompt.PromptInput) => void): TaskPromptOps {
  return {
    cancel: () => Effect.void,
    resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
    prompt: (input) =>
      Effect.sync(() => {
        onPrompt(input)
        const id = MessageID.ascending()
        return {
          info: {
            id,
            role: "assistant" as const,
            parentID: input.messageID ?? MessageID.ascending(),
            sessionID: input.sessionID,
            mode: input.agent ?? "explore",
            agent: input.agent ?? "explore",
            cost: 0,
            path: { cwd: "/tmp", root: "/tmp" },
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: input.model?.modelID ?? parentModel.modelID,
            providerID: input.model?.providerID ?? parentModel.providerID,
            time: { created: Date.now() },
            finish: "stop",
          },
          parts: [
            {
              id: PartID.ascending(),
              messageID: id,
              sessionID: input.sessionID,
              type: "text" as const,
              text: "subagent result",
            },
          ],
        }
      }),
  }
}

describe("tool.task subagent_model routing", () => {
  test("resolveSubagentModel precedence: agent.model > explicitModel > config.subagent_model > parent", () => {
    const exploreAgent = {
      name: "explore",
      permission: Permission.fromConfig({ "*": "deny", read: "allow", grep: "allow" }),
    }
    const generalAgent = {
      name: "general",
      permission: Permission.fromConfig({ "*": "allow" }),
    }

    expect(isReadOnlySubagent(exploreAgent)).toBe(true)
    expect(isReadOnlySubagent(generalAgent)).toBe(false)

    // Without config.subagent_model, inherits parent model and variant
    expect(
      resolveSubagentModel({
        agent: exploreAgent,
        parent: parentModel,
        parentVariant: "high",
      }),
    ).toEqual({
      model: parentModel,
      variant: "high",
      routedByConfig: false,
    })

    // With config.subagent_model, routes to cheaper model and drops parent variant
    expect(
      resolveSubagentModel({
        agent: exploreAgent,
        parent: parentModel,
        parentVariant: "high",
        configSubagentModel: "praex-cloud/velox-ii-baked",
      }),
    ).toEqual({
      model: {
        providerID: ProviderV2.ID.make("praex-cloud"),
        modelID: ModelV2.ID.make("velox-ii-baked"),
      },
      variant: undefined,
      routedByConfig: true,
    })

    // Explicit agent.model overrides config.subagent_model
    const pinnedAgent = {
      ...generalAgent,
      model: { providerID: ProviderV2.ID.make("praex-cloud"), modelID: ModelV2.ID.make("lucia-iii") },
    }
    expect(
      resolveSubagentModel({
        agent: pinnedAgent,
        parent: parentModel,
        parentVariant: "high",
        configSubagentModel: "praex-cloud/velox-ii-baked",
      }),
    ).toEqual({
      model: pinnedAgent.model,
      variant: undefined,
      routedByConfig: false,
    })

    // Caller explicitModel overrides config.subagent_model when agent has no pinned model
    const callerModel = {
      providerID: ProviderV2.ID.make("anthropic"),
      modelID: ModelV2.ID.make("claude-sonnet-4"),
    }
    expect(
      resolveSubagentModel({
        agent: exploreAgent,
        parent: parentModel,
        parentVariant: "high",
        configSubagentModel: "praex-cloud/velox-ii-baked",
        explicitModel: callerModel,
      }),
    ).toEqual({
      model: callerModel,
      variant: undefined,
      routedByConfig: false,
    })

    // Pinned agent.model still wins even if caller explicitModel is passed
    expect(
      resolveSubagentModel({
        agent: pinnedAgent,
        parent: parentModel,
        parentVariant: "high",
        configSubagentModel: "praex-cloud/velox-ii-baked",
        explicitModel: callerModel,
      }),
    ).toEqual({
      model: pinnedAgent.model,
      variant: undefined,
      routedByConfig: false,
    })

    // Malformed configSubagentModel with empty providerID or modelID falls back to parent
    for (const malformed of ["/", "praex-cloud/", "/velox-ii-baked", "  /  ", "no-slash"]) {
      expect(
        resolveSubagentModel({
          agent: exploreAgent,
          parent: parentModel,
          parentVariant: "high",
          configSubagentModel: malformed,
        }),
      ).toEqual({
        model: parentModel,
        variant: "high",
        routedByConfig: false,
      })
    }
  })

  it.instance(
    "routes explore and general subagents to configured subagent_model while respecting explicit agent.model overrides",
    () =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const tool = yield* TaskTool
        const def = yield* tool.init()
        const seen: SessionPrompt.PromptInput[] = []
        const promptOps = stubOps((input) => seen.push(input))

        const run = (subagent_type: string, extra?: Record<string, unknown>) =>
          def.execute(
            {
              description: `run ${subagent_type}`,
              prompt: "inspect the repository",
              subagent_type,
            },
            {
              sessionID: chat.id,
              messageID: assistant.id,
              agent: "build",
              abort: new AbortController().signal,
              extra: { promptOps, ...extra },
              messages: [],
              metadata: () => Effect.void,
              ask: () => Effect.void,
            },
          )

        // 1. explore routes to configured subagent_model
        const exploreRes = yield* run("explore")
        expect(exploreRes.metadata.model).toEqual({
          providerID: ProviderV2.ID.make("praex-cloud"),
          modelID: ModelV2.ID.make("velox-ii-baked"),
        })
        expect(seen[0]?.model).toEqual({
          providerID: ProviderV2.ID.make("praex-cloud"),
          modelID: ModelV2.ID.make("velox-ii-baked"),
        })
        expect(seen[0]?.variant).toBeUndefined()

        // 2. general routes to configured subagent_model when caller does not specify a model
        yield* run("general")
        expect(seen[1]?.model).toEqual({
          providerID: ProviderV2.ID.make("praex-cloud"),
          modelID: ModelV2.ID.make("velox-ii-baked"),
        })

        // 3. custom subagent with its own configured agent.model keeps its own model
        yield* run("specialist")
        expect(seen[2]?.model).toEqual({
          providerID: ProviderV2.ID.make("praex-cloud"),
          modelID: ModelV2.ID.make("lucia-iii"),
        })

        // 4. caller-provided subagentModel overrides config.subagent_model
        const explicit = {
          providerID: ProviderV2.ID.make("praex-cloud"),
          modelID: ModelV2.ID.make("faber-ii"),
        }
        yield* run("explore", { subagentModel: explicit })
        expect(seen[3]?.model).toEqual(explicit)
      }),
    {
      config: {
        subagent_model: "praex-cloud/velox-ii-baked",
        agent: {
          specialist: {
            mode: "subagent",
            description: "Pinned specialist subagent",
            model: "praex-cloud/lucia-iii",
          },
        },
      },
    },
  )

  it.instance("inherits parent model and variant when subagent_model is not configured", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      let seen: SessionPrompt.PromptInput | undefined
      const promptOps = stubOps((input) => (seen = input))

      yield* def.execute(
        {
          description: "explore repo",
          prompt: "list files",
          subagent_type: "explore",
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      expect(seen?.model).toEqual(parentModel)
      expect(seen?.variant).toBe("high")
    }),
  )

  {
    const providerLayer = Layer.mergeAll(
      Agent.defaultLayer,
      BackgroundJob.defaultLayer,
      EventV2Bridge.defaultLayer,
      Config.defaultLayer,
      CrossSpawnSpawner.defaultLayer,
      Session.defaultLayer,
      SessionRunState.defaultLayer,
      SessionStatus.defaultLayer,
      Truncate.defaultLayer,
      ToolRegistry.defaultLayer,
      Database.defaultLayer,
      RuntimeFlags.layer({}),
      Layer.mock(Provider.Service)({
        getModel: (providerID, modelID) =>
          Effect.fail(new Provider.ModelNotFoundError({ providerID, modelID })),
      }),
    ).pipe(Layer.provide(Ripgrep.defaultLayer))

    const validatedIt = testEffect(providerLayer)
    validatedIt.instance(
      "falls back to parent model and variant when Provider.getModel rejects configured subagent_model",
      () =>
        Effect.gen(function* () {
          const { chat, assistant } = yield* seed()
          const tool = yield* TaskTool
          const def = yield* tool.init()
          let seen: SessionPrompt.PromptInput | undefined
          const promptOps = stubOps((input) => (seen = input))

          yield* def.execute(
            {
              description: "explore with invalid model",
              prompt: "list files",
              subagent_type: "explore",
            },
            {
              sessionID: chat.id,
              messageID: assistant.id,
              agent: "build",
              abort: new AbortController().signal,
              extra: { promptOps },
              messages: [],
              metadata: () => Effect.void,
              ask: () => Effect.void,
            },
          )

          expect(seen?.model).toEqual(parentModel)
          expect(seen?.variant).toBe("high")
        }),
      {
        config: {
          subagent_model: "bogus-provider/nonexistent-model",
        },
      },
    )
  }
})
