import { NodeFileSystem } from "@effect/platform-node"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { eq } from "drizzle-orm"
import { EventV2Bridge } from "@/event-v2-bridge"
import { FetchHttpClient } from "effect/unstable/http"
import { expect } from "bun:test"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer } from "effect"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs"
import os from "os"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { NamedError } from "@opencode-ai/core/util/error"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Command } from "../../src/command"
import { Config } from "@/config/config"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Env } from "../../src/env"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"

import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { Session } from "@/session/session"
import { SessionMessageTable } from "@opencode-ai/core/session/sql"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { Memory } from "../../src/session/memory"
import { SessionProcessor } from "../../src/session/processor"
import { MAX_NUDGES } from "../../src/session/nudge"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Shell } from "@opencode-ai/core/shell"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Format } from "../../src/format"
import { provideInstanceEffect, TestInstance } from "../fixture/fixture"
import { Global } from "@opencode-ai/core/global"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { raw, reply, TestLLMServer } from "../lib/llm-server"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { PERMISSION_MODE_RULES, withPermissionUpdate } from "@opencode-ai/core/permission/mode"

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

function withSh<A, E, R>(fx: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = "/bin/sh"
      Shell.preferred.reset()
      return prev
    }),
    () => fx(),
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.preferred.reset()
      }),
  )
}

function toolPart(parts: SessionV1.Part[]) {
  return parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
}

type CompletedToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateCompleted }
type ErrorToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateError }

function completedTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("completed")
  return part?.state.status === "completed" ? (part as CompletedToolPart) : undefined
}

function errorTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("error")
  return part?.state.status === "error" ? (part as ErrorToolPart) : undefined
}

const mcp = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    tools: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
    authenticate: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
    finishAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
  }),
)

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const status = SessionStatus.layer.pipe(Layer.provideMerge(EventV2Bridge.defaultLayer))
const run = SessionRunState.layer.pipe(Layer.provide(status))
const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)

const processorCreateStarted: Array<() => void> = []
const blockingProcessor = Layer.succeed(
  SessionProcessor.Service,
  SessionProcessor.Service.of({
    create: () => Effect.sync(() => processorCreateStarted.shift()?.()).pipe(Effect.andThen(Effect.never)),
  }),
)

function makePrompt(input?: { processor?: "blocking" }) {
  const deps = Layer.mergeAll(
    Session.defaultLayer,
    Snapshot.defaultLayer,
    LLM.defaultLayer,
    Env.defaultLayer,
    AgentSvc.defaultLayer,
    Command.defaultLayer,
    Permission.defaultLayer,
    Plugin.defaultLayer,
    Config.defaultLayer,
    ProviderSvc.defaultLayer,
    lsp,
    mcp,
    FSUtil.defaultLayer,
    BackgroundJob.defaultLayer,
    status,
    Database.defaultLayer,
    EventV2Bridge.defaultLayer,
  ).pipe(Layer.provideMerge(infra))
  const question = Question.layer.pipe(Layer.provideMerge(deps))
  const todo = Todo.layer.pipe(Layer.provideMerge(deps))
  const registry = ToolRegistry.layer.pipe(
    Layer.provide(Skill.defaultLayer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(CrossSpawnSpawner.defaultLayer),
    Layer.provide(Git.defaultLayer),
    Layer.provide(Ripgrep.defaultLayer),
    Layer.provide(Format.defaultLayer),
    Layer.provide(RuntimeFlags.layer({ experimentalEventSystem: true })),
    Layer.provideMerge(todo),
    Layer.provideMerge(question),
    Layer.provideMerge(deps),
  )
  const trunc = Truncate.layer.pipe(Layer.provideMerge(deps))
  const proc =
    input?.processor === "blocking"
      ? blockingProcessor
      : SessionProcessor.layer.pipe(
          Layer.provide(summary),
          Layer.provide(Image.defaultLayer),
          Layer.provide(RuntimeFlags.layer({ experimentalEventSystem: true })),
          Layer.provideMerge(deps),
        )
  const compact = SessionCompaction.layer.pipe(
    Layer.provide(RuntimeFlags.layer({ experimentalEventSystem: true })),
    Layer.provideMerge(proc),
    Layer.provideMerge(deps),
  )
  return SessionPrompt.layer.pipe(
    Layer.provide(SessionRevert.defaultLayer),
    Layer.provide(Image.defaultLayer),
    Layer.provide(summary),
    Layer.provideMerge(run),
    Layer.provideMerge(compact),
    Layer.provideMerge(proc),
    Layer.provideMerge(registry),
    Layer.provideMerge(trunc),
    Layer.provide(Instruction.defaultLayer),
    Layer.provide(SystemPrompt.defaultLayer),
    Layer.provide(RuntimeFlags.layer({ experimentalEventSystem: true })),
    Layer.provideMerge(deps),
    Layer.provide(summary),
  )
}

function makeHttp(input?: { processor?: "blocking" }) {
  return Layer.mergeAll(TestLLMServer.layer, makePrompt(input))
}

function makeHttpNoLLMServer(input?: { processor?: "blocking" }) {
  return makePrompt(input)
}

const it = testEffect(makeHttp())
const noLLMServer = testEffect(makeHttpNoLLMServer())
const raceNoLLMServer = testEffect(makeHttpNoLLMServer({ processor: "blocking" }))
const unix = process.platform !== "win32" ? it.instance : it.instance.skip
const unixNoLLMServer = process.platform !== "win32" ? noLLMServer.instance : noLLMServer.instance.skip

// Config that registers a custom "test" provider with a "test-model" model
// so provider model lookup succeeds inside the loop.
const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) {
  const fs = yield* FSUtil.Service
  yield* fs.writeWithDirs(file, text)
})

const ensureDir = Effect.fn("test.ensureDir")(function* (dir: string) {
  const fs = yield* FSUtil.Service
  yield* fs.ensureDir(dir)
})

const writeConfig = Effect.fn("test.writeConfig")(function* (dir: string, config: Partial<ConfigV1.Info>) {
  yield* writeText(
    path.join(dir, "opencode.json"),
    JSON.stringify({ $schema: "https://opencode.ai/config.json", ...config }),
  )
})

const useServerConfig = Effect.fn("test.useServerConfig")(function* (config: (url: string) => Partial<ConfigV1.Info>) {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  yield* writeConfig(dir, config(llm.url))
  return { dir, llm }
})

// Wait for a session's runner to enter a busy state. SessionStatus is flipped
// inside Runner.startShell's serialized transition, so cancel can't no-op once
// we observe it.
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "2 seconds") =>
  pollWithTimeout(
    Effect.gen(function* () {
      const status = yield* SessionStatus.Service
      const s = yield* status.get(sessionID)
      return s.type === "busy" ? (true as const) : undefined
    }),
    `session ${sessionID} never became busy`,
    duration,
  )

const hasBash = Effect.sync(() => Bun.which("bash") !== null)

const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>): PromiseLike<A> => ({
  then: (onfulfilled, onrejected) => {
    Effect.runFork(
      Deferred.await(deferred).pipe(
        Effect.match({
          onFailure: (error) => {
            onrejected?.(error)
          },
          onSuccess: (value) => {
            onfulfilled?.(value)
          },
        }),
      ),
    )
    return deferredAsPromise(deferred) as PromiseLike<never>
  },
})

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const succeedVoid = (deferred: Deferred.Deferred<void>) => {
  Effect.runSync(Deferred.succeed(deferred, void 0).pipe(Effect.ignore))
}

const user = Effect.fn("test.user")(function* (sessionID: SessionID, text: string) {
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

const seed = Effect.fn("test.seed")(function* (sessionID: SessionID, opts?: { finish?: string }) {
  const session = yield* Session.Service
  const msg = yield* user(sessionID, "hello")
  const assistant: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
    ...(opts?.finish ? { finish: opts.finish } : {}),
  }
  yield* session.updateMessage(assistant)
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: assistant.id,
    sessionID,
    type: "text",
    text: "hi there",
  })
  return { user: msg, assistant }
})

const addSubtask = (sessionID: SessionID, messageID: MessageID, model = ref) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    yield* session.updatePart({
      id: PartID.ascending(),
      messageID,
      sessionID,
      type: "subtask",
      prompt: "look into the cache key path",
      description: "inspect bug",
      agent: "general",
      model,
    })
  })

const boot = Effect.fn("test.boot")(function* (input?: { title?: string }) {
  const config = yield* Config.Service
  const prompt = yield* SessionPrompt.Service
  const run = yield* SessionRunState.Service
  const sessions = yield* Session.Service
  yield* config.get()
  const chat = yield* sessions.create(input ?? { title: "Pinned" })
  return { prompt, run, sessions, chat }
})

// Loop semantics

noLLMServer.instance(
  "loop exits immediately when last assistant has stop finish",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id, { finish: "stop" })

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.finish).toBe("stop")
    }),
  { config: cfg },
)

it.instance("loop exits without an LLM request for interrupted orphan tool calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const seeded = yield* seed(chat.id, { finish: "stop" })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: seeded.assistant.id,
      sessionID: chat.id,
      type: "tool",
      callID: "interrupted-call",
      tool: "edit",
      state: {
        status: "error",
        input: {},
        error: "Tool execution aborted",
        metadata: { interrupted: true },
        time: { start: 1, end: 2 },
      },
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.id).toBe(seeded.assistant.id)
    expect(yield* llm.hits).toHaveLength(0)
  }),
)

it.instance("loop calls LLM and returns assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    const parts = result.parts.filter((p) => p.type === "text")
    expect(parts.some((p) => p.type === "text" && p.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

it.instance("loop surfaces content-filter finishes as session errors", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const errors: NonNullable<SessionV1.Assistant["error"]>[] = []
    const expected = {
      name: "ContentFilterError",
      data: { message: "The response was blocked by the provider's content filter" },
    } satisfies NonNullable<SessionV1.Assistant["error"]>
    const off = yield* events.listen((event) => {
      if (event.type !== Session.Event.Error.type) return Effect.void
      const data = event.data as typeof Session.Event.Error.data.Type
      if (data.sessionID === chat.id && data.error) errors.push(data.error)
      return Effect.void
    })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().text("partial response").contentFilter())

    const result = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    yield* off

    expect(yield* llm.hits).toHaveLength(1)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("content-filter")
      expect(result.info.error).toEqual(expected)
      expect(stored.info.error).toEqual(result.info.error)
      expect(errors).toContainEqual(expected)
    }
    expect(result.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "partial response" })]),
    )
  }),
)

it.instance("loop stops provider overflow instead of auto-compacting when disabled", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: false },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })

    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.error?.name).toBe("ContextOverflowError")
      expect(result.info.finish).toBe("error")
    }
    expect(messages.some((message) => message.parts.some((part) => part.type === "compaction"))).toBe(false)
  }),
)

noLLMServer.instance.skip(
  "prompt emits v2 prompted and synthetic events (v2 projector disabled)",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "hello v2" },
          {
            type: "file",
            mime: "text/plain",
            filename: "note.txt",
            url: "data:text/plain;base64,bm90ZSBjb250ZW50",
          },
        ],
      })

      const messages = yield* SessionV2.Service.use((session) => session.messages({ sessionID: chat.id })).pipe(
        Effect.provide(SessionExecution.noopLayer),
        Effect.provide(SessionV2.defaultLayer),
      )
      const { db } = yield* Database.Service
      const row = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, chat.id))
        .get()
        .pipe(Effect.orDie)
      expect(messages.find((message) => message.type === "user")).toMatchObject({ type: "user", text: "hello v2" })
      expect(typeof row?.data.time.created).toBe("number")
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "synthetic", text: expect.stringContaining("Called the Read tool") }),
          expect.objectContaining({ type: "synthetic", text: "note content" }),
        ]),
      )
    }),
  { config: cfg },
)

it.instance("static loop returns assistant text through local provider", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("static loop consumes queued replies across turns", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider turns",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello one" }],
    })

    yield* llm.text("world one")

    const first = yield* prompt.loop({ sessionID: session.id })
    expect(first.info.role).toBe("assistant")
    expect(first.parts.some((part) => part.type === "text" && part.text === "world one")).toBe(true)

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello two" }],
    })

    yield* llm.text("world two")

    const second = yield* prompt.loop({ sessionID: session.id })
    expect(second.info.role).toBe("assistant")
    expect(second.parts.some((part) => part.type === "text" && part.text === "world two")).toBe(true)

    expect(yield* llm.hits).toHaveLength(2)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("loop continues when finish is tool-calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.tool("first", { value: "first" })
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("10-23: a step that only announces its next action is nudged and the turn goes on", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Nudge",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "fix the failing test" }],
    })
    yield* llm.text("Now I will run the tests to see what happens:")
    yield* llm.text("Done. All 3 tests pass.")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.parts.some((part) => part.type === "text" && part.text === "Done. All 3 tests pass.")).toBe(true)
    const hits = yield* llm.hits
    expect(JSON.stringify(hits[1].body)).toContain("carry out the step you just described")
    const msgs = yield* sessions.messages({ sessionID: session.id })
    const nudge = msgs.filter((m) => m.info.role === "user").at(-1)
    expect(nudge?.parts.every((part) => part.type !== "text" || part.synthetic)).toBe(true)
  }),
)

