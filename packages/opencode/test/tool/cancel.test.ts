// 6 Dec: the cancel tool (src/tool/cancel.ts, upstream #68207 ported). It stops background subagents and background
// commands, and only those the calling session started.
import { afterEach, describe, expect } from "bun:test"
import os from "os"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { Agent } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Config } from "@/config/config"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Session } from "@/session/session"
import type { SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"

import { TaskTool, type TaskPromptOps } from "../../src/tool/task"
import { Truncate } from "@/tool/truncate"
import { ToolRegistry } from "@/tool/registry"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { CancelTool } from "../../src/tool/cancel"
import * as Background from "../../src/tool/shell/background"

afterEach(async () => {
  await disposeAllInstances()
})

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

const layer = (flags: Partial<RuntimeFlags.Info> = {}) =>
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
    RuntimeFlags.layer(flags),
  ).pipe(Layer.provide(Ripgrep.defaultLayer))

const background = testEffect(layer({ experimentalBackgroundSubagents: true }))

const seed = Effect.fn("CancelTest.seed")(function* (title = "Pinned") {
  const session = yield* Session.Service
  const chat = yield* session.create({ title })
  const user = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: chat.id,
    agent: "build",
    model: ref,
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
    modelID: ref.modelID,
    providerID: ref.providerID,
    variant: "xhigh",
    time: { created: Date.now() },
  }
  yield* session.updateMessage(assistant)
  return { chat, assistant }
})

function stubOps(opts?: { onPrompt?: (input: SessionPrompt.PromptInput) => void; text?: string }): TaskPromptOps {
  return {
    cancel: () => Effect.void,
    resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
    prompt: (input) =>
      Effect.sync(() => {
        opts?.onPrompt?.(input)
        return reply(input, opts?.text ?? "done")
      }),
  }
}

function reply(input: SessionPrompt.PromptInput, text: string): SessionV1.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      role: "assistant",
      parentID: input.messageID ?? MessageID.ascending(),
      sessionID: input.sessionID,
      mode: input.agent ?? "general",
      agent: input.agent ?? "general",
      cost: 0,
      path: { cwd: "/tmp", root: "/tmp" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: input.model?.modelID ?? ref.modelID,
      providerID: input.model?.providerID ?? ref.providerID,
      time: { created: Date.now() },
      finish: "stop",
    },
    parts: [
      {
        id: PartID.ascending(),
        messageID: id,
        sessionID: input.sessionID,
        type: "text",
        text,
      },
    ],
  }
}

const ctxFor = (sessionID: SessionID, messageID: MessageID, promptOps?: TaskPromptOps) => ({
  sessionID,
  messageID,
  agent: "build",
  abort: new AbortController().signal,
  extra: promptOps ? { promptOps } : {},
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
})

// a subagent that runs until stopped; records cancels and every prompt sent to the parent
function heldOps(parent: SessionID) {
  const cancelled: string[] = []
  const toParent: SessionPrompt.PromptInput[] = []
  const ops: TaskPromptOps = {
    ...stubOps(),
    cancel: (id) => Effect.sync(() => void cancelled.push(id)),
    prompt: (input) => {
      if (input.sessionID === parent) {
        toParent.push(input)
        return Effect.succeed(reply(input, "noted"))
      }
      return Effect.never
    },
  }
  return { ops, cancelled, toParent }
}

const startBackground = Effect.fn("CancelTest.start")(function* (ctx: ReturnType<typeof ctxFor>) {
  const def = yield* (yield* TaskTool).init()
  const started = yield* def.execute(
    { description: "long look", prompt: "look at everything", subagent_type: "general", background: true },
    ctx,
  )
  return started.metadata.sessionId as string
})

const cancel = Effect.fn("CancelTest.cancel")(function* (ids: string[], ctx: ReturnType<typeof ctxFor>) {
  const def = yield* (yield* CancelTool).init()
  return yield* def.execute({ ids }, ctx)
})

describe("tool.cancel", () => {
  background.instance("stops a background subagent this session started, and no result reaches the parent", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const held = heldOps(chat.id)
      const ctx = ctxFor(chat.id, assistant.id, held.ops)
      const id = yield* startBackground(ctx)
      expect((yield* jobs.get(id))?.status).toBe("running")

      const result = yield* cancel([id], ctx)
      expect(result.output).toBe(`Cancelled ${id}.`)
      expect(result.metadata.results).toEqual([{ id, outcome: "cancelled" }])
      expect((yield* jobs.get(id))?.status).toBe("cancelled")
      // the job's interrupt stops the child session's own run (and its tree)
      expect(held.cancelled).toContain(id)

      yield* Effect.sleep("100 millis")
      expect(held.toParent).toEqual([])

      // asking again: the line says so, nothing else happens
      expect((yield* cancel([id], ctx)).output).toBe(`${id} was already cancelled.`)
    }),
  )

  background.instance("another session's subagent is not found and keeps running", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const owner = yield* seed("Owner")
      const other = yield* seed("Other")
      const held = heldOps(owner.chat.id)
      const id = yield* startBackground(ctxFor(owner.chat.id, owner.assistant.id, held.ops))

      const result = yield* cancel([id], ctxFor(other.chat.id, other.assistant.id))
      expect(result.output).toBe(`No running background work with id ${id}.`)
      expect((yield* jobs.get(id))?.status).toBe("running")
      expect(held.cancelled).toEqual([])

      yield* jobs.cancel(id)
    }),
  )

  background.instance("a finished subagent, an unknown id and repeats, one line per distinct id in order", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const ctx = ctxFor(chat.id, assistant.id, stubOps({ text: "all done" }))
      const id = yield* startBackground(ctx)
      expect((yield* jobs.wait({ id, timeout: 1_000 })).info?.status).toBe("completed")

      const result = yield* cancel([id, "ses_nope", ` ${id} `, ""], ctx)
      expect(result.output).toBe(
        [`${id} had already finished.`, "No running background work with id ses_nope."].join("\n"),
      )
      expect(result.title).toBe("Cancelled 0")
      expect((yield* cancel([], ctx)).output).toBe("Give at least one id to cancel.")
    }),
  )
})

describe.if(process.platform !== "win32")("tool.cancel: background commands", () => {
  background.instance("stops only the calling session's command, and its exit is marked stopped", () =>
    Effect.gen(function* () {
      const owner = yield* seed("Owner")
      const other = yield* seed("Other")
      let exit: Background.Exit | undefined
      const started = Background.start({
        shell: "/bin/sh",
        command: "sleep 30",
        cwd: os.tmpdir(),
        env: process.env,
        owner: owner.chat.id,
        onExit: (e) => (exit = e),
      })
      const pid = String(started.pid)

      const denied = yield* cancel([pid], ctxFor(other.chat.id, other.assistant.id))
      expect(denied.output).toBe(`No running background work with id ${pid}.`)
      expect(Background.stop(started.pid, other.chat.id)).toBe(false)
      expect(exit).toBeUndefined()

      const result = yield* cancel([`pid ${pid}`], ctxFor(owner.chat.id, owner.assistant.id))
      expect(result.output).toBe(`Cancelled pid ${pid}.`)
      for (let i = 0; i < 100 && !exit; i++) yield* Effect.sleep("20 millis")
      expect(exit?.stopped).toBe(true)
      expect(exit?.signal).toBe("SIGTERM")
      // gone: a second stop finds nothing
      expect((yield* cancel([pid], ctxFor(owner.chat.id, owner.assistant.id))).output).toBe(
        `No running background work with id ${pid}.`,
      )
    }),
  )
})