it.instance("10-23: nudges stop after three in one turn", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Nudge limit",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "go" }],
    })
    for (let i = 0; i < 5; i++) yield* llm.text("Let me check the logs:")

    yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(4)
  }),
)

// 12-08/12-16: a headless run that edited files runs automatic fresh-context blind verification before exit.
it.instance("12-08: a headless run that changed files runs automatic blind verification and ends cleanly on PASS", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Headless done",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "write out.txt" }],
    })
    yield* llm.tool("write", { filePath: "out.txt", content: "hello" })
    yield* llm.text("Done.")
    yield* llm.text("Verified out.txt.\n\nVERDICT: PASS")
    process.env.PRAEX_HEADLESS = "1"
    const result = yield* prompt
      .loop({ sessionID: session.id })
      .pipe(Effect.ensuring(Effect.sync(() => delete process.env.PRAEX_HEADLESS)))
    expect(yield* llm.calls).toBe(3)
    expect((yield* llm.hits).some((hit) => JSON.stringify(hit.body).includes("check your work"))).toBe(false)
    expect(result.parts.some((part) => part.type === "text" && part.text === "Done.")).toBe(true)
  }),
)

it.instance("12-08: a headless run that ends on a question gets a nudge and finishes", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Headless question",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "write out.txt" }],
    })
    yield* llm.tool("write", { filePath: "out.txt", content: "hello" })
    yield* llm.text("Want me to continue?")
    yield* llm.text("Done: wrote out.txt.")
    yield* llm.text("Verified out.txt.\n\nVERDICT: PASS")
    process.env.PRAEX_HEADLESS = "1"
    const result = yield* prompt
      .loop({ sessionID: session.id })
      .pipe(Effect.ensuring(Effect.sync(() => delete process.env.PRAEX_HEADLESS)))
    expect(yield* llm.calls).toBe(4)
    const body = JSON.stringify((yield* llm.hits)[2].body)
    expect(body).toContain("Nobody can answer questions in this run")
    expect(body).toContain("give your final reply again, with any open point stated rather than asked")
    expect(result.parts.some((part) => part.type === "text" && part.text === "Done: wrote out.txt.")).toBe(true)
  }),
)

it.instance("12-08: the question nudge fires once per turn", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Question once",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "list the markdown files" }],
    })
    yield* llm.tool("glob", { pattern: "*.md" })
    yield* llm.text("Want me to continue?")
    yield* llm.text("Listed files. Want me to inspect a second file?")
    yield* llm.text("Done.")
    process.env.PRAEX_HEADLESS = "1"
    const result = yield* prompt
      .loop({ sessionID: session.id })
      .pipe(Effect.ensuring(Effect.sync(() => delete process.env.PRAEX_HEADLESS)))
    expect(yield* llm.calls).toBe(3)
    expect(yield* llm.pending).toBe(1)
    expect(JSON.stringify((yield* llm.hits)[2].body)).toContain("Nobody can answer questions in this run")
    expect(result.parts.some((part) => part.type === "text" && part.text.endsWith("second file?"))).toBe(true)
  }),
)

it.instance("12-08: a headless run with no tool use that ends on a question ends there", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Headless clarification",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "fix the bug" }],
    })
    yield* llm.text("Which file do you mean?")
    process.env.PRAEX_HEADLESS = "1"
    yield* prompt
      .loop({ sessionID: session.id })
      .pipe(Effect.ensuring(Effect.sync(() => delete process.env.PRAEX_HEADLESS)))
    expect(yield* llm.calls).toBe(1)
  }),
)

it.instance("12-08: no nudge after the agent's forced last step", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), agent: { build: { steps: 2 } } }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const a = yield* sessions.create({
      title: "Step limit, empty",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: a.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "list the markdown files" }],
    })
    yield* llm.tool("glob", { pattern: "*.md" })
    yield* llm.text("")
    yield* prompt.loop({ sessionID: a.id })
    expect(yield* llm.calls).toBe(2)
    expect(JSON.stringify((yield* llm.hits)[1].body)).toContain("MAXIMUM STEPS REACHED")

    const b = yield* sessions.create({
      title: "Step limit, question",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: b.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "write out.txt" }],
    })
    yield* llm.tool("write", { filePath: "out.txt", content: "hello" })
    yield* llm.text("Steps ran out before the file was checked. Want me to continue?")
    process.env.PRAEX_HEADLESS = "1"
    yield* prompt.loop({ sessionID: b.id }).pipe(Effect.ensuring(Effect.sync(() => delete process.env.PRAEX_HEADLESS)))
    expect(yield* llm.calls).toBe(4)
    expect(JSON.stringify((yield* llm.hits)[3].body)).toContain("MAXIMUM STEPS REACHED")
  }),
)

it.instance("12-08: an interactive turn that ends on a question ends there", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Interactive question",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "write out.txt" }],
    })
    yield* llm.tool("write", { filePath: "out.txt", content: "hello" })
    yield* llm.text("Want me to continue?")
    yield* llm.text("Done: wrote out.txt.")
    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(yield* llm.pending).toBe(1)
    expect(result.parts.some((part) => part.type === "text" && part.text === "Want me to continue?")).toBe(true)
  }),
)

it.instance("12-08: inside a headless subagent a question ends the turn, an empty reply still gets a nudge", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({
      title: "Parent",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const child = yield* sessions.create({
      parentID: parent.id,
      title: "Subagent",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: child.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "write out.txt" }],
    })
    yield* llm.tool("write", { filePath: "out.txt", content: "hello" })
    yield* llm.text("Want me to continue?")
    process.env.PRAEX_HEADLESS = "1"
    yield* prompt
      .loop({ sessionID: child.id })
      .pipe(Effect.ensuring(Effect.sync(() => delete process.env.PRAEX_HEADLESS)))
    expect(yield* llm.calls).toBe(2)

    yield* prompt.prompt({
      sessionID: child.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "list the markdown files" }],
    })
    yield* llm.tool("glob", { pattern: "*.md" })
    yield* llm.text("")
    yield* llm.text("None.")
    process.env.PRAEX_HEADLESS = "1"
    yield* prompt
      .loop({ sessionID: child.id })
      .pipe(Effect.ensuring(Effect.sync(() => delete process.env.PRAEX_HEADLESS)))
    expect(yield* llm.calls).toBe(5)
    expect(JSON.stringify((yield* llm.hits)[4].body)).toContain("Your last reply was empty")
  }),
)

it.instance("12-08: an empty reply after tool use gets a nudge, in an interactive session too", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Empty reply",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "list the markdown files" }],
    })
    yield* llm.tool("glob", { pattern: "*.md" })
    yield* llm.text("")
    yield* llm.text("Done.")
    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(3)
    const body = JSON.stringify((yield* llm.hits)[2].body)
    expect(body).toContain("Your last reply was empty")
    expect(body).toContain("If it is, give your final reply.")
    expect(result.parts.some((part) => part.type === "text" && part.text === "Done.")).toBe(true)
  }),
)

it.instance("12-08: an empty reply with no tool use in the turn ends the turn", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const a = yield* sessions.create({
      title: "Bare chat",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({ sessionID: a.id, agent: "build", noReply: true, parts: [{ type: "text", text: "hi" }] })
    yield* llm.text("")
    yield* prompt.loop({ sessionID: a.id })
    expect(yield* llm.calls).toBe(1)

    const b = yield* sessions.create({
      title: "Bare headless",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({ sessionID: b.id, agent: "build", noReply: true, parts: [{ type: "text", text: "hi" }] })
    yield* llm.text("")
    process.env.PRAEX_HEADLESS = "1"
    yield* prompt.loop({ sessionID: b.id }).pipe(Effect.ensuring(Effect.sync(() => delete process.env.PRAEX_HEADLESS)))
    expect(yield* llm.calls).toBe(2)
  }),
)

it.instance("12-08: repeated empty replies stop after the nudge limit", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Empty limit",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "list the markdown files" }],
    })
    yield* llm.tool("glob", { pattern: "*.md" })
    for (let i = 0; i < 5; i++) yield* llm.text("")
    yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(1 + 1 + MAX_NUDGES)
  }),
)

// The StructuredOutput step ends the loop where structured output is captured (prompt.ts, `structured !== undefined`
// returns "break"), so the nudge check at the top of the loop never sees it.
it.instance("12-08: a structured-output turn that ends through StructuredOutput gets no nudge", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Structured",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "how many markdown files are here?" }],
      format: new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        schema: { type: "object", properties: { count: { type: "number" } }, required: ["count"] },
        retryCount: 0,
      }),
    })
    yield* llm.tool("glob", { pattern: "*.md" })
    yield* llm.tool("StructuredOutput", { count: 0 })
    yield* llm.text("")
    process.env.PRAEX_HEADLESS = "1"
    const result = yield* prompt
      .loop({ sessionID: session.id })
      .pipe(Effect.ensuring(Effect.sync(() => delete process.env.PRAEX_HEADLESS)))
    expect(yield* llm.calls).toBe(2)
    expect(yield* llm.pending).toBe(1)
    expect(result.info.role === "assistant" ? result.info.structured : undefined).toEqual({ count: 0 })
  }),
)

it.instance("10-23: a finished answer is not nudged", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "No nudge",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "what is 2+2?" }],
    })
    yield* llm.text("4")

    yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(1)
  }),
)

it.instance("glob tool keeps instance context during prompt runs", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Glob context",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const file = path.join(dir, "probe.txt")
    yield* writeText(file, "probe")

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "find text files" }],
    })
    yield* llm.tool("glob", { pattern: "**/*.txt" })
    yield* llm.text("done")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")

    const msgs = yield* MessageV2.filterCompactedEffect(session.id)
    const tool = msgs
      .flatMap((msg) => msg.parts)
      .find(
        (part): part is CompletedToolPart =>
          part.type === "tool" && part.tool === "glob" && part.state.status === "completed",
      )
    if (!tool) return

    expect(tool.state.output).toContain(file)
    expect(tool.state.output).not.toContain("No context found for instance")
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
  }),
)

it.instance("chat write outside its folder is denied with where to save, marked denied", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Chat outside folder" })
    const outside = path.join(path.dirname(path.resolve(dir)), "praex-outside-" + session.id, "notes.md")

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "chat",
      noReply: true,
      parts: [{ type: "text", text: "save a note" }],
    })
    yield* llm.tool("write", { filePath: outside, content: "hello" })
    yield* llm.text("saved")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")

    const msgs = yield* MessageV2.filterCompactedEffect(session.id)
    const tool = msgs
      .flatMap((msg) => msg.parts)
      .find((part): part is ErrorToolPart => part.type === "tool" && part.tool === "write")
    expect(tool?.state.status).toBe("error")
    if (!tool) return
    const expected = `Files in this chat are saved in its workspace folder ${path.resolve(dir)}. Use a relative path such as notes.md.`
    expect(tool.state.error).toContain(expected)
    expect(tool.state.error).not.toContain("relevant rules")
    expect(tool.state.metadata).toEqual({ denied: true, workspace: path.resolve(dir) })
    expect(existsSync(outside)).toBe(false)

    // The next model call carries the new text as the tool result, so the model can retry.
    const inputs = yield* llm.inputs
    expect(inputs.length).toBe(2)
    expect(JSON.stringify(inputs[1])).toContain(expected)
  }),
)

unix("chat shell command naming another folder gets the same where-to-save denial", () =>
  withSh(() =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "Chat shell outside folder" })
      const outside = path.join(path.dirname(path.resolve(dir)), "praex-outside-" + session.id)

      yield* prompt.prompt({
        sessionID: session.id,
        agent: "chat",
        noReply: true,
        parts: [{ type: "text", text: "save a note" }],
      })
      yield* llm.tool("bash", { command: `mkdir -p ${outside}`, description: "Make a folder" })
      yield* llm.text("done")

      yield* prompt.loop({ sessionID: session.id })
      const msgs = yield* MessageV2.filterCompactedEffect(session.id)
      const tool = msgs
        .flatMap((msg) => msg.parts)
        .find((part): part is ErrorToolPart => part.type === "tool" && part.tool === "bash")
      expect(tool?.state.status).toBe("error")
      if (!tool) return
      expect(tool.state.error).toContain(`Files in this chat are saved in its workspace folder ${path.resolve(dir)}.`)
      expect(tool.state.metadata).toEqual({ denied: true, workspace: path.resolve(dir) })
      expect(existsSync(outside)).toBe(false)
    }),
  ),
)

it.instance("build agent rule denial keeps the generic message and is marked denied", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Build denied",
      permission: [
        { permission: "*", pattern: "*", action: "allow" },
        { permission: "external_directory", pattern: "*", action: "deny" },
      ],
    })
    const outside = path.join(path.dirname(path.resolve(dir)), "praex-outside-" + session.id, "notes.md")

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "save a note" }],
    })
    yield* llm.tool("write", { filePath: outside, content: "hello" })
    yield* llm.text("done")

    yield* prompt.loop({ sessionID: session.id })
    const msgs = yield* MessageV2.filterCompactedEffect(session.id)
    const tool = msgs
      .flatMap((msg) => msg.parts)
      .find((part): part is ErrorToolPart => part.type === "tool" && part.tool === "write")
    expect(tool?.state.status).toBe("error")
    if (!tool) return
    expect(tool.state.error).toContain("specified a rule")
    expect(tool.state.metadata).toEqual({ denied: true })
  }),
)

it.instance("loop continues when finish is stop but assistant has tool parts", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().tool("first", { value: "first" }).stop())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("failed subtask preserves metadata on error tool state", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: {
        general: {
          model: "test/missing-model",
        },
      },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.tool("task", {
      description: "inspect bug",
      prompt: "look into the cache key path",
      subagent_type: "general",
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
    const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
    expect(taskMsg?.info.role).toBe("assistant")
    if (!taskMsg || taskMsg.info.role !== "assistant") return

    const tool = errorTool(taskMsg.parts)
    if (!tool) return

    expect(tool.state.error).toContain("Tool execution failed")
    expect(tool.state.metadata).toBeDefined()
    expect(tool.state.metadata?.sessionId).toBeDefined()
    expect(tool.state.metadata?.model).toEqual({
      providerID: ProviderV2.ID.make("test"),
      modelID: ModelV2.ID.make("missing-model"),
    })
  }),
)

it.instance("subtask child inherits parent session external_directory allow", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Parent",
      permission: [{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }],
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    yield* prompt.loop({ sessionID: chat.id })

    const kids = yield* sessions.children(chat.id)
    expect(kids).toHaveLength(1)
    const child = kids[0]!
    const rules = child.permission ?? []
    expect(rules).toEqual(
      expect.arrayContaining([{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }]),
    )
    expect(Permission.evaluate("external_directory", "/tmp/allowed/file", rules).action).toBe("allow")
    expect(Permission.evaluate("task", "anything", rules).action).toBe("deny")
  }),
)

// 17 Nov (audit 12): prompt tools merge onto the session's rules; they may only turn a tool off, never on
noLLMServer.instance("prompt tools merge onto earlier rules and can only turn tools off", () =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt tools" })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { bash: false },
      parts: [{ type: "text", text: "first" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { read: true },
      parts: [{ type: "text", text: "second" }],
    })

    const reloaded = yield* sessions.get(session.id)
    // the earlier deny stays and `read: true` adds no allow rule
    expect(reloaded.permission).toEqual([{ permission: "bash", pattern: "*", action: "deny" }])
    expect(Permission.evaluate("bash", "anything", reloaded.permission ?? []).action).toBe("deny")
    expect(Permission.evaluate("read", "anything", reloaded.permission ?? []).action).toBe("ask")

    // the same toggle sent again does not grow the list
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { bash: false },
      parts: [{ type: "text", text: "third" }],
    })
    expect((yield* sessions.get(session.id)).permission).toEqual([{ permission: "bash", pattern: "*", action: "deny" }])
  }),
)

noLLMServer.instance("manual-mode ask rules and the destructive guard survive a prompt with web search off", () =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    // what the TUI's manual mode pushes onto a session (packages/tui/src/context/local.tsx)
    const manual = [
      ...["edit", "bash", "task", "webfetch", "websearch"].map((permission) => ({
        permission,
        pattern: "*",
        action: "ask" as const,
      })),
      { permission: "readonly", pattern: "*", action: "allow" as const },
      { permission: "destructive", pattern: "*", action: "ask" as const },
    ]
    const session = yield* sessions.create({ title: "Manual mode", permission: manual })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { websearch: false, webfetch: false },
      parts: [{ type: "text", text: "no web please" }],
    })

    const rules = (yield* sessions.get(session.id)).permission ?? []
    expect(rules).toEqual([
      ...manual,
      { permission: "websearch", pattern: "*", action: "deny" },
      { permission: "webfetch", pattern: "*", action: "deny" },
    ])
    expect(Permission.evaluate("bash", "rm -rf build", rules).action).toBe("ask")
    expect(Permission.evaluate("edit", "src/a.ts", rules).action).toBe("ask")
    expect(Permission.evaluate("destructive", "*", rules).action).toBe("ask")
    expect(Permission.evaluate("websearch", "anything", rules).action).toBe("deny")
    expect(Permission.evaluate("webfetch", "https://example.com", rules).action).toBe("deny")

    // turning a tool back on through the map loosens nothing
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { bash: true, websearch: true },
      parts: [{ type: "text", text: "on again" }],
    })
    const after = (yield* sessions.get(session.id)).permission ?? []
    expect(after).toEqual(rules)
    expect(Permission.evaluate("bash", "rm -rf build", after).action).toBe("ask")
  }),
)

it.instance(
  "running subtask preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
          const tool = taskMsg?.parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running subtask metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBeDefined()
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  5_000,
)

it.instance(
  "running task tool preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.tool("task", {
        description: "inspect bug",
        prompt: "look into the cache key path",
        subagent_type: "general",
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant" && item.info.agent === "build")
          const tool = assistant?.parts.find(
            (part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "task",
          )
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running task metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBe("inspect bug")
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  10_000,
)

it.instance(
  "loop sets status to busy then idle",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service

      yield* llm.hang

      const chat = yield* sessions.create({})
      yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      expect((yield* status.get(chat.id)).type).toBe("busy")
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
      expect((yield* status.get(chat.id)).type).toBe("idle")
    }),
  3_000,
)

// Cancel semantics

it.instance(
  "cancel interrupts loop and resolves with an assistant message",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id)

      yield* llm.hang

      yield* user(chat.id, "more")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
      }
    }),
  3_000,
)

it.instance(
  "cancel records MessageAbortedError on interrupted process",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        const info = exit.value.info
        if (info.role === "assistant") {
          expect(info.error?.name).toBe("MessageAbortedError")
        }
      }
    }),
  3_000,
)

raceNoLLMServer.instance(
  "finalizes assistant when cancelled before processor creation completes",
  () =>
    Effect.gen(function* () {
      processorCreateStarted.length = 0
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Processor creation race" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })

      const firstCreate = defer<void>()
      processorCreateStarted.push(firstCreate.resolve)
      const first = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => firstCreate.promise)

      yield* prompt.cancel(chat.id)
      const firstExit = yield* Fiber.await(first)
      expect(Exit.isSuccess(firstExit)).toBe(true)

      let messages = yield* sessions.messages({ sessionID: chat.id })
      const firstInterrupted = messages.at(-1)
      expect(firstInterrupted?.info.role).toBe("assistant")
      expect(firstInterrupted?.parts).toHaveLength(0)
      if (firstInterrupted?.info.role === "assistant") {
        expect(firstInterrupted.info.finish).toBeUndefined()
        expect(firstInterrupted.info.time.completed).toBeNumber()
        expect(firstInterrupted.info.error?.name).toBe("MessageAbortedError")
      }

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })

      const secondCreate = defer<void>()
      processorCreateStarted.push(secondCreate.resolve)
      const second = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => secondCreate.promise)

      yield* prompt.cancel(chat.id)
      const secondExit = yield* Fiber.await(second)
      expect(Exit.isSuccess(secondExit)).toBe(true)

      messages = yield* sessions.messages({ sessionID: chat.id })
      const poisonMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          !message.info.finish &&
          !message.info.time.completed &&
          !message.info.error,
      )
      expect(poisonMessages).toHaveLength(0)

      const interruptedMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          message.info.time.completed &&
          message.info.error?.name === "MessageAbortedError",
      )
      expect(interruptedMessages).toHaveLength(2)

      const lastUser = messages.at(-2)
      const lastAssistant = messages.at(-1)
      expect(lastUser?.info.role).toBe("user")
      expect(lastAssistant?.info.role).toBe("assistant")
      if (lastUser?.info.role === "user" && lastAssistant?.info.role === "assistant") {
        expect(lastAssistant.info.parentID).toBe(lastUser?.info.id)
      }
    }),
  { config: cfg },
  3_000,
)

noLLMServer.instance(
  "cancel finalizes subtask tool state",
  () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const aborted = yield* Deferred.make<void>()
      const registry = yield* ToolRegistry.Service
      const { task } = yield* registry.named()
      const original = task.execute
      task.execute = (_args, ctx) =>
        Effect.callback<never>((_resume) => {
          ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
          if (ctx.abort.aborted) succeedVoid(aborted)
          succeedVoid(ready)
          return Effect.sync(() => succeedVoid(aborted))
        })
      yield* Effect.addFinalizer(() => Effect.sync(() => void (task.execute = original)))

      const { prompt, chat } = yield* boot()
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for task tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* awaitWithTimeout(Deferred.await(aborted), "timed out waiting for task tool abort", "10 seconds")

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      expect(taskMsg?.info.role).toBe("assistant")
      if (!taskMsg || taskMsg.info.role !== "assistant") return

      const tool = toolPart(taskMsg.parts)
      expect(tool?.type).toBe("tool")
      if (!tool) return

      expect(tool.state.status).not.toBe("running")
      expect(taskMsg.info.time.completed).toBeDefined()
      expect(taskMsg.info.finish).toBeDefined()
    }),
  { config: cfg },
  30_000,
)

it.instance(
  "cancel propagates from slash command subtask to child session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
      const sessionID = tool?.state.status === "running" ? tool.state.metadata?.sessionId : undefined
      expect(typeof sessionID).toBe("string")
      if (typeof sessionID !== "string") throw new Error("missing child session id")
      const childID = SessionID.make(sessionID)
      expect((yield* status.get(childID)).type).toBe("busy")

      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)

      expect((yield* status.get(chat.id)).type).toBe("idle")
      expect((yield* status.get(childID)).type).toBe("idle")
    }),
  10_000,
)

it.instance(
  "cancel with queued callers resolves all cleanly",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)
      const [exitA, exitB] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
      expect(Exit.isSuccess(exitA)).toBe(true)
      expect(Exit.isSuccess(exitB)).toBe(true)
      if (Exit.isSuccess(exitA) && Exit.isSuccess(exitB)) {
        expect(exitA.value.info.id).toBe(exitB.value.info.id)
      }
    }),
  { git: true },
  3_000,
)

// Queue semantics

noLLMServer.instance("concurrent loop callers get same result", () =>
  Effect.gen(function* () {
    const { prompt, run, chat } = yield* boot()
    yield* seed(chat.id, { finish: "stop" })

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })

    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
    yield* run.assertNotBusy(chat.id)
  }),
)

it.instance(
  "concurrent loop callers all receive same error result",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* llm.fail("boom")
      yield* user(chat.id, "hello")

      const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
        concurrency: "unbounded",
      })
      expect(a.info.id).toBe(b.info.id)
      expect(a.info.role).toBe("assistant")
    }),
  3_000,
)

it.instance(
  "prompt submitted during an active run is included in the next LLM input",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const gate = yield* Deferred.make<void>()
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* llm.hold("first", deferredAsPromise(gate))
      yield* llm.text("second")

      const a = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          model: ref,
          parts: [{ type: "text", text: "first" }],
        })
        .pipe(Effect.forkChild)

      yield* llm.wait(1)

      const id = MessageID.ascending()
      const b = yield* prompt
        .prompt({
          sessionID: chat.id,
          messageID: id,
          agent: "build",
          model: ref,
          parts: [{ type: "text", text: "second" }],
        })
        .pipe(Effect.forkChild)

      yield* pollWithTimeout(
        sessions
          .messages({ sessionID: chat.id })
          .pipe(
            Effect.map((msgs) =>
              msgs.some((msg) => msg.info.role === "user" && msg.info.id === id) ? true : undefined,
            ),
          ),
        "timed out waiting for second prompt to save",
      )

      yield* Deferred.succeed(gate, void 0)

      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
      expect(Exit.isSuccess(ea)).toBe(true)
      expect(Exit.isSuccess(eb)).toBe(true)
      expect(yield* llm.calls).toBe(2)

      const msgs = yield* sessions.messages({ sessionID: chat.id })
      const assistants = msgs.filter((msg) => msg.info.role === "assistant")
      expect(assistants).toHaveLength(2)
      const last = assistants.at(-1)
      if (!last || last.info.role !== "assistant") throw new Error("expected second assistant")
      expect(last.info.parentID).toBe(id)
      expect(last.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)

      const inputs = yield* llm.inputs
      expect(inputs).toHaveLength(2)
      expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("second")
    }),
  3_000,
)

it.instance(
  "assertNotBusy fails with BusyError when loop running",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const run = yield* SessionRunState.Service
      const sessions = yield* Session.Service
      yield* llm.hang

      const chat = yield* sessions.create({})
      yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
      }

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  3_000,
)

noLLMServer.instance("assertNotBusy succeeds when idle", () =>
  Effect.gen(function* () {
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service

    const chat = yield* sessions.create({})
    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isSuccess(exit)).toBe(true)
  }),
)

// Shell semantics

it.instance(
  "shell rejects with BusyError when loop running",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
      }

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  3_000,
)

unixNoLLMServer(
  "shell captures stdout and stderr in completed tool output",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "printf out && printf err >&2",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("out")
      expect(tool.state.output).toContain("err")
      expect(tool.state.metadata.output).toContain("out")
      expect(tool.state.metadata.output).toContain("err")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell completes a fast command on the preferred shell",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "pwd",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("pwd")
      expect(tool.state.output).toContain(dir)
      expect(tool.state.metadata.output).toContain(dir)
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return

        const { prompt, chat } = yield* boot()
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "[[ 1 -eq 1 ]] && printf configured",
        })

        const tool = completedTool(result.parts)
        if (!tool) return
        expect(tool.state.output).toContain("configured")
      }),
    ),
  { config: { ...cfg, shell: "bash" } },
  30_000,
)

unixNoLLMServer(
  "shell commands can change directory after startup",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { directory: dir } = yield* TestInstance
        const { prompt, run, chat } = yield* boot()
        const parent = path.dirname(dir)
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "cd .. && pwd",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.output).toContain(parent)
        expect(tool.state.metadata.output).toContain(parent)
        yield* run.assertNotBusy(chat.id)
      }),
    ),
  { config: cfg },
)

unixNoLLMServer(
  "shell lists files from the project directory",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      yield* writeText(path.join(dir, "README.md"), "# e2e\n")

      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command ls",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("command ls")
      expect(tool.state.output).toContain("README.md")
      expect(tool.state.metadata.output).toContain("README.md")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell captures stderr from a failing command",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command -v __nonexistent_cmd_e2e__ || echo 'not found' >&2; exit 1",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("not found")
      expect(tool.state.metadata.output).toContain("not found")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell updates running metadata before process exit",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const fiber = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "printf first && sleep 0.2 && printf second" })
          .pipe(Effect.forkChild)

        yield* pollWithTimeout(
          Effect.gen(function* () {
            const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
            const taskMsg = msgs.find((item) => item.info.role === "assistant")
            const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
            if (tool?.state.status === "running" && tool.state.metadata?.output.includes("first")) return true
          }),
          "timed out waiting for running shell metadata",
        )

        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)
      }),
    ),
  { config: cfg },
  30_000,
)

it.instance(
  "loop waits while shell runs and starts after shell exits",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("after-shell")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const exit = yield* Fiber.await(loop)

      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
        expect(exit.value.parts.some((part) => part.type === "text" && part.text === "after-shell")).toBe(true)
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  3_000,
)

it.instance(
  "shell completion resumes queued loop callers",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("done")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])

      expect(Exit.isSuccess(ea)).toBe(true)
      expect(Exit.isSuccess(eb)).toBe(true)
      if (Exit.isSuccess(ea) && Exit.isSuccess(eb)) {
        expect(ea.value.info.id).toBe(eb.value.info.id)
        expect(ea.value.info.role).toBe("assistant")
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  3_000,
)

unix(
  "command ! expansion uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          shell: "bash",
          command: {
            probe: {
              template: "Probe: !`[[ 1 -eq 1 ]] && printf configured`",
            },
          },
        }))

        const { prompt, chat } = yield* boot()
        yield* llm.text("done")

        const result = yield* prompt.command({
          sessionID: chat.id,
          command: "probe",
          arguments: "",
        })

        expect(result.info.role).toBe("assistant")
        const inputs = yield* llm.inputs
        expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("configured")
      }),
    ),
  30_000,
)

unixNoLLMServer(
  "cancel interrupts shell and resolves cleanly",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()

        const sh = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
          .pipe(Effect.forkChild)
        yield* waitForBusy(chat.id)

        yield* prompt.cancel(chat.id)

        const status = yield* SessionStatus.Service
        expect((yield* status.get(chat.id)).type).toBe("idle")
        const busy = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
        expect(Exit.isSuccess(busy)).toBe(true)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "cancel persists aborted shell result when shell ignores TERM",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".trap-ready")

        const sh = yield* prompt
          .shell({
            sessionID: chat.id,
            agent: "build",
            // Touch marker AFTER trap installs so the test waits for the actual
            // ignore-TERM state before cancelling; otherwise SIGTERM can arrive
            // before `trap` runs and the escalation path is never exercised.
            command: `trap '' TERM; touch "${ready}"; sleep 30`,
          })
          .pipe(Effect.forkChild)

        yield* Effect.gen(function* () {
          while (!(yield* afs.existsSafe(ready))) {
            yield* Effect.sleep(Duration.millis(10))
          }
        }).pipe(Effect.timeout(Duration.seconds(5)))

        yield* prompt.cancel(chat.id)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unix(
  "cancel finalizes interrupted bash tool output through normal truncation",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Interrupted bash truncation",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "run bash" }],
      })

      yield* llm.tool("bash", {
        command:
          'i=0; while [ "$i" -lt 4000 ]; do printf "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx %05d\\n" "$i"; i=$((i + 1)); done; printf truncation-ready; sleep 30',
        description: "Print many lines",
        timeout: 30_000,
        workdir: path.resolve(dir),
      })

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant")
          const tool = assistant ? toolPart(assistant.parts) : undefined
          if (tool?.state.status === "running" && tool.state.metadata?.output.includes("truncation-ready")) return true
        }),
        "timed out waiting for truncated shell output",
      )
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(run)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isFailure(exit)) return

      const tool = completedTool(exit.value.parts)
      if (!tool) return

      expect(tool.state.metadata.truncated).toBe(true)
      expect(typeof tool.state.metadata.outputPath).toBe("string")
      expect(tool.state.output).toMatch(/\.\.\.\d+ bytes truncated \(full output: 4001 lines, /)
      expect(tool.state.output).toMatch(/Full output saved to:\s+\S+/)
      expect(tool.state.output).not.toContain("Tool execution aborted")
    }),
  { git: true },
  30_000,
)

unixNoLLMServer(
  "cancel interrupts loop queued behind shell",
  () =>
    Effect.gen(function* () {
      const { prompt, chat } = yield* boot()

      const sh = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "sleep 30" }).pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(loop)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        const tool = completedTool(exit.value.parts)
        expect(tool?.state.output).toContain("User aborted the command")
      }

      yield* Fiber.await(sh)
    }),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "shell rejects when another shell is already running",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const a = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
          .pipe(Effect.forkChild)
        yield* waitForBusy(chat.id)

        const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        }

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(a)
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

// Abort signal propagation tests for inline tool execution

function hangUntilAborted(tool: { execute: (...args: any[]) => any }) {
  return Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const aborted = yield* Deferred.make<void>()
    const original = tool.execute
    tool.execute = (_args: any, ctx: any) => {
      ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
      if (ctx.abort.aborted) succeedVoid(aborted)
      succeedVoid(ready)
      return Effect.callback<never>(() => Effect.sync(() => succeedVoid(aborted)))
    }
    const restore = Effect.addFinalizer(() => Effect.sync(() => void (tool.execute = original)))
    return { ready, aborted, restore }
  })
}

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (text/plain)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const testFile = path.join(dir, "test.txt")
      yield* writeText(testFile, "hello world")

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${testFile}`, filename: "test.txt", mime: "text/plain" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (directory)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${dir}`, filename: "dir", mime: "application/x-directory" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

// Missing file handling

noLLMServer.instance(
  "does not fail the prompt when a file part is missing",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "does-not-exist.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "please review @does-not-exist.ts" },
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "does-not-exist.ts",
          },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")
      const hasFailure = msg.parts.some(
        (part) => part.type === "text" && part.synthetic && part.text.includes("Read tool failed to read"),
      )
      expect(hasFailure).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

noLLMServer.instance(
  "keeps stored part order stable when file resolution is async",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "still-missing.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "still-missing.ts",
          },
          { type: "text", text: "after-file" },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")

      const stored = yield* MessageV2.get({
        sessionID: session.id,
        messageID: msg.info.id,
      })
      const text = stored.parts.filter((part) => part.type === "text").map((part) => part.text)

      expect(text[0]?.startsWith("Called the Read tool with the following input:")).toBe(true)
      expect(text[1]?.includes("Read tool failed to read")).toBe(true)
      expect(text[2]).toBe("after-file")

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

// Special characters in filenames

noLLMServer.instance(
  "handles filenames with # character",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      yield* writeText(path.join(dir, "file#name.txt"), "special content\n")

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const parts = yield* prompt.resolvePromptParts("Read @file#name.txt")
      const fileParts = parts.filter((part) => part.type === "file")

      expect(fileParts.length).toBe(1)
      expect(fileParts[0].filename).toBe("file#name.txt")
      expect(fileParts[0].url).toContain("%23")

      const decodedPath = fileURLToPath(fileParts[0].url)
      expect(decodedPath).toBe(path.join(dir, "file#name.txt"))

      const message = yield* prompt.prompt({
        sessionID: session.id,
        parts,
        noReply: true,
      })
      const stored = yield* MessageV2.get({ sessionID: session.id, messageID: message.info.id })
      const textParts = stored.parts.filter((part) => part.type === "text")
      const hasContent = textParts.some((part) => part.text.includes("special content"))
      expect(hasContent).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { git: true, config: cfg },
)

// Regression: empty assistant turn loop

it.instance("does not loop empty assistant turns for a simple reply", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt regression" })

    yield* llm.text("packages/opencode/src/session/processor.ts")

    const result = yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      parts: [{ type: "text", text: "Where is SessionProcessor?" }],
    })

    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text.includes("processor.ts"))).toBe(true)

    const msgs = yield* sessions.messages({ sessionID: session.id })
    expect(msgs.filter((msg) => msg.info.role === "assistant")).toHaveLength(1)
    expect(yield* llm.calls).toBe(1)
  }),
)

it.instance(
  "records aborted errors when prompt is cancelled mid-stream",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "Prompt cancel regression" })

      yield* llm.hang

      const fiber = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "build",
          parts: [{ type: "text", text: "Cancel me" }],
        })
        .pipe(Effect.forkChild)

      yield* llm.wait(1)
      yield* prompt.cancel(session.id)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
        if (exit.value.info.role === "assistant") {
          expect(exit.value.info.error?.name).toBe("MessageAbortedError")
        }
      }

      const msgs = yield* sessions.messages({ sessionID: session.id })
      const last = msgs.findLast((msg) => msg.info.role === "assistant")
      expect(last?.info.role).toBe("assistant")
      if (last?.info.role === "assistant") {
        expect(last.info.error?.name).toBe("MessageAbortedError")
      }
    }),
  3_000,
)

// Agent variant

noLLMServer.instance(
  "applies agent variant only when using agent model",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const other = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        model: { providerID: ProviderV2.ID.make("opencode"), modelID: ModelV2.ID.make("kimi-k2.5-free") },
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })
      if (other.info.role !== "user") throw new Error("expected user message")
      expect(other.info.model.variant).toBeUndefined()

      const match = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello again" }],
      })
      if (match.info.role !== "user") throw new Error("expected user message")
      expect(match.info.model).toEqual({
        providerID: ProviderV2.ID.make("test"),
        modelID: ModelV2.ID.make("test-model"),
        variant: "xhigh",
      })
      expect(match.info.model.variant).toBe("xhigh")

      const override = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        variant: "high",
        parts: [{ type: "text", text: "hello third" }],
      })
      if (override.info.role !== "user") throw new Error("expected user message")
      expect(override.info.model.variant).toBe("high")

      yield* sessions.remove(session.id)
    }),
  {
    config: {
      ...cfg,
      provider: {
        ...cfg.provider,
        test: {
          ...cfg.provider.test,
          models: {
            "test-model": {
              ...cfg.provider.test.models["test-model"],
              variants: { xhigh: {}, high: {} },
            },
          },
        },
      },
      agent: {
        build: {
          model: "test/test-model",
          variant: "xhigh",
        },
      },
    },
  },
)

// Agent / command resolution errors

noLLMServer.instance(
  "unknown agent throws typed error",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Agent not found: "nonexistent-agent-xyz"')
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown agent error includes available agent names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain("build")
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown command throws typed error with available names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .command({
          sessionID: session.id,
          command: "nonexistent-command-xyz",
          arguments: "",
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Command not found: "nonexistent-command-xyz"')
          expect(err.data.message).toContain("init")
        }
      }
    }),
  30_000,
)

// 22 Nov (audit 13): a command that runs as a subtask starts its subagent with no "task" permission request. Over
// Remote Control (remote: true, set by the server from the tunnel's header) the request is made first, against the
// calling agent's rules with the session's after them. The sessions below carry the rules the TUI's modes push.
const subtaskCommandCfg = (url: string) => ({
  ...providerCfg(url),
  command: {
    inspect: { template: "Inspect the cache key path. $ARGUMENTS", description: "inspect the cache", agent: "general" },
  },
})

const pendingRequest = (sessionID: SessionID) =>
  pollWithTimeout(
    Effect.gen(function* () {
      const permission = yield* Permission.Service
      return (yield* permission.list()).find((item) => item.sessionID === sessionID)
    }),
    `no permission request showed up for session ${sessionID}`,
  )

const subagentStarted = (sessionID: SessionID) =>
  Effect.gen(function* () {
    const msgs = yield* MessageV2.filterCompactedEffect(sessionID)
    return msgs.some((item) => item.info.role === "assistant" && item.info.agent === "general")
  })

it.instance(
  "over Remote Control a subtask command asks the task permission in manual mode, and a rejection starts nothing",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(subtaskCommandCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const chat = yield* sessions.create({ title: "Manual", permission: PERMISSION_MODE_RULES.manual })

      const fiber = yield* prompt
        .command({ sessionID: chat.id, command: "inspect", arguments: "", remote: true })
        .pipe(Effect.forkChild)
      const request = yield* pendingRequest(chat.id)
      // the request the task tool itself makes for the model's own task call
      expect(request.permission).toBe("task")
      expect(request.patterns).toEqual(["general"])
      expect(request.always).toEqual(["*"])
      expect(request.metadata).toEqual({ description: "inspect the cache", subagent_type: "general" })
      // nothing was started while the request waits
      expect(yield* llm.calls).toBe(0)
      expect(yield* MessageV2.filterCompactedEffect(chat.id)).toHaveLength(0)

      yield* permission.reply({ requestID: request.id, reply: "reject" })
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(String(Cause.squash(exit.cause))).toContain("rejected permission")
      expect(yield* llm.calls).toBe(0)
      expect(yield* MessageV2.filterCompactedEffect(chat.id)).toHaveLength(0)
      expect((yield* permission.list()).filter((item) => item.sessionID === chat.id)).toHaveLength(0)
    }),
  15_000,
)

it.instance(
  "over Remote Control an approved task request lets the subtask command start",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(subtaskCommandCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const chat = yield* sessions.create({ title: "Manual", permission: PERMISSION_MODE_RULES.manual })
      yield* llm.hang

      const fiber = yield* prompt
        .command({ sessionID: chat.id, command: "inspect", arguments: "the eviction path", remote: true })
        .pipe(Effect.forkChild)
      const request = yield* pendingRequest(chat.id)
      expect(request.permission).toBe("task")
      expect(yield* llm.calls).toBe(0)

      yield* permission.reply({ requestID: request.id, reply: "once" })
      yield* llm.wait(1)
      expect(yield* subagentStarted(chat.id)).toBe(true)

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  15_000,
)

it.instance(
  "over Remote Control a subtask command asks nothing in auto mode",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(subtaskCommandCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const chat = yield* sessions.create({ title: "Auto", permission: PERMISSION_MODE_RULES.auto })
      yield* llm.hang

      const fiber = yield* prompt
        .command({ sessionID: chat.id, command: "inspect", arguments: "", remote: true })
        .pipe(Effect.forkChild)
      // the subagent's model call arrives with no request made on the way
      yield* llm.wait(1)
      expect((yield* permission.list()).filter((item) => item.sessionID === chat.id)).toHaveLength(0)
      expect(yield* subagentStarted(chat.id)).toBe(true)

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  15_000,
)

// 22 Nov (audit 13): an @path in the caller's arguments becomes a file part that is read with no permission
// request. Over Remote Control a file outside the project is not attached (src/session/command-mentions.ts).
it.instance(
  "over Remote Control a command attaches a mentioned file in the project, not one outside it; on the computer both",
  () => {
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "praex-a13-outside-"))
    const outside = path.join(outsideDir, "secret.txt")
    writeFileSync(outside, "outside-secret-text\n")
    return Effect.gen(function* () {
      const { llm, dir } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        command: { look: { template: "Look at $ARGUMENTS" } },
      }))
      yield* writeText(path.join(dir, "inside.txt"), "inside-project-text\n")
      const { prompt, chat } = yield* boot()
      const args = `@inside.txt and @${outside}`
      const userText = Effect.gen(function* () {
        const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
        return JSON.stringify(msgs.findLast((item) => item.info.role === "user")?.parts ?? [])
      })

      yield* llm.text("done")
      yield* prompt.command({ sessionID: chat.id, command: "look", arguments: args, remote: true })
      const remote = yield* userText
      expect(remote).toContain("inside-project-text")
      expect(remote).not.toContain("outside-secret-text")
      // the mention itself stays in the text as typed
      expect(remote).toContain("secret.txt")

      yield* llm.text("done")
      yield* prompt.command({ sessionID: chat.id, command: "look", arguments: args })
      const local = yield* userText
      expect(local).toContain("inside-project-text")
      expect(local).toContain("outside-secret-text")
    }).pipe(Effect.ensuring(Effect.sync(() => rmSync(outsideDir, { recursive: true, force: true }))))
  },
  { git: true },
  30_000,
)

// 22 Nov (audit 13): a subtask command hands its text to the task tool, which attaches every @path in it. Over Remote
// Control such a command is refused when its text names a file outside the project, and starts when the file is inside.
it.instance(
  "over Remote Control a subtask command naming a file outside the project is refused, one inside starts",
  () => {
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "praex-a13-subtask-"))
    const outside = path.join(outsideDir, "secret.txt")
    writeFileSync(outside, "outside-secret-text\n")
    return Effect.gen(function* () {
      const { llm, dir } = yield* useServerConfig(subtaskCommandCfg)
      yield* writeText(path.join(dir, "inside.txt"), "inside-project-text\n")
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Auto", permission: PERMISSION_MODE_RULES.auto })

      const exit = yield* prompt
        .command({ sessionID: chat.id, command: "inspect", arguments: `@${outside}`, remote: true })
        .pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        // a NamedError prints as its name; the text is in its data
        const refused = Cause.squash(exit.cause) as { data?: { message?: string } }
        expect(refused.data?.message).toContain("outside this project")
      }
      expect(yield* llm.calls).toBe(0)
      expect(yield* MessageV2.filterCompactedEffect(chat.id)).toHaveLength(0)

      yield* llm.hang
      const fiber = yield* prompt
        .command({ sessionID: chat.id, command: "inspect", arguments: "@inside.txt", remote: true })
        .pipe(Effect.forkChild)
      yield* llm.wait(1)
      expect(yield* subagentStarted(chat.id)).toBe(true)
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }).pipe(Effect.ensuring(Effect.sync(() => rmSync(outsideDir, { recursive: true, force: true }))))
  },
  { git: true },
  30_000,
)

it.instance(
  "on the computer a subtask command asks nothing, even in manual mode (unchanged)",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(subtaskCommandCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const chat = yield* sessions.create({ title: "Manual", permission: PERMISSION_MODE_RULES.manual })
      yield* llm.hang

      const fiber = yield* prompt
        .command({ sessionID: chat.id, command: "inspect", arguments: "" })
        .pipe(Effect.forkChild)
      yield* llm.wait(1)
      expect((yield* permission.list()).filter((item) => item.sessionID === chat.id)).toHaveLength(0)
      expect(yield* subagentStarted(chat.id)).toBe(true)

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  15_000,
)

// 25 Nov: a chat thread's tools run in its own folder (<state>/chat/<sessionID>), but the desktop app lists and
// answers permission requests and questions in the chat workspace (<state>/chat). Made from the thread's folder, the
// destructive-action guard's request never showed in the app and the tool waited forever.
unix(
  "a chat thread's question and guard request are made in the chat workspace, where the app answers them",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        const workspace = Global.Path.chat
        yield* writeConfig(workspace, providerCfg(llm.url))
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(path.join(workspace, "opencode.json"), { force: true })),
        )
        yield* Effect.gen(function* () {
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const permission = yield* Permission.Service
          const question = yield* Question.Service
          const chat = yield* sessions.create({
            title: "Chat guard",
            permission: [{ permission: "destructive", pattern: "*", action: "ask" }],
          })
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => rmSync(path.join(workspace, chat.id), { recursive: true, force: true })),
          )
          yield* prompt.prompt({
            sessionID: chat.id,
            agent: "chat",
            noReply: true,
            parts: [{ type: "text", text: "force push main" }],
          })
          yield* llm.tool("question", {
            questions: [
              {
                question: "Which branch?",
                header: "Branch",
                options: [{ label: "main", description: "The main branch" }],
              },
            ],
          })
          yield* llm.tool("bash", { command: "git push --force origin main", description: "Force push main" })
          yield* llm.text("not pushed")

          const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
          const asked = yield* pollWithTimeout(
            question.list().pipe(Effect.map((items) => items.find((item) => item.sessionID === chat.id))),
            "the question did not show up in the chat workspace",
          )
          yield* question.reply({ requestID: asked.id, answers: [["main"]] })

          const request = yield* pendingRequest(chat.id)
          expect(request.permission).toBe("bash")
          expect(request.patterns).toEqual(["git push --force origin main"])
          expect(typeof request.metadata.guard).toBe("string")
          yield* permission.reply({ requestID: request.id, reply: "reject" })
          yield* Fiber.await(fiber)

          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const parts = msgs.flatMap((msg) => msg.parts)
          const asking = parts.find((part) => part.type === "tool" && part.tool === "question")
          expect(asking?.type === "tool" && asking.state.status).toBe("completed")
          const bash = parts.find((part) => part.type === "tool" && part.tool === "bash")
          expect(bash?.type === "tool" && bash.state.status).toBe("error")
        }).pipe(provideInstanceEffect(workspace))
      }),
    ),
  30_000,
)

// 4 Dec: a mode switched while a turn runs (shift+tab in the TUI, which sends PATCH /session/:id) applies to the rest
// of that turn: to the next step, and to the next tool call of the step that is running. The loop used to keep the
// rules it loaded before the first step, so the footer said "auto mode on" and the next edit still asked, and a
// switch to manual did not ask until the next turn.
const updateRules = (sessionID: SessionID, rules: NonNullable<Session.Info["permission"]>) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const current = yield* sessions.get(sessionID)
    // what the PATCH handler does with the rules it is sent (src/server/routes/instance/httpapi/handlers/session.ts)
    yield* sessions.setPermission({ sessionID, permission: withPermissionUpdate(current.permission ?? [], rules) })
  })

const switchMode = (sessionID: SessionID, mode: keyof typeof PERMISSION_MODE_RULES) =>
  updateRules(sessionID, PERMISSION_MODE_RULES[mode])

// what a running turn does next: it stops at a permission request, or it ends without one
const askedOrEnded = (sessionID: SessionID, fiber: Fiber.Fiber<unknown, unknown>) =>
  pollWithTimeout(
    Effect.gen(function* () {
      const permission = yield* Permission.Service
      const request = (yield* permission.list()).find((item) => item.sessionID === sessionID)
      if (request) return { request }
      return fiber.pollUnsafe() ? { request: undefined } : undefined
    }),
    `the turn of session ${sessionID} neither asked nor ended`,
    "10 seconds",
  )

// One model reply with two write calls (a.txt, then b.txt). The second call is held back until `gate` opens: the
// provider hands a call over as soon as its arguments are complete, so the first runs while the reply still streams.
const twoWrites = (gate: PromiseLike<unknown>) => {
  const chunk = (delta: Record<string, unknown>, finish?: string) => ({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }],
  })
  const write = (index: number, file: string) =>
    chunk({
      tool_calls: [
        {
          index,
          id: `call_${index + 1}`,
          type: "function",
          function: { name: "write", arguments: JSON.stringify({ filePath: file, content: file }) },
        },
      ],
    })
  return raw({
    head: [chunk({ role: "assistant" }), write(0, "a.txt")],
    wait: gate,
    tail: [write(1, "b.txt"), chunk({}, "tool_calls")],
  })
}

// the tools each model call of a turn was sent
const toolLists = (bodies: Record<string, unknown>[]) =>
  bodies
    .filter((body) => Array.isArray(body.tools))
    .map((body) => (body.tools as { function?: { name?: string } }[]).map((item) => String(item.function?.name)))

it.instance(
  "4 Dec: a switch to auto while a turn runs stops the asking from the next step on",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const chat = yield* sessions.create({ title: "Manual to auto", permission: PERMISSION_MODE_RULES.manual })
      yield* user(chat.id, "write two files")
      yield* llm.tool("write", { filePath: "a.txt", content: "a" })
      yield* llm.tool("write", { filePath: "b.txt", content: "b" })
      yield* llm.text("done")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      // step 1 is judged under manual mode: the write asks
      const first = yield* pendingRequest(chat.id)
      expect(first.permission).toBe("edit")
      expect(existsSync(path.join(dir, "a.txt"))).toBe(false)

      yield* switchMode(chat.id, "auto")
      yield* permission.reply({ requestID: first.id, reply: "once" })

      // step 2 is judged under auto mode: its write runs with no request
      const next = yield* askedOrEnded(chat.id, fiber)
      if (next.request) yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
      expect(next.request).toBeUndefined()
      expect(existsSync(path.join(dir, "a.txt"))).toBe(true)
      expect(existsSync(path.join(dir, "b.txt"))).toBe(true)
      expect(yield* llm.calls).toBe(3)
    }),
  30_000,
)

it.instance(
  "4 Dec: a switch to manual while a turn runs makes the next step's tool call ask",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const chat = yield* sessions.create({ title: "Auto to manual", permission: PERMISSION_MODE_RULES.auto })
      yield* user(chat.id, "write two files")
      const gate = defer<void>()
      yield* llm.tool("write", { filePath: "a.txt", content: "a" })
      // the model's second reply is held back until the mode has been switched
      yield* llm.push(reply().wait(gate.promise).tool("write", { filePath: "b.txt", content: "b" }))
      yield* llm.text("done")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      // step 1 ran under auto mode: the file is written with no request, and the model has been called again
      yield* llm.wait(2)
      expect(existsSync(path.join(dir, "a.txt"))).toBe(true)
      expect((yield* permission.list()).filter((item) => item.sessionID === chat.id)).toHaveLength(0)

      yield* switchMode(chat.id, "manual")
      gate.resolve()

      // step 2 is judged under manual mode: its write asks, and a rejection writes nothing
      const next = yield* askedOrEnded(chat.id, fiber)
      if (next.request) yield* permission.reply({ requestID: next.request.id, reply: "reject" })
      yield* Fiber.await(fiber)
      expect(next.request?.permission).toBe("edit")
      expect(existsSync(path.join(dir, "b.txt"))).toBe(false)
    }),
  30_000,
)

it.instance(
  "4 Dec: a switch to auto between two tool calls of one step stops the asking for the second",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const chat = yield* sessions.create({ title: "To auto, one step", permission: PERMISSION_MODE_RULES.manual })
      yield* user(chat.id, "write two files")
      const gate = defer<void>()
      yield* llm.push(twoWrites(gate.promise))
      yield* llm.text("done")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      // the first call of the step is judged under manual mode: it asks
      const first = yield* pendingRequest(chat.id)
      expect(first.permission).toBe("edit")
      expect(yield* llm.calls).toBe(1)

      yield* switchMode(chat.id, "auto")
      yield* permission.reply({ requestID: first.id, reply: "once" })
      // the second call of the same reply arrives after the switch: it runs with no request
      gate.resolve()

      const next = yield* askedOrEnded(chat.id, fiber)
      if (next.request) yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
      expect(next.request).toBeUndefined()
      expect(existsSync(path.join(dir, "a.txt"))).toBe(true)
      expect(existsSync(path.join(dir, "b.txt"))).toBe(true)
      // one model call carried both tool calls, the second one closed the turn
      expect(yield* llm.calls).toBe(2)
    }),
  30_000,
)

it.instance(
  "4 Dec: a switch to manual between two tool calls of one step makes the second ask",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const chat = yield* sessions.create({ title: "To manual, one step", permission: PERMISSION_MODE_RULES.auto })
      yield* user(chat.id, "write two files")
      const gate = defer<void>()
      yield* llm.push(twoWrites(gate.promise))
      yield* llm.text("done")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      // the first call of the step is judged under auto mode: the file is written with no request
      yield* pollWithTimeout(
        Effect.sync(() => (existsSync(path.join(dir, "a.txt")) ? (true as const) : undefined)),
        "the first write of the step did not run",
      )
      expect((yield* permission.list()).filter((item) => item.sessionID === chat.id)).toHaveLength(0)
      expect(yield* llm.calls).toBe(1)

      yield* switchMode(chat.id, "manual")
      // the second call of the same reply arrives after the switch: it asks, and a rejection writes nothing
      gate.resolve()

      const next = yield* askedOrEnded(chat.id, fiber)
      if (next.request) yield* permission.reply({ requestID: next.request.id, reply: "reject" })
      yield* Fiber.await(fiber)
      expect(next.request?.permission).toBe("edit")
      expect(existsSync(path.join(dir, "b.txt"))).toBe(false)
    }),
  30_000,
)

it.instance(
  "4 Dec: a rule added while a turn runs shapes the tools the next step is sent",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const chat = yield* sessions.create({ title: "Deny mid-turn", permission: PERMISSION_MODE_RULES.manual })
      yield* user(chat.id, "write a file")
      yield* llm.tool("write", { filePath: "a.txt", content: "a" })
      yield* llm.text("done")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const first = yield* pendingRequest(chat.id)
      yield* updateRules(chat.id, [{ permission: "bash", pattern: "*", action: "deny" }])
      yield* permission.reply({ requestID: first.id, reply: "once" })
      yield* Fiber.await(fiber)

      const steps = toolLists(yield* llm.inputs)
      expect(steps).toHaveLength(2)
      expect(steps[0]).toContain("bash")
      expect(steps[0]).toContain("write")
      // the step that started after the rule was added no longer offers the denied tool
      expect(steps[1]).not.toContain("bash")
      expect(steps[1]).toContain("write")
    }),
  30_000,
)

// The prompt entry turns a tool off with a deny after the session's rules (17 Nov, audit 12). A mode switched while
// that turn runs puts the mode's rules after the deny (withPermissionUpdate), where they would win: the turn must
// still keep the tool off.
it.instance(
  "4 Dec: a tool the prompt turned off stays off for the turn when the mode is switched while it runs",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Edit off", permission: PERMISSION_MODE_RULES.auto })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        tools: { edit: false },
        parts: [{ type: "text", text: "look around" }],
      })
      const gate = defer<void>()
      yield* llm.push(reply().wait(gate.promise).tool("glob", { pattern: "*.md" }))
      yield* llm.text("done")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* switchMode(chat.id, "manual")
      gate.resolve()
      yield* Fiber.await(fiber)

      const steps = toolLists(yield* llm.inputs)
      expect(steps).toHaveLength(2)
      for (const step of steps) {
        expect(step).toContain("glob")
        expect(step).not.toContain("write")
        expect(step).not.toContain("edit")
      }
    }),
  30_000,
)

// 6 Dec: model servers reuse the work for the longest start of a request they have seen before. The per-folder part
// of the system text (model name line, working directory, date, project references) goes last, so a session in
// another folder, or on another day, shares everything before it: the per-model prompt, instructions, memory, skills.
const ENV_START = "You are powered by the model named"

// The system text of a captured request: its system messages, in order.
const systemText = (body: Record<string, unknown>) => {
  const messages = Array.isArray(body.messages) ? (body.messages as { role?: unknown; content?: unknown }[]) : []
  return messages
    .filter((msg) => msg.role === "system")
    .map((msg) =>
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("")
          : "",
    )
    .join("\n")
}

// The system texts of the model turns (a title request has no env part).
const turnSystems = (llm: TestLLMServer["Service"]) =>
  llm.inputs.pipe(Effect.map((bodies) => bodies.map(systemText).filter((text) => text.includes(ENV_START))))

// Instructions, a skill and a memory index that do not depend on the folder: the instructions file and the skill sit
// outside the project and are named by absolute path in the config; the memory index is the user's own.
const sharedContext = Effect.fn("test.sharedContext")(function* () {
  const shared = realpathSync(mkdtempSync(path.join(os.tmpdir(), "praex-cache-shared-")))
  const rules = path.join(shared, "rules.md")
  writeFileSync(rules, "# Shared rules\nKeep answers short.")
  mkdirSync(path.join(shared, "skills", "cache-order"), { recursive: true })
  writeFileSync(
    path.join(shared, "skills", "cache-order", "SKILL.md"),
    "---\nname: cache-order\ndescription: Checks the order of the system text.\n---\n# cache-order\n",
  )
  const hadMemoryDir = existsSync(Memory.dir)
  const previousIndex = existsSync(Memory.indexPath) ? readFileSync(Memory.indexPath, "utf8") : undefined
  mkdirSync(Memory.dir, { recursive: true })
  writeFileSync(Memory.indexPath, "- [Prefers short answers](short-answers.md)\n")
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (previousIndex !== undefined) writeFileSync(Memory.indexPath, previousIndex)
      else if (hadMemoryDir) rmSync(Memory.indexPath, { force: true })
      else rmSync(Memory.dir, { recursive: true, force: true })
      rmSync(shared, { recursive: true, force: true })
    }),
  )
  return {
    rules,
    config: (url: string) => ({
      ...providerCfg(url),
      instructions: [rules],
      skills: { paths: [path.join(shared, "skills")] },
    }),
  }
})

const allowAll = [{ permission: "*", pattern: "*", action: "allow" as const }]

const oneTurn = (llm: TestLLMServer["Service"], text: string, sessionID?: SessionID) =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const id = sessionID ?? (yield* sessions.create({ title: "Cache order", permission: allowAll })).id
    yield* prompt.prompt({ sessionID: id, agent: "build", noReply: true, parts: [{ type: "text", text }] })
    yield* llm.text("ok")
    yield* prompt.loop({ sessionID: id })
    return id
  })

it.instance(
  "6 Dec: the folder and date come after the instructions, memory and skills",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const { directory } = yield* TestInstance
      const shared = yield* sharedContext()
      yield* writeConfig(directory, shared.config(llm.url))
      yield* writeText(path.join(directory, "AGENTS.md"), "# Project rules\nRun the tests.")

      yield* oneTurn(llm, "hello")

      const systems = yield* turnSystems(llm)
      expect(systems).toHaveLength(1)
      const system = systems[0]
      const env = system.indexOf("<env>")
      expect(env).toBeGreaterThan(-1)
      expect(system.indexOf(ENV_START)).toBeLessThan(env)
      const parts = [
        `Instructions from: ${shared.rules}`,
        `Instructions from: ${path.join(directory, "AGENTS.md")}`,
        "<memory-index>",
        "## Available Skills",
      ]
      const placed = parts.map((part) => {
        const at = system.indexOf(part)
        return { part, found: at > -1, beforeEnvPart: at > -1 && at < system.indexOf(ENV_START) }
      })
      expect(placed).toEqual(parts.map((part) => ({ part, found: true, beforeEnvPart: true })))
    }),
  30_000,
)

it.instance(
  "6 Dec: two folders send the same system text up to the folder block",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const { directory } = yield* TestInstance
      const other = realpathSync(mkdtempSync(path.join(os.tmpdir(), "praex-cache-other-")))
      yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(other, { recursive: true, force: true })))
      const shared = yield* sharedContext()
      yield* writeConfig(directory, shared.config(llm.url))
      yield* writeConfig(other, shared.config(llm.url))

      yield* oneTurn(llm, "hello")
      yield* oneTurn(llm, "hello").pipe(provideInstanceEffect(other))

      const systems = yield* turnSystems(llm)
      expect(systems).toHaveLength(2)
      expect(systems[0]).toContain(`Working directory: ${directory}`)
      expect(systems[1]).toContain(`Working directory: ${other}`)
      const [first, second] = systems.map((text) => text.slice(0, Math.max(0, text.indexOf(ENV_START))))
      expect(first.length).toBeGreaterThan(0)
      expect(second).toBe(first)
      // the shared start holds the instructions, memory and skills, not only the per-model prompt
      expect(first).toContain(`Instructions from: ${shared.rules}`)
      expect(first).toContain("<memory-index>")
      expect(first).toContain("## Available Skills")
    }),
  30_000,
)

it.instance(
  "6 Dec: the same folder sends a byte-identical system text on the second turn",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const { directory } = yield* TestInstance
      const shared = yield* sharedContext()
      yield* writeConfig(directory, shared.config(llm.url))
      yield* writeText(path.join(directory, "AGENTS.md"), "# Project rules\nRun the tests.")

      const id = yield* oneTurn(llm, "hello one")
      yield* oneTurn(llm, "hello two", id)

      const systems = yield* turnSystems(llm)
      expect(systems).toHaveLength(2)
      expect(systems[0].length).toBeGreaterThan(0)
      expect(systems[1]).toBe(systems[0])
    }),
  30_000,
)

function reasoningProviderCfg(url: string) {
  return {
    ...providerCfg(url),
    provider: {
      test: {
        ...providerCfg(url).provider.test,
        models: {
          "test-model": {
            ...cfg.provider.test.models["test-model"],
            reasoning: true,
            interleaved: { field: "reasoning_content" as const },
          },
        },
      },
    },
  }
}

it.instance(
  "12 Dec: pure-reasoning length cutoff clears unfinished reasoning before nudging",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(reasoningProviderCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Reasoning length cutoff" })
      yield* user(chat.id, "solve layout 1")

      const chunk = (delta: Record<string, unknown>, finish?: string) => ({
        id: "chatcmpl-cut",
        object: "chat.completion.chunk",
        choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }],
      })
      yield* llm.push(
        raw({
          head: [
            chunk({ role: "assistant" }),
            chunk({ reasoning_content: "loop-thought-marker-" + "x".repeat(4_000) }),
            chunk({}, "length"),
          ],
        }),
      )
      yield* llm.text("routed cleanly")

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")

      const calls = (yield* llm.inputs).filter((body) => Array.isArray(body.tools))
      expect(calls).toHaveLength(2)
      const secondReq = JSON.stringify(calls[1].messages)
      expect(secondReq).toContain("hit the output limit before you acted")
      expect(secondReq).not.toContain("loop-thought-marker-")

      const stored = yield* sessions.messages({ sessionID: chat.id })
      const cutReasoning = stored
        .flatMap((m) => m.parts)
        .find((p): p is SessionV1.ReasoningPart => p.type === "reasoning" && p.text.includes("loop-thought-marker-"))
      expect(cutReasoning?.metadata?.compacted).toBe(true)
    }),
  30_000,
)

it.instance(
  "12 Dec: overflow triggers in-loop microcompact before lossy summary compaction",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(reasoningProviderCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Overflow microcompact" })
      const u1 = yield* user(chat.id, "EXACT_ORIGINAL_SPEC_1212: write /app/result.json")

      const a1: SessionV1.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: u1.id,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: dir, root: dir },
        tokens: { input: 20_000, output: 1_000, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: Date.now() },
        finish: "tool-calls",
      }
      yield* sessions.updateMessage(a1)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: a1.id,
        sessionID: chat.id,
        type: "reasoning",
        text: "STALE_REASON_MARKER_" + "r".repeat(120_000),
        time: { start: Date.now(), end: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: a1.id,
        sessionID: chat.id,
        type: "tool",
        callID: "call-stale-1",
        tool: "bash",
        state: {
          status: "completed",
          input: { command: "cat giant.log" },
          output: "STALE_TOOL_MARKER_" + "o".repeat(120_000),
          title: "giant log",
          metadata: {},
          time: { start: Date.now(), end: Date.now() },
        },
      })

      // Second assistant step reports tokens above usable (100k ctx - 10k out = 90k usable)
      const a2: SessionV1.Assistant = {
        ...a1,
        id: MessageID.ascending(),
        tokens: { input: 92_000, output: 1_000, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: Date.now() + 1 },
        finish: "tool-calls",
      }
      yield* sessions.updateMessage(a2)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: a2.id,
        sessionID: chat.id,
        type: "tool",
        callID: "call-recent-2",
        tool: "bash",
        state: {
          status: "completed",
          input: { command: "pytest" },
          output: "RECENT_TOOL_MARKER_OK",
          title: "pytest",
          metadata: {},
          time: { start: Date.now(), end: Date.now() },
        },
      })

      yield* llm.text("all tests pass after microcompact")
      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")

      const calls = (yield* llm.inputs).filter((body) => Array.isArray(body.tools))
      expect(calls).toHaveLength(1)
      const sent = JSON.stringify(calls[0].messages)
      expect(sent).toContain("EXACT_ORIGINAL_SPEC_1212")
      expect(sent).toContain("RECENT_TOOL_MARKER_OK")
      expect(sent).toContain("[Old tool result content cleared]")
      expect(sent).not.toContain("STALE_REASON_MARKER_")
      expect(sent).not.toContain("STALE_TOOL_MARKER_")

      const all = yield* sessions.messages({ sessionID: chat.id })
      expect(all.some((m) => m.info.role === "assistant" && m.info.summary)).toBe(false)
    }),
  30_000,
)

it.instance(
  "mid-turn user steering <system-reminder> formatting stays byte-identical across subsequent steps",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const file = path.join(dir, "steer.txt")
      yield* writeText(file, "hello steering\n")
      const chat = yield* sessions.create({
        title: "Steering KV cache",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      const gate = yield* Deferred.make<void>()
      yield* llm.hold("step1", deferredAsPromise(gate))
      yield* llm.tool("read", { filePath: file })
      yield* llm.text("all done")

      const turnA = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          model: ref,
          parts: [{ type: "text", text: "first task" }],
        })
        .pipe(Effect.forkChild)

      yield* llm.wait(1)

      const steerID = MessageID.ascending()
      const turnB = yield* prompt
        .prompt({
          sessionID: chat.id,
          messageID: steerID,
          agent: "build",
          model: ref,
          parts: [{ type: "text", text: "also check steer.txt" }],
        })
        .pipe(Effect.forkChild)

      yield* pollWithTimeout(
        sessions
          .messages({ sessionID: chat.id })
          .pipe(
            Effect.map((msgs) =>
              msgs.some((msg) => msg.info.role === "user" && msg.info.id === steerID) ? true : undefined,
            ),
          ),
        "timed out waiting for steering message to save",
      )

      yield* Deferred.succeed(gate, void 0)
      const [ea, eb] = yield* Effect.all([Fiber.await(turnA), Fiber.await(turnB)])
      expect(Exit.isSuccess(ea)).toBe(true)
      expect(Exit.isSuccess(eb)).toBe(true)

      const calls = (yield* llm.inputs).filter((body) => Array.isArray(body.tools))
      expect(calls).toHaveLength(3)
      const step2Messages = (calls[1].messages as unknown[]).map((m) => JSON.stringify(m))
      const step3Messages = (calls[2].messages as unknown[]).map((m) => JSON.stringify(m))

      // Step 2 wraps the steering message in <system-reminder>.
      expect(step2Messages.some((m) => m.includes("<system-reminder>") && m.includes("also check steer.txt"))).toBe(
        true,
      )
      // Step 3 must preserve Step 2's prefix byte-for-byte (never unwrap <system-reminder> on step N+1).
      expect(step3Messages.slice(0, step2Messages.length)).toEqual(step2Messages)

      // Stored user text in SQLite remains clean without <system-reminder> wrapper.
      const stored = yield* sessions.messages({ sessionID: chat.id })
      const steerMsg = stored.find((m) => m.info.id === steerID)
      const steerPart = steerMsg?.parts.find((p): p is SessionV1.TextPart => p.type === "text")
      expect(steerPart?.text).toBe("also check steer.txt")
      expect(steerPart?.metadata?.steering).toBe(true)
    }),
  30_000,
)

it.instance(
  "repeated provider overflow escalates to full compaction after 1 microcompact instead of silently exiting",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(reasoningProviderCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Repeated overflow escalation" })

      // Seed 3 turns of substantial history so both microcompact and full compaction plan are worthwhile.
      const u1 = yield* user(chat.id, "Turn 1: " + "a".repeat(20_000))
      const a1: SessionV1.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: u1.id,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: dir, root: dir },
        tokens: { input: 20_000, output: 1_000, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: Date.now() },
        finish: "stop",
      }
      yield* sessions.updateMessage(a1)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: a1.id,
        sessionID: chat.id,
        type: "tool",
        callID: "call-big-1",
        tool: "bash",
        state: {
          status: "completed",
          input: { command: "cat log1" },
          output: "STALE_LOG_1_" + "x".repeat(120_000),
          title: "log1",
          metadata: {},
          time: { start: Date.now(), end: Date.now() },
        },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: a1.id,
        sessionID: chat.id,
        type: "text",
        text: "Analysis 1: " + "b".repeat(20_000),
      })

      const u2 = yield* user(chat.id, "Turn 2: " + "c".repeat(20_000))
      const a2: SessionV1.Assistant = {
        ...a1,
        id: MessageID.ascending(),
        parentID: u2.id,
        tokens: { input: 40_000, output: 1_000, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: Date.now() + 1 },
      }
      yield* sessions.updateMessage(a2)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: a2.id,
        sessionID: chat.id,
        type: "tool",
        callID: "call-big-2",
        tool: "bash",
        state: {
          status: "completed",
          input: { command: "cat log2" },
          output: "STALE_LOG_2_" + "y".repeat(120_000),
          title: "log2",
          metadata: {},
          time: { start: Date.now() + 1, end: Date.now() + 1 },
        },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: a2.id,
        sessionID: chat.id,
        type: "text",
        text: "Analysis 2: " + "d".repeat(20_000),
      })

      yield* user(chat.id, "Turn 3: finish the work")

      // 1st attempt overflows -> triggers 1 microcompact
      yield* llm.error(413, { error: { message: "request entity too large" } })
      // 2nd attempt overflows again -> must escalate directly to full compaction (not exit silently!)
      yield* llm.error(413, { error: { message: "request entity too large" } })
      // 3rd call is the full compaction summary
      yield* llm.text("## Summary\nCompacted earlier turns cleanly.")
      // 4th call completes the user's turn
      yield* llm.text("Finished after full compaction.")

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      expect(result.parts.some((p) => p.type === "text" && p.text === "Finished after full compaction.")).toBe(true)

      const all = yield* sessions.messages({ sessionID: chat.id })
      expect(all.some((m) => m.info.role === "assistant" && m.info.summary === true)).toBe(true)
    }),
  30_000,
)

it.instance(
  "12-15: fresh-context blind verification spawns a read-only verify child session and exits cleanly on VERDICT: PASS",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Blind verify pass",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Create answer.txt with the exact line ok" }],
      })
      // 1: solver writes file, 2: solver claims done, 3: fresh verify child returns PASS
      yield* llm.tool("write", { filePath: "answer.txt", content: "ok\n" })
      yield* llm.text("SECRET_SOLVER_SUMMARY_SHOULD_NOT_REACH_VERIFIER")
      yield* llm.text("Checked answer.txt on disk.\n\nVERDICT: PASS")

      process.env.PRAEX_HEADLESS = "1"
      const result = yield* prompt.loop({ sessionID: session.id }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            delete process.env.PRAEX_HEADLESS
          }),
        ),
      )

      // No extra solver turn when verify passes on round 1.
      expect(yield* llm.calls).toBe(3)
      const hits = yield* llm.hits
      const verifyBody = hits[2]!.body as Record<string, any>
      const verifySerialized = JSON.stringify(verifyBody.messages ?? [])
      expect(verifySerialized).toContain("Create answer.txt with the exact line ok")
      expect(verifySerialized).toContain("answer.txt")
      expect(verifySerialized).not.toContain("SECRET_SOLVER_SUMMARY_SHOULD_NOT_REACH_VERIFIER")
      const verifyToolNames = (verifyBody.tools ?? []).map((t: any) => t.function?.name ?? t.name)
      expect(verifyToolNames).toContain("read")
      expect(verifyToolNames).toContain("bash")
      expect(verifyToolNames).not.toContain("edit")
      expect(verifyToolNames).not.toContain("write")
      expect(verifyToolNames).not.toContain("apply_patch")
      expect(verifyToolNames).not.toContain("task")
      expect(verifyToolNames).not.toContain("memory")
      expect(
        result.parts.some(
          (part) => part.type === "text" && part.text === "SECRET_SOLVER_SUMMARY_SHOULD_NOT_REACH_VERIFIER",
        ),
      ).toBe(true)
    }),
  30_000,
)

it.instance(
  "12-15: fresh-context blind verification feeds VERDICT: FAIL findings back to solver and re-verifies on round 2",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Blind verify fail then pass",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Create answer.txt with exact content fixed" }],
      })
      // 1: solver initial write, 2: solver claims done, 3: verify round 1 FAIL,
      // 4: solver fixes file, 5: solver final reply, 6: verify round 2 PASS
      yield* llm.tool("write", { filePath: "answer.txt", content: "broken\n" })
      yield* llm.text("First attempt done.")
      yield* llm.text("1. answer.txt contains 'broken', expected 'fixed'.\n\nVERDICT: FAIL")
      yield* llm.tool("write", { filePath: "answer.txt", content: "fixed\n" })
      yield* llm.text("Fixed answer.txt to contain fixed.")
      yield* llm.text("Confirmed answer.txt now contains fixed.\n\nVERDICT: PASS")

      process.env.PRAEX_HEADLESS = "1"
      const result = yield* prompt.loop({ sessionID: session.id }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            delete process.env.PRAEX_HEADLESS
          }),
        ),
      )

      expect(yield* llm.calls).toBe(6)
      const hits = yield* llm.hits
      // Solver turn 4 must see the concrete findings from verify round 1.
      const solverFixBody = JSON.stringify((hits[3]!.body as Record<string, any>).messages ?? [])
      expect(solverFixBody).toContain("answer.txt contains 'broken', expected 'fixed'")
      expect(solverFixBody).toContain("round 1/4")
      // Round 2 verify must still be blind to solver text.
      const verify2Body = JSON.stringify((hits[5]!.body as Record<string, any>).messages ?? [])
      expect(verify2Body).toContain("round 2 of 4")
      expect(verify2Body).not.toContain("Fixed answer.txt to contain fixed.")
      expect(
        result.parts.some((part) => part.type === "text" && part.text === "Fixed answer.txt to contain fixed."),
      ).toBe(true)
    }),
  30_000,
)

it.instance(
  "12-16: blind verifier forwards user image attachments and removes cache/probe files created by verifier bash commands",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service

      const tinyPng =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
      const blindSession = yield* sessions.create({
        title: "Blind verify media and cleanup",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: blindSession.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "Create clean.txt matching the attached spec drawing" },
          { type: "file", mime: "image/png", url: tinyPng, filename: "spec_drawing.png" },
        ],
      })
      yield* llm.tool("write", { filePath: "clean.txt", content: "ok\n" })
      yield* llm.text("Clean deliverable ready.")
      yield* llm.tool("bash", {
        command: "mkdir -p .pytest_cache && echo junk > .pytest_cache/data && echo tmp > probe_leftover.txt",
        description: "simulate verifier test run creating cache files",
      })
      yield* llm.text("Verified clean.txt against spec_drawing.png.\n\nVERDICT: PASS")

      process.env.PRAEX_HEADLESS = "1"
      yield* prompt.loop({ sessionID: blindSession.id }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            delete process.env.PRAEX_HEADLESS
          }),
        ),
      )
      const hits = yield* llm.hits
      const verifyPayload = JSON.stringify((hits[2]!.body as Record<string, any>).messages ?? [])
      expect(verifyPayload).toContain("image/png")
      expect(verifyPayload).toContain("spec_drawing.png")
      expect(existsSync(path.join(dir, "clean.txt"))).toBe(true)
      expect(existsSync(path.join(dir, ".pytest_cache"))).toBe(false)
      expect(existsSync(path.join(dir, "probe_leftover.txt"))).toBe(false)
    }),
  30_000,
)

// 12-17: on ab20 the blind verifier said FAIL on 6 of 39 finished trials while about 23 were wrong at first
// finish. Three changes: another model can judge the work (agent.verify.model), the verifier's requirement
// ledger decides with its verdict, and a long run that writes nothing gets one push to write a first version.
function judgeCfg(verifyModel: string) {
  return (url: string) => {
    const base = providerCfg(url)
    return {
      ...base,
      provider: {
        ...base.provider,
        test: {
          ...base.provider.test,
          models: {
            ...base.provider.test.models,
            "judge-model": { ...base.provider.test.models["test-model"], id: "judge-model", name: "Judge Model" },
          },
        },
      },
      agent: { verify: { model: verifyModel } },
    }
  }
}

const headlessLoop = (prompt: SessionPrompt.Interface, sessionID: SessionID) => {
  process.env.PRAEX_HEADLESS = "1"
  return prompt.loop({ sessionID }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        delete process.env.PRAEX_HEADLESS
      }),
    ),
  )
}

const requestText = (hit: { body: unknown }) => JSON.stringify((hit.body as Record<string, any>).messages ?? [])
const requestModel = (hit: { body: unknown }) => (hit.body as Record<string, any>).model

it.instance(
  "12-17: agent.verify.model makes a different model judge the solver's work",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(judgeCfg("test/judge-model"))
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Cross-model verify",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Create answer.txt with the exact line ok" }],
      })
      yield* llm.tool("write", { filePath: "answer.txt", content: "ok\n" })
      yield* llm.text("Done.")
      yield* llm.text("R1 | answer.txt holds the line ok | read answer.txt -> ok | VERIFIED\n\nVERDICT: PASS")

      yield* headlessLoop(prompt, session.id)

      expect(yield* llm.calls).toBe(3)
      const hits = yield* llm.hits
      expect(requestModel(hits[0]!)).toBe("test-model")
      expect(requestModel(hits[1]!)).toBe("test-model")
      expect(requestModel(hits[2]!)).toBe("judge-model")
      expect(requestText(hits[2]!)).toContain("Independent verification pass (round 1 of 4)")
    }),
  30_000,
)

it.instance(
  "12-17: a verify model that cannot be used falls back to the solver's model instead of skipping verification",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(judgeCfg("test/model-that-does-not-exist"))
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Verify model fallback",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Create answer.txt with exact content fixed" }],
      })
      // The verifier still runs (on the solver's model) and its FAIL still reaches the solver.
      yield* llm.tool("write", { filePath: "answer.txt", content: "broken\n" })
      yield* llm.text("First attempt done.")
      yield* llm.text("1. answer.txt contains 'broken', expected 'fixed'.\n\nVERDICT: FAIL")
      yield* llm.tool("write", { filePath: "answer.txt", content: "fixed\n" })
      yield* llm.text("Fixed.")
      yield* llm.text("Confirmed.\n\nVERDICT: PASS")

      yield* headlessLoop(prompt, session.id)

      expect(yield* llm.calls).toBe(6)
      const hits = yield* llm.hits
      expect(hits.map(requestModel)).toEqual(Array(6).fill("test-model"))
      expect(requestText(hits[2]!)).toContain("Independent verification pass (round 1 of 4)")
      expect(requestText(hits[3]!)).toContain("answer.txt contains 'broken', expected 'fixed'")
    }),
  30_000,
)

it.instance(
  "12-17: a PASS with a requirement the verifier could not check goes back to the solver to prove",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Verify prove",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Create answer.txt with the line ok; reading it must take under 1 s" }],
      })
      yield* llm.tool("write", { filePath: "answer.txt", content: "ok\n" })
      yield* llm.text("Done.")
      yield* llm.text(
        [
          "REQUIREMENTS:",
          "R1 | answer.txt holds the line ok | read answer.txt -> ok | VERIFIED",
          "R2 | reading takes under 1 s | no timer in this sandbox | UNVERIFIED",
          "",
          "VERDICT: PASS",
        ].join("\n"),
      )
      yield* llm.text("Timed the read twice: 0.01 s both times.")
      yield* llm.text(
        "R1 | answer.txt holds the line ok | read it | VERIFIED\nR2 | reading takes under 1 s | timed 0.01 s twice | VERIFIED\n\nVERDICT: PASS",
      )

      const result = yield* headlessLoop(prompt, session.id)

      expect(yield* llm.calls).toBe(5)
      const hits = yield* llm.hits
      const proveBody = requestText(hits[3]!)
      expect(proveBody).toContain("could not confirm the requirements below")
      expect(proveBody).toContain("R2: reading takes under 1 s")
      expect(proveBody).toContain("no timer in this sandbox")
      // Only the open requirement is sent back, and the verified one is left alone.
      expect(proveBody).not.toContain("R1: answer.txt holds the line ok")
      expect(requestText(hits[4]!)).toContain("round 2 of 4")
      expect(
        result.parts.some((part) => part.type === "text" && part.text === "Timed the read twice: 0.01 s both times."),
      ).toBe(true)
    }),
  30_000,
)

it.instance(
  "12-19: defects keep going back to the solver past round 2, up to four rounds",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Verify four rounds",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Create answer.txt with exact content fixed" }],
      })
      // Three rounds each find a defect, the fourth passes: 4 x (solver writes, solver replies, verifier).
      yield* llm.tool("write", { filePath: "answer.txt", content: "broken\n" })
      yield* llm.text("First attempt done.")
      yield* llm.text("1. answer.txt contains 'broken', expected 'fixed'.\n\nVERDICT: FAIL")
      yield* llm.tool("write", { filePath: "answer.txt", content: "fixd\n" })
      yield* llm.text("Second attempt done.")
      yield* llm.text("1. answer.txt contains 'fixd', expected 'fixed'.\n\nVERDICT: FAIL")
      yield* llm.tool("write", { filePath: "answer.txt", content: "Fixed\n" })
      yield* llm.text("Third attempt done.")
      yield* llm.text("1. answer.txt contains 'Fixed', expected 'fixed'.\n\nVERDICT: FAIL")
      yield* llm.tool("write", { filePath: "answer.txt", content: "fixed\n" })
      yield* llm.text("Fourth attempt done.")
      yield* llm.text("Confirmed answer.txt now contains fixed.\n\nVERDICT: PASS")

      const result = yield* headlessLoop(prompt, session.id)

      expect(yield* llm.calls).toBe(12)
      const hits = yield* llm.hits
      expect(requestText(hits[8]!)).toContain("Independent verification pass (round 3 of 4)")
      // The solver sees the third round's finding and is told that another pass follows.
      const thirdFix = requestText(hits[9]!)
      expect(thirdFix).toContain("answer.txt contains 'Fixed', expected 'fixed'")
      expect(thirdFix).toContain("round 3/4")
      expect(thirdFix).toContain("another independent verification pass will run")
      expect(requestText(hits[11]!)).toContain("Independent verification pass (round 4 of 4)")
      expect(result.parts.some((part) => part.type === "text" && part.text === "Fourth attempt done.")).toBe(true)
    }),
  30_000,
)

it.instance(
  "12-19: proof is asked for once; a second reply that still cannot confirm ends the turn",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Verify prove once",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Create answer.txt with the line ok; it must match the reference set we hold" }],
      })
      const cannotConfirm = [
        "REQUIREMENTS:",
        "R1 | answer.txt holds the line ok | read answer.txt -> ok | VERIFIED",
        "R2 | matches the reference set | the reference set is not in the workspace | UNVERIFIED",
        "",
        "VERDICT: PASS",
      ].join("\n")
      yield* llm.tool("write", { filePath: "answer.txt", content: "ok\n" })
      yield* llm.text("Done.")
      yield* llm.text(cannotConfirm)
      yield* llm.text("The reference set is not here, so it cannot be shown from this workspace.")
      yield* llm.text(cannotConfirm)

      const result = yield* headlessLoop(prompt, session.id)

      // Solver twice, verifier, solver's answer to the request for proof, verifier: then the turn ends.
      expect(yield* llm.calls).toBe(5)
      const hits = yield* llm.hits
      expect(requestText(hits[3]!)).toContain("could not confirm the requirements below")
      expect(
        result.parts.some(
          (part) =>
            part.type === "text" &&
            part.text === "The reference set is not here, so it cannot be shown from this workspace.",
        ),
      ).toBe(true)
    }),
  30_000,
)

it.instance(
  "12-17: a PASS over a requirement the verifier itself marked DEFECT is treated as a failure",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Verify contradiction",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Create answer.txt with exact content fixed" }],
      })
      yield* llm.tool("write", { filePath: "answer.txt", content: "broken\n" })
      yield* llm.text("First attempt done.")
      yield* llm.text("R1 | answer.txt holds fixed | read answer.txt -> broken | DEFECT\n\nMostly fine.\n\nVERDICT: PASS")
      yield* llm.tool("write", { filePath: "answer.txt", content: "fixed\n" })
      yield* llm.text("Fixed.")
      yield* llm.text("R1 | answer.txt holds fixed | read answer.txt -> fixed | VERIFIED\n\nVERDICT: PASS")

      yield* headlessLoop(prompt, session.id)

      expect(yield* llm.calls).toBe(6)
      const hits = yield* llm.hits
      const fixBody = requestText(hits[3]!)
      expect(fixBody).toContain("requirement ledger lists these defects")
      expect(fixBody).toContain("R1: answer.txt holds fixed")
    }),
  30_000,
)

const STALL_PUSH = "tool calls in a row without changing any file"

it.instance(
  "12-17: a headless run that makes 40 tool calls and writes nothing gets one push to write a first version",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Stall push",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Write cracker.py that recovers the key" }],
      })
      for (let i = 0; i < 40; i++) yield* llm.tool("glob", { pattern: `probe-${i}-*.txt` })
      yield* llm.tool("write", { filePath: "cracker.py", content: "print('key')\n" })
      yield* llm.text("Wrote cracker.py.")
      yield* llm.text("R1 | cracker.py exists | read it | VERIFIED\n\nVERDICT: PASS")

      yield* headlessLoop(prompt, session.id)

      expect(yield* llm.calls).toBe(43)
      const hits = yield* llm.hits
      // Request 40 follows 39 calls: too early. Request 41 follows the 40th call and carries the push.
      expect(requestText(hits[39]!)).not.toContain(STALL_PUSH)
      expect(requestText(hits[40]!)).toContain(`You have made 40 ${STALL_PUSH}`)
      // One push per window: the write right after it resets the streak and nothing more is added.
      const all = yield* sessions.messages({ sessionID: session.id })
      const pushes = all.flatMap((m) => m.parts).filter((p) => p.type === "text" && p.text.includes(STALL_PUSH))
      expect(pushes.length).toBe(1)
    }),
  60_000,
)

unix(
  "12-17: no stall push when the run wrote its files through the shell, or when someone is watching",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const shell = yield* sessions.create({
        title: "Stall: shell writes",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: shell.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Write made.txt" }],
      })
      for (let i = 0; i < 20; i++) yield* llm.tool("glob", { pattern: `probe-${i}-*.txt` })
      yield* llm.tool("bash", { command: "echo made > made.txt", description: "write made.txt" })
      for (let i = 20; i < 41; i++) yield* llm.tool("glob", { pattern: `probe-${i}-*.txt` })
      yield* llm.text("made.txt is written.")
      yield* llm.text("R1 | made.txt exists | read it | VERIFIED\n\nVERDICT: PASS")
      yield* headlessLoop(prompt, shell.id)
      const shellMsgs = yield* sessions.messages({ sessionID: shell.id })
      expect(shellMsgs.flatMap((m) => m.parts).some((p) => p.type === "text" && p.text.includes(STALL_PUSH))).toBe(
        false,
      )

      // Not headless: a person is at the keyboard and can steer.
      const watched = yield* sessions.create({
        title: "Stall: watched",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: watched.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Where is the key derived?" }],
      })
      for (let i = 0; i < 41; i++) yield* llm.tool("glob", { pattern: `watch-${i}-*.txt` })
      yield* llm.text("It is derived in kdf.py.")
      yield* prompt.loop({ sessionID: watched.id })
      const watchedMsgs = yield* sessions.messages({ sessionID: watched.id })
      expect(watchedMsgs.flatMap((m) => m.parts).some((p) => p.type === "text" && p.text.includes(STALL_PUSH))).toBe(
        false,
      )
    }),
  90_000,
)

it.instance(
  "12-17: the verifier is told which changes were the user's before the turn, and the solver is told to keep them",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      // The user's own uncommitted work, in the checkout before the run starts.
      yield* writeText(path.join(dir, "notes.md"), "# Notes\n\n- my own edit\n")
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Verify keeps user work",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Create answer.txt with exact content fixed" }],
      })
      yield* llm.tool("write", { filePath: "answer.txt", content: "broken\n" })
      yield* llm.text("First attempt done.")
      yield* llm.text("R1 | workspace is clean | notes.md is modified | DEFECT\n\nVERDICT: FAIL\n1. notes.md is modified.")
      yield* llm.text("notes.md was the user's own change before this turn; left as it is.")
      yield* llm.text("R1 | answer.txt holds fixed | read it | VERIFIED\n\nVERDICT: PASS")

      yield* headlessLoop(prompt, session.id)

      expect(yield* llm.calls).toBe(5)
      const hits = yield* llm.hits
      const verifyBody = requestText(hits[2]!)
      expect(verifyBody).toContain("Already changed before this turn began")
      expect(verifyBody).toContain("- notes.md")
      // answer.txt was written by this turn: it is not on the user's list.
      expect(verifyBody).not.toContain("- answer.txt\\n- notes.md")
      expect(verifyBody).not.toMatch(/Already changed before this turn began[^#]*- answer\.txt/)
      expect(requestText(hits[3]!)).toContain("never revert, discard or overwrite them")
      const fs = yield* FSUtil.Service
      expect(yield* fs.readFileString(path.join(dir, "notes.md"))).toBe("# Notes\n\n- my own edit\n")
    }),
  { git: true },
  30_000,
)
