import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import path from "path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import os from "os"
import { SessionID, MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import { SessionTitle } from "./title"
import { SessionRevert } from "./revert"
import { Session } from "./session"
import { Agent } from "../agent/agent"
import { Provider } from "@/provider/provider"

import { type Tool as AITool, tool, jsonSchema } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { SessionCompaction } from "./compaction"
import { overheadHint } from "./overflow"
import { TuiEvent } from "@/server/tui-event"
import { SystemPrompt } from "./system"
import { Instruction } from "./instruction"
import { Memory } from "./memory"
import { Plugin } from "../plugin"
import MAX_STEPS from "../session/prompt/max-steps.txt"
import {
  MAX_NUDGES,
  NUDGE_TEXT,
  dryToolCalls,
  isHeadless,
  nudgeReason,
  shouldPushStall,
  shouldVerifyBeforeFinish,
  stallText,
} from "./nudge"
import * as BlindVerify from "./blind-verify"
import { deriveSubagentSessionPermission } from "../agent/subagent-permissions"
import { DoneCheck } from "./done-check"
import { Advisor } from "./advisor"
import { Sandbox } from "@/tool/sandbox"
import { ToolRegistry } from "@/tool/registry"
import { MCP } from "../mcp"
import { LSP } from "@/lsp/lsp"
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Stream from "effect/Stream"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigMarkdown } from "@/config/markdown"
import { planCommandTemplate } from "./command-template"
import { REMOTE_SUBTASK_FILE_REFUSED, remoteCommandParts } from "./command-mentions"
import { SessionSummary } from "./summary"
import { NamedError } from "@opencode-ai/core/util/error"
import { SessionProcessor } from "./processor"
import { Tool } from "@/tool/tool"
import { Permission } from "@/permission"
import { SessionStatus } from "./status"
import { LLM } from "./llm"
import { Shell } from "@opencode-ai/core/shell"
import { ShellID } from "@/tool/shell/id"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Truncate } from "@/tool/truncate"
import { Image } from "@/image/image"
import { decodeDataUrl } from "@/util/data-url"
import { Process } from "@/util/process"
import { Cause, Effect, Exit, Latch, Layer, Option, Scope, Context, Schema, Types } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import { SessionRunState } from "./run-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@opencode-ai/core/database/database"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { AgentAttachment, FileAttachment, Prompt, Source } from "@opencode-ai/core/session/prompt"
import * as DateTime from "effect/DateTime"
import { eq } from "drizzle-orm"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionReminders } from "./reminders"
import { SessionTools } from "./tools"
import { InstanceRef } from "@/effect/instance-ref"
import { LLMEvent } from "@opencode-ai/llm"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

const decodeMessageInfo = Schema.decodeUnknownExit(SessionV1.Info)
const decodeMessagePart = Schema.decodeUnknownExit(SessionV1.Part)

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

function isOrphanedInterruptedTool(part: SessionV1.ToolPart) {
  // cleanup() marks abandoned tool_use blocks this way after retries/aborts.
  // They are not pending work and must not trigger an assistant-prefill request.
  return part.state.status === "error" && part.state.metadata?.interrupted === true
}

export interface Interface {
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, Image.Error>
  readonly loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts>
  readonly shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError>
  readonly command: (input: CommandInput & CommandOrigin) => Effect.Effect<SessionV1.WithParts, Image.Error>
  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPrompt") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const status = yield* SessionStatus.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const fsys = yield* FSUtil.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    const truncate = yield* Truncate.Service
    const image = yield* Image.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const state = yield* SessionRunState.Service
    const revert = yield* SessionRevert.Service
    const summary = yield* SessionSummary.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const events = yield* EventV2Bridge.Service
    // Sessions already told that their fixed prompt crowds the window (one hint per session).
    const hinted = new Set<SessionID>()
    const contextHint = Effect.fn("SessionPrompt.contextHint")(function* (input: {
      sessionID: SessionID
      overhead: number
      context: number
      modelName: string
    }) {
      if (hinted.has(input.sessionID)) return
      hinted.add(input.sessionID)
      yield* Effect.logInfo("skipping auto-compaction: fixed prompt fills the context", {
        "session.id": input.sessionID,
        overhead: input.overhead,
        context: input.context,
      })
      yield* events
        .publish(TuiEvent.ToastShow, {
          message: overheadHint(input),
          variant: "warning",
          duration: 10_000,
        })
        .pipe(Effect.ignore)
    })
    const flags = yield* RuntimeFlags.Service
    const database = yield* Database.Service
    const { db } = database
    const ops = Effect.fn("SessionPrompt.ops")(function* () {
      return {
        cancel: (sessionID: SessionID) => cancel(sessionID),
        resolvePromptParts: (template: string) => resolvePromptParts(template),
        prompt: (input: PromptInput) => prompt(input).pipe(Effect.catch(Effect.die)),
        advise: (input: Parameters<NonNullable<TaskPromptOps["advise"]>>[0]) => advise(input),
      } satisfies TaskPromptOps
    })

    const advise = Effect.fn("SessionPrompt.advise")(function* (
      input: Parameters<NonNullable<TaskPromptOps["advise"]>>[0],
    ) {
      const name = (yield* config.get()).advisor
      const ask = Effect.gen(function* () {
        const picked = Advisor.parseModel(name)
        const user = input.messages.findLast((m) => m.info.role === "user")?.info
        if (!picked || user?.role !== "user") return yield* Effect.fail(new Error("no advisor model is set"))
        const model = yield* provider.getModel(
          ProviderV2.ID.make(picked.providerID),
          ModelV2.ID.make(picked.modelID),
        )
        let text = ""
        let cost = 0
        const tokens = { input: 0, output: 0 }
        yield* llm
          .stream({
            agent: Advisor.AGENT,
            // the turn's own system text and effort level are for the model that does the work
            user: { ...user, system: undefined, model: { providerID: model.providerID, modelID: model.id } },
            system: [],
            tools: {},
            model,
            sessionID: input.sessionID,
            retries: 1,
            messages: [
              {
                role: "user",
                content: Advisor.request({
                  messages: input.messages,
                  question: input.question,
                  contextTokens: model.limit.context,
                }),
              },
            ],
          })
          .pipe(
            Stream.runForEach((event) =>
              Effect.suspend(() => {
                if (LLMEvent.is.textDelta(event)) text += event.text
                if (LLMEvent.is.providerError(event)) return Effect.fail(new Error(event.message))
                if (LLMEvent.is.stepFinish(event) && event.usage) {
                  const usage = Session.getUsage({ model, usage: event.usage, metadata: event.providerMetadata })
                  cost += usage.cost
                  tokens.input += usage.tokens.input + usage.tokens.cache.read + usage.tokens.cache.write
                  tokens.output += usage.tokens.output + usage.tokens.reasoning
                }
                return Effect.void
              }),
            ),
          )
        const answer = text.replace(/<think>[\s\S]*?<\/think>\s*/g, "").trim()
        if (!answer) return yield* Effect.fail(new Error("it gave no answer"))
        return { text: answer, model: name, cost, tokens }
      })
      const stopped = Effect.callback<never, Error>((resume) => {
        const stop = () => resume(Effect.fail(new Error("the request was stopped")))
        if (input.abort.aborted) return stop()
        input.abort.addEventListener("abort", stop, { once: true })
        return Effect.sync(() => input.abort.removeEventListener("abort", stop))
      })
      return yield* ask.pipe(
        Effect.timeout(Advisor.TIMEOUT_MS),
        Effect.raceFirst(stopped),
        // advice is a help, not a step of the task: without it the model goes on
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause)
          const reason = error instanceof Error ? error.message : String(error)
          return Effect.logWarning("advisor failed", { model: name, error: reason }).pipe(
            Effect.as({ text: `No advice this time (${reason}). Go on without it.`, model: name }),
          )
        }),
      )
    })

    const cancel = Effect.fn("SessionPrompt.cancel")(function* (sessionID: SessionID) {
      yield* Effect.logInfo("cancel", { "session.id": sessionID })
      yield* state.cancel(sessionID)
    })

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const files = ConfigMarkdown.files(template)
      const seen = new Set<string>()
      yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (match) {
          const name = match[1]
          if (!name) return
          if (seen.has(name)) return
          seen.add(name)

          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            const found = yield* agents.get(name)
            if (found) parts.push({ type: "agent", name: found.name })
            return
          }
          const stat = info.value
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
          })
        }),
        { concurrency: "unbounded", discard: true },
      )
      return parts
    })

    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: SessionV1.WithParts[]
      providerID: ProviderV2.ID
      modelID: ModelV2.ID
    }) {
      if (input.session.parentID) return
      if (!Session.isDefaultTitle(input.session.title)) return

      const real = (m: SessionV1.WithParts) =>
        m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)
      const asked = input.history.flatMap((m, index) => (real(m) ? [{ m, index }] : []))
      // A message with a file or a subtask in it is a request, whatever its words are.
      const picked = SessionTitle.pick(
        asked.map(({ m }) =>
          m.parts.some((p) => p.type !== "text")
            ? ""
            : m.parts.flatMap((p) => (p.type === "text" && !p.synthetic ? [p.text] : [])).join(" "),
        ),
      )
      if (picked === undefined) return
      const idx = asked[picked]!.index

      const context = input.history.slice(0, idx + 1)
      const firstUser = context[idx]
      if (!firstUser || firstUser.info.role !== "user") return
      const firstInfo = firstUser.info

      const subtasks = firstUser.parts.filter((p): p is SessionV1.SubtaskPart => p.type === "subtask")
      const onlySubtasks = subtasks.length > 0 && firstUser.parts.every((p) => p.type === "subtask")

      const ag = yield* agents.get("title")
      if (!ag) return
      const mdl = ag.model
        ? yield* provider.getModel(ag.model.providerID, ag.model.modelID)
        : ((yield* provider.getSmallModel(input.providerID)) ??
          (yield* provider.getModel(input.providerID, input.modelID)))
      const msgs = onlySubtasks
        ? [{ role: "user" as const, content: subtasks.map((p) => p.prompt).join("\n") }]
        : yield* MessageV2.toModelMessagesEffect(context, mdl)
      const text = yield* llm
        .stream({
          agent: ag,
          user: firstInfo,
          system: [],
          small: true,
          tools: {},
          model: mdl,
          sessionID: input.session.id,
          retries: 2,
          messages: [
            { role: "user", content: "Generate a title for this conversation:\n" },
            ...msgs,
            // 10-22: the request last, so a small model titles the message above instead of answering it
            {
              role: "user",
              content: "Reply with the title only: a few words for what the message above asks. Do not answer it.",
            },
          ],
        })
        .pipe(
          Stream.filter(LLMEvent.is.textDelta),
          Stream.map((e) => e.text),
          Stream.mkString,
          // 26 Dec: a title model that cannot be reached left "New session - <date>" for good; the request names it then.
          Effect.catchCause((cause) =>
            Effect.logWarning("title model failed, using the request", { error: Cause.squash(cause) }).pipe(Effect.as("")),
          ),
        )
      const cleaned = text
        .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
        .split("\n")
        .map((line) =>
          line
            .trim()
            // titles are plain text: drop markdown a small model adds ("### `let` vs `const`")
            .replace(/^(?:#{1,6}\s+|[-*>]\s+)/, "")
            .replace(/(\*\*|__|`)/g, "")
            .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
            .trim(),
        )
        .find((line) => line.length > 0)
      const request = firstUser.parts.flatMap((p) => (p.type === "text" && !p.synthetic ? [p.text] : [])).join(" ")
      const named = !cleaned || SessionTitle.answered(cleaned, request) ? SessionTitle.fromRequest(request) : cleaned
      if (!named) return
      const t = named.length > 100 ? named.substring(0, 97) + "..." : named
      yield* sessions
        .setTitle({ sessionID: input.session.id, title: t })
        .pipe(Effect.catchCause((cause) => Effect.logError("failed to generate title", { error: Cause.squash(cause) })))
    })

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: SessionV1.SubtaskPart
      model: Provider.Model
      lastUser: SessionV1.User
      sessionID: SessionID
      session: Session.Info
      msgs: SessionV1.WithParts[]
    }) {
      const { task, model, lastUser, sessionID, session, msgs } = input
      const ctx = yield* InstanceState.context
      const promptOps = yield* ops()
      const { task: taskTool } = yield* registry.named()
      const taskModel = task.model ? yield* getModel(task.model.providerID, task.model.modelID, sessionID) : model
      const assistantMessage: SessionV1.Assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: Date.now() },
      })
      let part: SessionV1.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: TaskTool.id,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          time: { start: Date.now() },
        },
      })
      const taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
        command: task.command,
      }
      yield* plugin.trigger(
        "tool.execute.before",
        { tool: TaskTool.id, sessionID, callID: part.id },
        { args: taskArgs },
      )

      const taskAgent = yield* agents.get(task.agent)
      if (!taskAgent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${task.agent}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
        throw error
      }

      let error: Error | undefined
      const taskAbort = new AbortController()
      const result = yield* taskTool
        .execute(taskArgs, {
          agent: task.agent,
          messageID: assistantMessage.id,
          sessionID,
          abort: taskAbort.signal,
          callID: part.callID,
          extra: { bypassAgentCheck: true, promptOps, ...(task.model ? { subagentModel: task.model } : {}) },
          messages: msgs,
          metadata: (val: { title?: string; metadata?: Record<string, any> }) =>
            Effect.gen(function* () {
              part = yield* sessions.updatePart({
                ...part,
                type: "tool",
                state: { ...part.state, ...val },
              } satisfies SessionV1.ToolPart)
            }),
          ask: (req: any) =>
            permission
              .ask({
                ...req,
                sessionID,
                ruleset: Permission.withSession(taskAgent.permission, session.permission),
              })
              .pipe(Effect.orDie),
        })
        .pipe(
          Effect.catchCause((cause) => {
            const defect = Cause.squash(cause)
            error = defect instanceof Error ? defect : new Error(String(defect))
            return Effect.logError("subtask execution failed", {
              error,
              agent: task.agent,
              description: task.description,
            })
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              taskAbort.abort()
              assistantMessage.finish = "tool-calls"
              assistantMessage.time.completed = Date.now()
              yield* sessions.updateMessage(assistantMessage)
              if (part.state.status === "running") {
                yield* sessions.updatePart({
                  ...part,
                  state: {
                    status: "error",
                    error: "Cancelled",
                    time: { start: part.state.time.start, end: Date.now() },
                    metadata: part.state.metadata,
                    input: part.state.input,
                  },
                } satisfies SessionV1.ToolPart)
              }
            }),
          ),
        )

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: TaskTool.id, sessionID, callID: part.id, args: taskArgs },
        result,
      )

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Date.now()
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            title: result.title,
            metadata: result.metadata,
            output: result.output,
            attachments,
            time: { ...part.state.time, end: Date.now() },
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!task.command) return

      const summaryUserMsg: SessionV1.User = {
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: lastUser.agent,
        model: lastUser.model,
      }
      yield* sessions.updateMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the task tool output above and continue with your task.",
        synthetic: true,
      } satisfies SessionV1.TextPart)
    })

    const shellImpl = Effect.fn("SessionPrompt.shellImpl")(function* (input: ShellInput, ready?: Latch.Latch) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const markReady = ready ? ready.open.pipe(Effect.asVoid) : Effect.void
          const { msg, part, cwd } = yield* Effect.gen(function* () {
            const ctx = yield* InstanceState.context
            const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
            if (session.revert) {
              yield* revert.cleanup(session)
            }
            const agent = yield* agents.get(input.agent)
            if (!agent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
              yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              throw error
            }
            const model = input.model ?? agent.model ?? (yield* currentModel(input.sessionID))
            const userMsg: SessionV1.User = {
              id: input.messageID ?? MessageID.ascending(),
              sessionID: input.sessionID,
              time: { created: Date.now() },
              role: "user",
              agent: input.agent,
              model: { providerID: model.providerID, modelID: model.modelID },
            }
            yield* sessions.updateMessage(userMsg)
            const userPart: SessionV1.Part = {
              type: "text",
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: input.sessionID,
              text: "The following tool was executed by the user",
              synthetic: true,
            }
            yield* sessions.updatePart(userPart)

            const msg: SessionV1.Assistant = {
              id: MessageID.ascending(),
              sessionID: input.sessionID,
              parentID: userMsg.id,
              mode: input.agent,
              agent: input.agent,
              cost: 0,
              path: { cwd: ctx.directory, root: ctx.worktree },
              time: { created: Date.now() },
              role: "assistant",
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.modelID,
              providerID: model.providerID,
            }
            yield* sessions.updateMessage(msg)
            const started = Date.now()
            const part: SessionV1.ToolPart = {
              type: "tool",
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: input.sessionID,
              tool: ShellID.ToolID,
              callID: ulid(),
              state: {
                status: "running",
                time: { start: started },
                input: { command: input.command },
              },
            }
            yield* sessions.updatePart(part)
            if (flags.experimentalEventSystem) {
              yield* events.publish(SessionEvent.Shell.Started, {
                sessionID: input.sessionID,
                messageID: SessionMessage.ID.create(),
                timestamp: DateTime.makeUnsafe(started),
                callID: part.callID,
                command: input.command,
              })
            }
            return { msg, part, cwd: ctx.directory }
          }).pipe(Effect.ensuring(markReady))

          const cfg = yield* config.get()
          const sh = Shell.preferred(cfg.shell)
          const args = Shell.args(sh, input.command, cwd)
          let output = ""
          let aborted = false

          const finish = Effect.uninterruptible(
            Effect.gen(function* () {
              if (aborted) {
                output += "\n\n" + ["<metadata>", "User aborted the command", "</metadata>"].join("\n")
              }
              const completed = Date.now()
              if (flags.experimentalEventSystem) {
                yield* events.publish(SessionEvent.Shell.Ended, {
                  sessionID: input.sessionID,
                  timestamp: DateTime.makeUnsafe(completed),
                  callID: part.callID,
                  output,
                })
              }
              if (!msg.time.completed) {
                msg.time.completed = completed
                yield* sessions.updateMessage(msg)
              }
              if (part.state.status === "running") {
                part.state = {
                  status: "completed",
                  time: { ...part.state.time, end: completed },
                  input: part.state.input,
                  title: "",
                  metadata: { output, description: "" },
                  output,
                }
                yield* sessions.updatePart(part)
              }
            }),
          )

          const exit = yield* restore(
            Effect.gen(function* () {
              const shellEnv = yield* plugin.trigger(
                "shell.env",
                { cwd, sessionID: input.sessionID, callID: part.callID },
                { env: {} },
              )
              const cmd = ChildProcess.make(sh, args, {
                cwd,
                extendEnv: true,
                env: { ...shellEnv.env, TERM: "dumb" },
                stdin: "ignore",
                forceKillAfter: "3 seconds",
              })
              const handle = yield* spawner.spawn(cmd)
              yield* Stream.runForEach(Stream.decodeText(handle.all), (chunk) =>
                Effect.gen(function* () {
                  output += chunk
                  if (part.state.status === "running") {
                    part.state.metadata = { output, description: "" }
                    yield* sessions.updatePart(part)
                  }
                }),
              )
              yield* handle.exitCode
            }).pipe(Effect.scoped, Effect.orDie),
          ).pipe(Effect.exit)

          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
            aborted = true
          }
          yield* finish

          if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause)
          }

          return { info: msg, parts: [part] }
        }),
      )
    })

    const getModel = Effect.fn("SessionPrompt.getModel")(function* (
      providerID: ProviderV2.ID,
      modelID: ModelV2.ID,
      sessionID: SessionID,
    ) {
      const exit = yield* provider.getModel(providerID, modelID).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return exit.value
      const err = Cause.squash(exit.cause)
      if (Provider.ModelNotFoundError.isInstance(err)) {
        const hint = err.suggestions?.length ? ` Did you mean: ${err.suggestions.join(", ")}?` : ""
        yield* events.publish(Session.Event.Error, {
          sessionID,
          error: new NamedError.Unknown({
            message: `Model not found: ${err.providerID}/${err.modelID}.${hint}`,
          }).toObject(),
        })
      }
      return yield* Effect.die(err)
    })

    const currentModel = Effect.fnUntraced(function* (sessionID: SessionID) {
      const current = yield* db
        .select({ model: SessionTable.model })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (current?.model) {
        return {
          providerID: ProviderV2.ID.make(current.model.providerID),
          modelID: ModelV2.ID.make(current.model.id),
          ...(current.model.variant && current.model.variant !== "default" ? { variant: current.model.variant } : {}),
        }
      }
      const match = yield* sessions
        .findMessage(sessionID, (m) => m.info.role === "user" && !!m.info.model)
        .pipe(Effect.orDie)
      if (Option.isSome(match) && match.value.info.role === "user") return match.value.info.model
      return yield* provider.defaultModel().pipe(Effect.orDie)
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (input: PromptInput) {
      const agentName = input.agent
      const ag = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!ag) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const current = yield* db
        .select({ agent: SessionTable.agent, model: SessionTable.model })
        .from(SessionTable)
        .where(eq(SessionTable.id, input.sessionID))
        .get()
        .pipe(Effect.orDie)
      const model = input.model ?? ag.model ?? (yield* currentModel(input.sessionID))
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
      const full =
        !input.variant && ag.variant && same
          ? yield* provider
              .getModel(model.providerID, model.modelID)
              .pipe(Effect.catchIf(Provider.ModelNotFoundError.isInstance, () => Effect.succeed(undefined)))
          : undefined
      const variant = input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined)

      const info: SessionV1.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          variant,
        },
        system: input.system,
        format: input.format,
      }

      if (current?.agent !== info.agent) {
        yield* events.publish(SessionEvent.AgentSwitched, {
          sessionID: input.sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: DateTime.makeUnsafe(info.time.created),
          agent: info.agent,
        })
      }
      if (
        current?.model?.providerID !== info.model.providerID ||
        current.model.id !== info.model.modelID ||
        (current.model.variant === "default" ? undefined : current.model.variant) !== info.model.variant
      ) {
        yield* events.publish(SessionEvent.ModelSwitched, {
          sessionID: input.sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: DateTime.makeUnsafe(info.time.created),
          model: {
            id: ModelV2.ID.make(info.model.modelID),
            providerID: ProviderV2.ID.make(info.model.providerID),
            variant: ModelV2.VariantID.make(info.model.variant ?? "default"),
          },
        })
      }

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends SessionV1.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<SessionV1.Part>): SessionV1.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<SessionV1.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            yield* Effect.logInfo("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<SessionV1.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]
            const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if ("text" in c && c.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: c.text,
                  })
                } else if ("blob" in c && c.blob) {
                  const mime = "mimeType" in c ? c.mimeType : part.mime
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary content: ${mime}]`,
                  })
                }
              }
              pieces.push({ ...part, messageID: info.id, sessionID: input.sessionID })
            } else {
              const error = Cause.squash(exit.cause)
              yield* Effect.logError("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: decodeDataUrl(part.url),
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              yield* Effect.logInfo("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              const mime = (yield* fsys.isDir(filepath)) ? "application/x-directory" : part.mime

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    extra: { bypassCwdCheck: true, ...extra },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              if (mime === "text/plain") {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      if (r?.start?.line && r?.start?.line === start) {
                        start = r.start.line
                        end = r?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) limit = end - (offset - 1)
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<SessionV1.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]
                const exit = yield* provider.getModel(info.model.providerID, info.model.modelID).pipe(
                  Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                  Effect.exit,
                )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  })
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    pieces.push({ ...part, mime, messageID: info.id, sessionID: input.sessionID })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read file", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                  })
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read directory", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  return [
                    {
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    },
                  ]
                }
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: exit.value.output,
                  },
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  synthetic: true,
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url:
                    `data:${mime};base64,` +
                    Buffer.from(yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))).toString("base64"),
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          const perm = Permission.evaluate("task", part.name, ag.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text:
                " Use the above message and context to generate a prompt and call the task tool with subagent: " +
                part.name +
                hint,
            },
          ]
        }

        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      const resolvedParts = yield* Effect.forEach(input.parts, resolvePart, { concurrency: "unbounded" }).pipe(
        Effect.map((x) => x.flat().map(assign)),
      )

      yield* plugin.trigger(
        "chat.message",
        {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          messageID: input.messageID,
          variant: input.variant,
        },
        { message: info, parts: resolvedParts },
      )

      const parts = yield* Effect.forEach(resolvedParts, (part) =>
        part.type === "file" && part.mime.startsWith("image/")
          ? image.normalize(part).pipe(
              Effect.catchIf(
                (error) => error instanceof Image.ResizerUnavailableError,
                () => Effect.succeed(part),
              ),
            )
          : Effect.succeed(part),
      )

      const parsed = decodeMessageInfo(info, { errors: "all", propertyOrder: "original" })
      if (Exit.isFailure(parsed)) {
        yield* Effect.logError("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          cause: Cause.pretty(parsed.cause),
        })
      }
      for (const [index, part] of parts.entries()) {
        const p = decodeMessagePart(part, { errors: "all", propertyOrder: "original" })
        if (Exit.isSuccess(p)) continue
        yield* Effect.logError("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          cause: Cause.pretty(p.cause),
          part,
        })
      }

      yield* sessions.updateMessage(info)
      for (const part of parts) yield* sessions.updatePart(part)
      const nextPrompt = parts.reduce(
        (result, part) => {
          if (part.type === "text") {
            if (part.synthetic) result.synthetic.push(part.text)
            else result.text.push(part.text)
          }
          if (part.type === "file") {
            result.files.push(
              new FileAttachment({
                uri: part.url,
                mime: part.mime,
                name: part.filename,
                source: part.source
                  ? new Source({
                      start: part.source.text.start,
                      end: part.source.text.end,
                      text: part.source.text.value,
                    })
                  : undefined,
              }),
            )
          }
          if (part.type === "agent") {
            result.agents.push(
              new AgentAttachment({
                name: part.name,
                source: part.source
                  ? new Source({
                      start: part.source.start,
                      end: part.source.end,
                      text: part.source.value,
                    })
                  : undefined,
              }),
            )
          }
          return result
        },
        {
          text: [] as string[],
          files: [] as FileAttachment[],
          agents: [] as AgentAttachment[],
          synthetic: [] as string[],
        },
      )
      // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
      if (flags.experimentalEventSystem) {
        yield* events.publish(SessionEvent.Prompted, {
          sessionID: input.sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: DateTime.makeUnsafe(info.time.created),
          delivery: "steer",
          prompt: new Prompt({
            text: nextPrompt.text.join("\n"),
            files: nextPrompt.files,
            agents: nextPrompt.agents,
          }),
        })
      }
      for (const text of nextPrompt.synthetic) {
        // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
        if (flags.experimentalEventSystem) {
          yield* events.publish(SessionEvent.Synthetic, {
            sessionID: input.sessionID,
            messageID: SessionMessage.ID.create(),
            timestamp: DateTime.makeUnsafe(info.time.created),
            text,
          })
        }
      }

      return { info, parts }
    }, Effect.scoped)

    const prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, Image.Error> = Effect.fn(
      "SessionPrompt.prompt",
    )(function* (input: PromptInput) {
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      yield* revert.cleanup(session)
      const message = yield* createUserMessage(input)
      yield* sessions.touch(input.sessionID)

      // 17 Nov (audit 12): the deprecated `tools` map used to REPLACE the session's rules, so a prompt sent with web
      // search off ({ websearch: false, webfetch: false }, the app's toggle) dropped the TUI's manual-mode ask rules and
      // the destructive-action guard, and the default agent's "*": allow then ran everything without asking. A `tools`
      // entry may now only turn a tool off: each false adds a deny after the session's own rules (last match wins), and
      // a true changes nothing. No existing rule is removed or loosened; an identical earlier deny is moved to the end
      // instead of repeated, so the list does not grow with every prompt (the moved copy still wins, so nothing loosens).
      const denies: PermissionV1.Rule[] = Object.entries(input.tools ?? {})
        .filter(([, enabled]) => enabled === false)
        .map(([permission]) => ({ permission, pattern: "*", action: "deny" as const }))
      if (denies.length > 0) {
        const same = (a: PermissionV1.Rule, b: PermissionV1.Rule) =>
          a.permission === b.permission && a.pattern === b.pattern && a.action === b.action
        const current = session.permission ?? []
        const merged = [...current.filter((rule) => !denies.some((deny) => same(rule, deny))), ...denies]
        const changed = merged.length !== current.length || merged.some((rule, i) => !same(rule, current[i]))
        if (changed) {
          session.permission = merged
          yield* sessions.setPermission({ sessionID: session.id, permission: merged })
        }
      }

      if (input.noReply === true) return message
      return yield* loop({ sessionID: input.sessionID })
    })

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role !== "user").pipe(Effect.orDie)
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orDie)
      if (msgs.length > 0) return msgs[0]
      throw new Error("Impossible")
    })

    const runLoop: (sessionID: SessionID) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.run")(
      function* (sessionID: SessionID) {
        const ctx = yield* InstanceState.context
        let structured: unknown
        let step = 0
        let emptySteps = 0
        let nudges = 0
        let doneCheckRetries = 0
        let verifyRounds = 0
        let proveRounds = 0
        // 12-17: stall push (nudge.ts). stallMark is the dry streak at the last push or workspace check, and
        // stallSince the time of that check, so each window of calls is looked at once.
        let stallPushes = 0
        let stallMark = 0
        let stallSince: number | undefined
        // 12-08: the "question" nudge comes at most once per turn: each one has the model write its reply again.
        let questioned = false
        // 12-08: the step that just ran was the agent's forced last step (MAX_STEPS, tools off). It cannot act on
        // a nudge, so none follows it.
        let atStepLimit = false
        // 12-12: assistant message ID right after which microcompaction already pruned stale tool outputs and
        // reasoning, so the next loop pass executes with the freed context instead of re-checking stale tokens.
        let microcompactedAfter: MessageID | undefined
        // Track whether an overflow already ran microcompaction without a successful step since, so repeated
        // overflow escalates to full compaction instead of repeating microcompaction or tripping emptySteps.
        let overflowMicrocompacted = false
        let compactedMessageID: MessageID | undefined
        let session = yield* sessions.get(sessionID).pipe(Effect.orDie)
        // 12-17: what was already uncommitted when the turn began (blind-verify.ts). Taken before the first
        // step and only where the verifier can run: a headless top-level session.
        const preTurnChanges =
          isHeadless() && !session.parentID
            ? BlindVerify.capturePreTurnChanges(ctx.worktree && ctx.worktree !== "/" ? ctx.worktree : ctx.directory)
            : undefined

        while (true) {
          yield* status.set(sessionID, { type: "busy" })
          yield* Effect.logInfo("loop", { "session.id": sessionID, step })

          let msgs = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
            Effect.provideService(Database.Service, database),
          )

          const { user: lastUser, assistant: lastAssistant, finished: lastFinished, tasks } = MessageV2.latest(msgs)

          if (!lastUser) throw new Error("No user message found in stream. This should never happen.")
          // the person's own message for this turn (nudges are synthetic user messages)
          const realUserID =
            msgs.findLast((m) => m.info.role === "user" && m.parts.some((p) => !(p.type === "text" && p.synthetic)))
              ?.info.id ?? lastUser.id

          // 4 Dec: the session is read again at every step. It was read once, before the first step, so rules that
          // changed while the turn ran (shift+tab switches the mode and the TUI sends the new rules at once) only
          // applied to the next turn: the footer said "auto mode on" and the next edit still asked, and a switch to
          // manual did not ask. If the read fails the step keeps the session it had, so a failed read loosens nothing.
          // A tool the prompt itself turned off (`tools: { x: false }`, kept on its user message; prompt() stores the
          // deny after the session's rules) stays off for the whole turn: a mode sent while the turn runs is stored
          // after that deny (withPermissionUpdate) and would win, so the turn's own denies are put last again here.
          const realUser = msgs.find((m) => m.info.id === realUserID)?.info
          const switches = realUser?.role === "user" ? realUser.tools : undefined
          const off: PermissionV1.Rule[] = Object.entries(switches ?? {})
            .filter(([, enabled]) => enabled === false)
            .map(([permission]) => ({ permission, pattern: "*", action: "deny" as const }))
          const turnRules = (rules: Session.Info["permission"]) => (off.length > 0 ? [...(rules ?? []), ...off] : rules)
          session = yield* sessions.get(sessionID).pipe(
            Effect.map((fresh) => ({ ...fresh, permission: turnRules(fresh.permission) })),
            Effect.catchCause(() => Effect.succeed(session)),
          )

          const lastAssistantMsg = msgs.findLast(
            (msg) => msg.info.role === "assistant" && msg.info.id === lastAssistant?.id,
          )
          // Some providers return "stop" even when the assistant message contains
          // tool calls. Keep the loop running so tool results can be sent back to
          // the model, but ignore cleanup-marked interrupted orphans.
          const hasToolCalls =
            lastAssistantMsg?.parts.some(
              (part) => part.type === "tool" && !part.metadata?.providerExecuted && !isOrphanedInterruptedTool(part),
            ) ?? false

          if (
            lastAssistant?.finish &&
            !["tool-calls"].includes(lastAssistant.finish) &&
            !hasToolCalls &&
            lastUser.id < lastAssistant.id
          ) {
            const orphan = lastAssistantMsg?.parts.find(
              (part): part is SessionV1.ToolPart => part.type === "tool" && isOrphanedInterruptedTool(part),
            )
            if (orphan) {
              yield* Effect.logWarning("loop exit with orphaned interrupted tool", {
                "session.id": sessionID,
                messageID: lastAssistant.id,
                tool: orphan.tool,
                callID: orphan.callID,
              })
            }
            // 10-23: a step that only announced its next action (or wrote a tool call as text, or was cut at
            // the output limit) gets a hidden "continue" instead of ending the turn (nudge.ts).
            // 12-08: this replaces the headless completion check, which in 856 release-check runs rescued none,
            // caused 2 failures and took a median 10.5 s per run. After the turn used tools, an empty reply gets a
            // nudge in every mode, and a closing question gets one (once per turn) only in a headless top-level
            // run, where nobody can answer. No nudge follows the agent's forced last step.
            const found =
              // plan mode only plans: "carry out the step" would push it to act (audit C10)
              !orphan &&
              !atStepLimit &&
              nudges < MAX_NUDGES &&
              !lastAssistant.error &&
              !lastAssistant.summary &&
              lastUser.agent !== "plan"
                ? nudgeReason(
                    lastAssistant.finish,
                    (lastAssistantMsg?.parts ?? [])
                      .flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : []))
                      .join("\n"),
                    {
                      usedTools: msgs.some(
                        (m) =>
                          m.info.role === "assistant" &&
                          m.info.id > realUserID &&
                          m.parts.some((part) => part.type === "tool"),
                      ),
                      headless: isHeadless() && !session.parentID,
                      reasoning: (lastAssistantMsg?.parts ?? [])
                        .flatMap((part) => (part.type === "reasoning" && !part.metadata?.compacted ? [part.text] : []))
                        .join("\n"),
                    },
                  )
                : undefined
            const reason = found === "question" && questioned ? undefined : found
            if (reason) {
              nudges++
              if (reason === "question") questioned = true
              // 12-12/12-14: when a model hits the output token limit while still reasoning OR emits malformed
              // tool-call markup inside reasoning (0 visible text and 0 tool calls), clear that broken reasoning
              // block from subsequent model inputs so the retry starts clean instead of repeating the broken format.
              if ((reason === "cut" || reason === "tool-as-text") && lastAssistantMsg) {
                const hasText = lastAssistantMsg.parts.some(
                  (part) => part.type === "text" && !part.synthetic && part.text.trim().length > 0,
                )
                const hasTools = lastAssistantMsg.parts.some((part) => part.type === "tool")
                if (!hasText && !hasTools) {
                  for (const part of lastAssistantMsg.parts) {
                    if (part.type === "reasoning" && !part.metadata?.compacted && part.text.length > 0) {
                      yield* sessions.updatePart({
                        ...part,
                        metadata: { ...part.metadata, compacted: true },
                      })
                    }
                  }
                }
              }
              yield* Effect.logInfo("nudging the model to continue", { "session.id": sessionID, reason, nudges })
              const nudgeMsg: SessionV1.User = {
                id: MessageID.ascending(),
                sessionID,
                role: "user",
                time: { created: Date.now() },
                agent: lastUser.agent,
                model: lastUser.model,
                ...(lastUser.format ? { format: lastUser.format } : {}),
                ...(lastUser.system ? { system: lastUser.system } : {}),
              }
              yield* sessions.updateMessage(nudgeMsg)
              yield* sessions.updatePart({
                id: PartID.ascending(),
                messageID: nudgeMsg.id,
                sessionID,
                type: "text",
                text: NUDGE_TEXT[reason],
                synthetic: true,
              } satisfies SessionV1.TextPart)
              continue
            }
            const cfg = yield* config.get()
            if (
              DoneCheck.shouldRun({
                config: cfg.done_check,
                parentID: session.parentID,
                agent: lastUser.agent,
                atStepLimit,
                orphan: Boolean(orphan),
                hasError: Boolean(lastAssistant.error),
                isSummary: Boolean(lastAssistant.summary),
                retries: doneCheckRetries,
                messages: msgs,
                realUserID,
              })
            ) {
              const doneCfg = cfg.done_check!
              const maxRetries = doneCfg.max_retries ?? DoneCheck.DEFAULT_MAX_RETRIES
              const timeoutMs = doneCfg.timeout_ms ?? DoneCheck.DEFAULT_TIMEOUT_MS
              const workdir = ctx.worktree && ctx.worktree !== "/" ? ctx.worktree : ctx.directory
              const checkResult = yield* DoneCheck.execute({
                command: doneCfg.command,
                cwd: workdir,
                shell: cfg.shell,
                timeoutMs,
                truncate,
                sandbox: {
                  enabled: Sandbox.isSandboxEnabled({ configSandbox: cfg.sandbox }),
                  workspace: workdir,
                },
              })
              if (!checkResult.passed) {
                doneCheckRetries++
                yield* Effect.logInfo("done_check failed, continuing loop", {
                  "session.id": sessionID,
                  command: doneCfg.command,
                  exitCode: checkResult.exitCode,
                  timedOut: checkResult.timedOut,
                  attempt: doneCheckRetries,
                  maxRetries,
                })
                const retryMsg: SessionV1.User = {
                  id: MessageID.ascending(),
                  sessionID,
                  role: "user",
                  time: { created: Date.now() },
                  agent: lastUser.agent,
                  model: lastUser.model,
                  ...(lastUser.format ? { format: lastUser.format } : {}),
                  ...(lastUser.system ? { system: lastUser.system } : {}),
                }
                yield* sessions.updateMessage(retryMsg)
                yield* sessions.updatePart({
                  id: PartID.ascending(),
                  messageID: retryMsg.id,
                  sessionID,
                  type: "text",
                  text: DoneCheck.formatFailure({
                    command: doneCfg.command,
                    exitCode: checkResult.exitCode,
                    timedOut: checkResult.timedOut,
                    timeoutMs,
                    output: checkResult.output,
                    outputPath: checkResult.outputPath,
                    attempt: doneCheckRetries,
                    maxRetries,
                  }),
                  synthetic: true,
                } satisfies SessionV1.TextPart)
                continue
              }
            }
            let turnToolCalls = 0
            for (const m of msgs) {
              if (m.info.role !== "assistant" || m.info.id <= realUserID) continue
              for (const part of m.parts) {
                if (part.type === "tool") turnToolCalls++
              }
            }
            if (
              shouldVerifyBeforeFinish({
                roundsRun: verifyRounds,
                maxRounds: BlindVerify.MAX_VERIFY_ROUNDS,
                headless: isHeadless(),
                parentID: session.parentID,
                agent: lastUser.agent,
                atStepLimit,
                orphan: Boolean(orphan),
                hasError: Boolean(lastAssistant.error),
                isSummary: Boolean(lastAssistant.summary),
                editedFiles: DoneCheck.turnEditedFiles(msgs, realUserID),
                toolCallCount: turnToolCalls,
              })
            ) {
              verifyRounds++
              const verifyAgent = yield* agents.get(BlindVerify.VERIFY_AGENT_NAME)
              if (verifyAgent) {
                const workdir = ctx.worktree && ctx.worktree !== "/" ? ctx.worktree : ctx.directory
                const verifyPrompt = BlindVerify.buildBlindVerifyPrompt({
                  originalRequest: BlindVerify.extractOriginalRequest(msgs, realUserID),
                  workdir,
                  touchedFiles: BlindVerify.collectTouchedFiles(msgs, realUserID),
                  snapshot: BlindVerify.collectWorkspaceSnapshot(workdir),
                  round: verifyRounds,
                  maxRounds: BlindVerify.MAX_VERIFY_ROUNDS,
                  preTurnChanges,
                })
                const originalAttachments = BlindVerify.extractOriginalAttachments(msgs, realUserID)
                const childSession = yield* sessions
                  .create({
                    parentID: sessionID,
                    title: `Verification round ${verifyRounds} (@${verifyAgent.name} subagent)`,
                    agent: verifyAgent.name,
                    permission: deriveSubagentSessionPermission({
                      parentSessionPermission: session.permission ?? [],
                      subagent: verifyAgent,
                    }),
                  })
                  .pipe(
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause)
                        ? Effect.failCause(cause as Cause.Cause<never>)
                        : Effect.logWarning("failed to create blind verification session; exiting cleanly", {
                            "session.id": sessionID,
                            round: verifyRounds,
                            error: Cause.squash(cause),
                          }).pipe(Effect.as(undefined)),
                    ),
                  )
                if (childSession) {
                  const beforeInventory = BlindVerify.captureWorkspaceInventory(workdir)
                  yield* Effect.logInfo("running fresh-context blind verification pass", {
                    "session.id": sessionID,
                    "verify.session.id": childSession.id,
                    round: verifyRounds,
                    maxRounds: BlindVerify.MAX_VERIFY_ROUNDS,
                    turnToolCalls,
                  })
                  // 12-17: `agent.verify.model` names the model that judges the work. If that model cannot be
                  // used (unknown id, no access, provider error) the verifier runs once on the solver's model:
                  // a wrong setting must not turn verification off without a word.
                  const verifyModel = BlindVerify.resolveVerifyModel({
                    agentModel: verifyAgent.model,
                    agentVariant: verifyAgent.variant,
                    solverModel: lastUser.model,
                  })
                  const runVerifier = (model: { providerID: ProviderV2.ID; modelID: ModelV2.ID; variant?: string }) =>
                    prompt({
                      messageID: MessageID.ascending(),
                      sessionID: childSession.id,
                      model: { providerID: model.providerID, modelID: model.modelID },
                      variant: model.variant,
                      agent: verifyAgent.name,
                      parts: [{ type: "text", text: verifyPrompt }, ...originalAttachments],
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Cause.hasInterruptsOnly(cause)
                          ? Effect.failCause(cause as Cause.Cause<never>)
                          : Effect.logWarning("fresh-context blind verification failed; exiting cleanly", {
                              "session.id": sessionID,
                              "verify.session.id": childSession.id,
                              "verify.model": `${model.providerID}/${model.modelID}`,
                              round: verifyRounds,
                              error: Cause.squash(cause),
                            }).pipe(Effect.as(undefined)),
                      ),
                    )
                  const verifierFailed = (result: SessionV1.WithParts | undefined) =>
                    !result || Boolean(result.info.role === "assistant" && result.info.error)
                  const childResult = yield* Effect.gen(function* () {
                    const first = yield* runVerifier(verifyModel)
                    if (!verifyModel.override || !verifierFailed(first)) return first
                    yield* Effect.logWarning("the configured verify model failed; verifying on the solver's model", {
                      "session.id": sessionID,
                      "verify.session.id": childSession.id,
                      "verify.model": `${verifyModel.providerID}/${verifyModel.modelID}`,
                      round: verifyRounds,
                    })
                    return yield* runVerifier(lastUser.model)
                  }).pipe(
                    Effect.ensuring(
                      Effect.gen(function* () {
                        const cleaned = BlindVerify.cleanupNewWorkspaceEntries(workdir, beforeInventory)
                        if (cleaned.removed.length > 0) {
                          yield* Effect.logInfo("cleaned leftover workspace entries from blind verification", {
                            "session.id": sessionID,
                            "verify.session.id": childSession.id,
                            round: verifyRounds,
                            removedCount: cleaned.removed.length,
                          })
                        }
                      }),
                    ),
                  )
                  const childHasError = Boolean(childResult?.info.role === "assistant" && childResult.info.error)
                  const lastChildText =
                    !childHasError && childResult
                      ? childResult.parts.findLast(
                          (p): p is SessionV1.TextPart => p.type === "text" && p.text.trim().length > 0,
                        )
                      : undefined
                  const parsed = BlindVerify.parseVerifyVerdict(lastChildText?.text ?? "")
                  // 12-17: the requirement ledger decides with the verdict (blind-verify.ts): a listed defect
                  // fails even under PASS, and a requirement the verifier could not check goes back to the
                  // solver to prove. Both use a verification round, so the turn still ends after MAX_VERIFY_ROUNDS.
                  // 12-19: proof is asked for once a turn (nextVerifyAction), so it cannot use up the rounds.
                  const outcome = BlindVerify.decideVerifyOutcome(parsed)
                  const action = BlindVerify.nextVerifyAction({ outcome, proveRoundsUsed: proveRounds })
                  yield* Effect.logInfo("fresh-context blind verification verdict", {
                    "session.id": sessionID,
                    "verify.session.id": childSession.id,
                    round: verifyRounds,
                    verdict: parsed.verdict,
                    outcome,
                    action,
                    "ledger.verified": parsed.ledger.verified,
                    "ledger.defects": parsed.ledger.defects,
                    "ledger.unverified": parsed.ledger.unverified,
                    childHasError,
                  })
                  if (action === "fix" || action === "prove") {
                    if (action === "prove") proveRounds++
                    const verifyMsg: SessionV1.User = {
                      id: MessageID.ascending(),
                      sessionID,
                      role: "user",
                      time: { created: Date.now() },
                      agent: lastUser.agent,
                      model: lastUser.model,
                      ...(lastUser.format ? { format: lastUser.format } : {}),
                      ...(lastUser.system ? { system: lastUser.system } : {}),
                    }
                    yield* sessions.updateMessage(verifyMsg)
                    yield* sessions.updatePart({
                      id: PartID.ascending(),
                      messageID: verifyMsg.id,
                      sessionID,
                      type: "text",
                      text:
                        action === "fix"
                          ? BlindVerify.formatVerifyFeedback({
                              findings: BlindVerify.verifyFailureFindings(parsed),
                              round: verifyRounds,
                              maxRounds: BlindVerify.MAX_VERIFY_ROUNDS,
                            })
                          : BlindVerify.formatProveFeedback({
                              rows: parsed.ledger.rows,
                              round: verifyRounds,
                              maxRounds: BlindVerify.MAX_VERIFY_ROUNDS,
                            }),
                      synthetic: true,
                    } satisfies SessionV1.TextPart)
                    continue
                  }
                }
              }
            }
            yield* Effect.logInfo("exiting loop", { "session.id": sessionID })
            break
          }

          // Circuit breaker (07-24): some OpenAI-compat servers/parsers return
          // finish="tool-calls" (or no finish at all) with NO actual tool calls and
          // NO text — e.g. a serve-side tool parser swallowing malformed tool syntax.
          // Without this guard the loop re-prompts forever on empty assistant turns
          // (observed live: 16 consecutive empty steps on faber-i until manual abort).
          const assistantEmpty =
            lastAssistant !== undefined &&
            lastAssistant.id !== compactedMessageID &&
            !tasks.some((t) => t.type === "compaction") &&
            lastUser.id < lastAssistant.id &&
            !hasToolCalls &&
            !(lastAssistantMsg?.parts.some((part) => part.type === "text" && part.text.trim().length > 0) ?? false)
          emptySteps = assistantEmpty ? emptySteps + 1 : 0
          if (emptySteps >= 2) {
            yield* Effect.logWarning("exiting loop: consecutive empty assistant turns", {
              "session.id": sessionID,
              emptySteps,
            })
            break
          }

          // 12-17: the stall push (nudge.ts). The model is still calling tools here; after a window of calls with
          // no file-writing tool the workspace itself is checked, so files written through the shell count.
          const dry = dryToolCalls(msgs, realUserID)
          if (dry.calls < stallMark) stallMark = 0
          if (
            shouldPushStall({
              calls: dry.calls,
              mark: stallMark,
              pushes: stallPushes,
              headless: isHeadless(),
              parentID: session.parentID,
              agent: lastUser.agent,
            })
          ) {
            const workdir = ctx.worktree && ctx.worktree !== "/" ? ctx.worktree : ctx.directory
            const since = Math.max(stallSince ?? realUser?.time.created ?? 0, dry.lastWriteAt ?? 0)
            const modified = BlindVerify.workspaceModifiedSince(workdir, since)
            stallMark = dry.calls
            stallSince = Date.now()
            yield* Effect.logInfo("stall check", {
              "session.id": sessionID,
              dryToolCalls: dry.calls,
              workspaceModified: modified,
              stallPushes,
            })
            if (modified !== true) {
              stallPushes++
              const stallMsg: SessionV1.User = {
                id: MessageID.ascending(),
                sessionID,
                role: "user",
                time: { created: Date.now() },
                agent: lastUser.agent,
                model: lastUser.model,
                ...(lastUser.format ? { format: lastUser.format } : {}),
                ...(lastUser.system ? { system: lastUser.system } : {}),
              }
              yield* sessions.updateMessage(stallMsg)
              yield* sessions.updatePart({
                id: PartID.ascending(),
                messageID: stallMsg.id,
                sessionID,
                type: "text",
                text: stallText(dry.calls),
                synthetic: true,
              } satisfies SessionV1.TextPart)
              continue
            }
          }

          step++
          if (step === 1)
            yield* title({
              session,
              modelID: lastUser.model.modelID,
              providerID: lastUser.model.providerID,
              history: msgs,
            }).pipe(Effect.ignore, Effect.forkIn(scope))

          const model = yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID)
          const task = tasks.pop()

          if (task?.type === "subtask") {
            yield* handleSubtask({ task, model, lastUser, sessionID, session, msgs })
            continue
          }

          if (task?.type === "compaction") {
            overflowMicrocompacted = false
            compactedMessageID = undefined
            const result = yield* compaction.process({
              messages: msgs,
              parentID: lastUser.id,
              sessionID,
              auto: task.auto,
              overflow: task.overflow,
            })
            if (result === "stop") break
            continue
          }

          // 5 Dec: near the threshold, the next summary is written in the background (never waited on here).
          if (lastFinished && lastFinished.summary !== true)
            yield* compaction.precompute({ sessionID, messages: msgs, model }).pipe(
              Effect.catchCause((cause) =>
                // a cancel during the check stays a cancel
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("background compaction not started", { cause }),
              ),
            )

          if (
            lastFinished &&
            lastFinished.summary !== true &&
            lastFinished.id !== microcompactedAfter &&
            (yield* compaction.isOverflow({ tokens: lastFinished.tokens, model }))
          ) {
            const micro = yield* compaction.microcompact({ sessionID, messages: msgs, model })
            if (micro.compacted) {
              microcompactedAfter = lastFinished.id
              overflowMicrocompacted = true
              msgs = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
                Effect.provideService(Database.Service, database),
              )
            } else {
              const plan = yield* compaction.plan({ messages: msgs, tokens: lastFinished.tokens, model })
              if (plan.worthwhile) {
                yield* compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true })
                continue
              }
              // The fixed prompt alone fills the window: a summary would free nothing and the
              // next turn would compact again. Carry on and say where the space went.
              yield* contextHint({ sessionID, overhead: plan.overhead, context: plan.context, modelName: model.name })
            }
          }

          const agent = yield* agents.get(lastUser.agent)
          if (!agent) {
            const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
            const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
            const error = new NamedError.Unknown({ message: `Agent not found: "${lastUser.agent}".${hint}` })
            yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
            throw error
          }
          const maxSteps = agent.steps ?? Infinity
          const isLastStep = step >= maxSteps
          atStepLimit = isLastStep
          msgs = yield* SessionReminders.apply({ messages: msgs, agent, session }).pipe(
            Effect.provideService(RuntimeFlags.Service, flags),
            Effect.provideService(FSUtil.Service, fsys),
            Effect.provideService(Session.Service, sessions),
          )

          const msg: SessionV1.Assistant = {
            id: MessageID.ascending(),
            parentID: lastUser.id,
            role: "assistant",
            mode: agent.name,
            agent: agent.name,
            variant: lastUser.model.variant,
            path: { cwd: ctx.directory, root: ctx.worktree },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: model.id,
            providerID: model.providerID,
            time: { created: Date.now() },
            sessionID,
          }
          yield* sessions.updateMessage(msg)

          const finalizeInterruptedAssistant = Effect.gen(function* () {
            if (msg.time.completed) return
            msg.error ??= MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
              providerID: msg.providerID,
              aborted: true,
            })
            msg.time.completed = Date.now()
            yield* sessions.updateMessage(msg)
          })

          const handle = yield* processor
            .create({
              assistantMessage: msg,
              sessionID,
              model,
            })
            .pipe(Effect.onInterrupt(() => finalizeInterruptedAssistant))

          const outcome: "break" | "continue" = yield* Effect.gen(function* () {
            const lastUserMsg = msgs.findLast((m) => m.info.role === "user")
            const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false
            const promptOps = yield* ops()

            const tools = yield* SessionTools.resolve({
              agent,
              session,
              // 4 Dec: each tool call asks under the rules the session has at that moment (see SessionTools.resolve)
              permission: sessions.get(sessionID).pipe(Effect.map((fresh) => turnRules(fresh.permission))),
              model,
              processor: handle,
              bypassAgentCheck,
              messages: msgs,
              promptOps,
            }).pipe(
              Effect.provideService(Plugin.Service, plugin),
              Effect.provideService(Permission.Service, permission),
              Effect.provideService(ToolRegistry.Service, registry),
              Effect.provideService(MCP.Service, mcp),
              Effect.provideService(Truncate.Service, truncate),
              Effect.provideService(Config.Service, config),
            )

            if (lastUser.format?.type === "json_schema") {
              tools["StructuredOutput"] = createStructuredOutputTool({
                schema: lastUser.format.schema,
                onSuccess(output) {
                  structured = output
                },
              })
            }

            if (step === 1)
              yield* summary.summarize({ sessionID, messageID: lastUser.id }).pipe(Effect.ignore, Effect.forkIn(scope))

            // Mark mid-turn steering parts once in metadata so every subsequent step (and future turn)
            // renders them identically in <system-reminder>, preserving KV-cache prefixes instead of
            // wrapping on step N and unwrapping on step N+1.
            if (step > 1 && lastFinished) {
              for (const m of msgs) {
                if (m.info.role !== "user" || m.info.id <= lastFinished.id) continue
                for (const p of m.parts) {
                  if (p.type !== "text" || p.ignored || p.synthetic) continue
                  if (!p.text.trim()) continue
                  if (!p.metadata?.steering) {
                    const nextMeta = { ...p.metadata, steering: true }
                    yield* sessions.updatePart({ ...p, metadata: nextMeta })
                    p.metadata = nextMeta
                  }
                }
              }
            }

            for (const m of msgs) {
              if (m.info.role !== "user") continue
              for (const p of m.parts) {
                if (p.type !== "text" || p.ignored || p.synthetic) continue
                if (!p.metadata?.steering || !p.text.trim()) continue
                p.text = [
                  "<system-reminder>",
                  "The user sent the following message:",
                  p.text,
                  "",
                  "Please address this message and continue with your tasks.",
                  "</system-reminder>",
                ].join("\n")
              }
            }

            yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })

            // Chat and Cowork threads carry no project context: no AGENTS.md/CLAUDE.md, no memory
            // index (it asks for a tool they do not have), no skills block.
            // Both keep the short environment block (their tools work in that folder).
            const workspace = Agent.isWorkspaceAgent(agent)
            const [skills, env, instructions, memory, modelMsgs] = yield* Effect.all([
              workspace ? Effect.succeed(undefined) : sys.skills(agent),
              Effect.gen(function* () {
                const scoped = yield* SessionTools.coworkInstance(agent, sessionID)
                const env = sys.environment(model)
                return yield* scoped ? env.pipe(Effect.provideService(InstanceRef, scoped)) : env
              }),
              workspace ? Effect.succeed([] as string[]) : instruction.system().pipe(Effect.orDie),
              workspace ? Effect.succeed(undefined) : Memory.system().pipe(Effect.orElseSucceed(() => undefined)),
              MessageV2.toModelMessagesEffect(msgs, model),
            ])
            // The folder and date (env) go last so sessions in other folders, or on another day, share the
            // model server's cached prompt for everything before them: instructions, memory and skills.
            const system = [...instructions, ...(memory ? [memory] : []), ...(skills ? [skills] : []), ...env]
            const format = lastUser.format ?? { type: "text" as const }
            if (format.type === "json_schema") system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
            const result = yield* handle.process({
              user: lastUser,
              agent,
              permission: session.permission,
              sessionID,
              parentSessionID: session.parentID,
              system,
              messages: [...modelMsgs, ...(isLastStep ? [{ role: "assistant" as const, content: MAX_STEPS }] : [])],
              tools,
              model,
              toolChoice: format.type === "json_schema" ? "required" : undefined,
            })

            if (structured !== undefined) {
              handle.message.structured = structured
              handle.message.finish = handle.message.finish ?? "stop"
              yield* sessions.updateMessage(handle.message)
              return "break" as const
            }

            const finished = handle.message.finish && !["tool-calls", "unknown"].includes(handle.message.finish)
            if (finished && !handle.message.error) {
              // Surface any content-filter finish (e.g. Anthropic stop_reason:
              // refusal) as an error. These turns may have produced no visible
              // output at all — previously the session went idle silently — or
              // partial text that was cut off by the provider's filter.
              if (handle.message.finish === "content-filter") {
                handle.message.error = new SessionV1.ContentFilterError({
                  message: "The response was blocked by the provider's content filter",
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                return "break" as const
              }
              if (format.type === "json_schema") {
                handle.message.error = new SessionV1.StructuredOutputError({
                  message: "Model did not produce structured output",
                  retries: 0,
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                return "break" as const
              }
            }

            if (result === "stop") return "break" as const
            if (result === "compact") {
              const overflowed = !handle.message.finish
              compactedMessageID = handle.message.id
              if (!overflowMicrocompacted) {
                const micro = yield* compaction.microcompact({ sessionID, messages: msgs, model })
                if (micro.compacted) {
                  overflowMicrocompacted = true
                  microcompactedAfter = handle.message.finish ? handle.message.id : lastFinished?.id
                  return "continue" as const
                }
              }
              overflowMicrocompacted = false
              const plan = yield* compaction.plan({ messages: msgs, tokens: handle.message.tokens, model })
              if (!plan.worthwhile) {
                if (overflowed) {
                  // The provider rejected the request and there is too little conversation
                  // to summarise away: compacting would only loop. Stop with a plain reason.
                  handle.message.error = new SessionV1.ContextOverflowError({
                    message: overheadHint({ overhead: plan.overhead, context: plan.context, modelName: model.name }),
                  }).toObject()
                  handle.message.finish = "error"
                  yield* sessions.updateMessage(handle.message)
                  yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                  return "break" as const
                }
                yield* contextHint({ sessionID, overhead: plan.overhead, context: plan.context, modelName: model.name })
                return "continue" as const
              }
              yield* compaction.create({
                sessionID,
                agent: lastUser.agent,
                model: lastUser.model,
                auto: true,
                overflow: !handle.message.finish,
              })
              return "continue" as const
            }
            overflowMicrocompacted = false
            compactedMessageID = undefined
            return "continue" as const
          }).pipe(
            Effect.ensuring(instruction.clear(handle.message.id)),
            Effect.onInterrupt(() => finalizeInterruptedAssistant),
          )
          if (outcome === "break") break
          continue
        }

        yield* compaction.prune({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope))
        return yield* lastAssistant(sessionID)
      },
    )

    // 10-22: an interrupt that lands between two steps (the last step ended with tool calls and the
    // next one was not created yet) left no aborted message behind, so the turn read as stopped in
    // the TUI and as finished in the desktop app. The turn's last step is marked aborted then, the
    // same as an interrupt in the middle of a step. A step that already finished the turn stays done.
    const markInterrupted = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role === "assistant").pipe(Effect.orDie)
      if (Option.isNone(match)) return
      const info = match.value.info
      if (info.role !== "assistant" || info.error || info.summary) return
      if (info.finish && !["tool-calls", "unknown"].includes(info.finish)) return
      yield* sessions.updateMessage({
        ...info,
        error: MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
          providerID: info.providerID,
          aborted: true,
        }),
        time: { ...info.time, completed: info.time.completed ?? Date.now() },
      })
    })

    const loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.loop")(function* (
      input: LoopInput,
    ) {
      return yield* state.ensureRunning(
        input.sessionID,
        lastAssistant(input.sessionID),
        runLoop(input.sessionID).pipe(Effect.onInterrupt(() => markInterrupted(input.sessionID))),
      )
    })

    const shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError> = Effect.fn(
      "SessionPrompt.shell",
    )(function* (input: ShellInput) {
      const ready = yield* Latch.make()
      return yield* state.startShell(input.sessionID, lastAssistant(input.sessionID), shellImpl(input, ready), ready)
    })

    const command = Effect.fn("SessionPrompt.command")(function* (input: CommandInput & CommandOrigin) {
      yield* Effect.logInfo("command", {
        "session.id": input.sessionID,
        command: input.command,
        agent: input.agent,
      })
      const cmd = yield* commands.get(input.command)
      if (!cmd) {
        const available = (yield* commands.list()).map((c) => c.name)
        const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const agentName = cmd.agent ?? input.agent

      const templateCommand = yield* Effect.promise(async () => cmd.template)
      // 22 Nov (audit 13): the template work (arguments into placeholders, which !`...` blocks to run) is planned in
      // ./command-template. Without input.remote it is what this function always did. Over Remote Control only the
      // shell blocks the command's author wrote are run, never one in the caller's arguments, and a command that
      // puts its arguments into a shell block is refused when arguments are given.
      const plan = planCommandTemplate({
        template: templateCommand,
        arguments: input.arguments,
        remote: input.remote === true,
      })
      if (!plan.ok) {
        const error = new NamedError.Unknown({ message: plan.message })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      let results: string[] = []
      if (plan.shell.length > 0) {
        const cfg = yield* config.get()
        const sh = Shell.preferred(cfg.shell)
        results = yield* Effect.promise(() =>
          Promise.all(plan.shell.map(async (line) => (await Process.text([line], { shell: sh, nothrow: true })).text)),
        )
      }
      const template = plan.text(results)

      const taskModel = yield* Effect.gen(function* () {
        if (cmd.model) return Provider.parseModel(cmd.model)
        if (cmd.agent) {
          const cmdAgent = yield* agents.get(cmd.agent)
          if (cmdAgent?.model) return cmdAgent.model
        }
        if (input.model) return Provider.parseModel(input.model)
        return yield* currentModel(input.sessionID)
      })

      yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID)

      const agent = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!agent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const mentioned = yield* resolvePromptParts(template)
      // 22 Nov (audit 13): the final text holds the caller's arguments, and an @path in it becomes a file part that
      // is read with no permission request ("@~/.ssh/..." and absolute paths included). Over Remote Control a file
      // part is kept only when the command's author wrote that mention or the file is inside the project
      // (./command-mentions). On the computer every mention is attached, as before.
      const templateParts =
        input.remote === true
          ? remoteCommandParts({ parts: mentioned, template: templateCommand, context: yield* InstanceState.context })
          : mentioned
      const inputFiles = new Set(
        input.parts?.filter((part) => new URL(part.url).protocol === "file:").map((part) => fileURLToPath(part.url)),
      )
      const uniqueTemplateParts = templateParts.filter(
        (part) => part.type !== "file" || !inputFiles.has(fileURLToPath(part.url)),
      )
      const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      // 22 Nov (audit 13): for a subtask the file parts above are not used. The text becomes the subagent's prompt
      // and the task tool turns the @path mentions in it into file parts itself, unfiltered. So over Remote Control a
      // subtask command whose text names a file the filter above dropped is refused, before anything is started.
      if (input.remote === true && isSubtask && templateParts.length < mentioned.length) {
        const error = new NamedError.Unknown({ message: REMOTE_SUBTASK_FILE_REFUSED })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const parts = isSubtask
        ? [
            {
              type: "subtask" as const,
              agent: agent.name,
              description: cmd.description ?? "",
              command: input.command,
              model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
              prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
            },
          ]
        : [...uniqueTemplateParts, ...(input.parts ?? [])]

      const userAgent = isSubtask ? (input.agent ?? (yield* agents.defaultInfo()).name) : agent.name
      const userModel = isSubtask
        ? input.model
          ? Provider.parseModel(input.model)
          : yield* currentModel(input.sessionID)
        : taskModel

      // 22 Nov (audit 13): a command that runs as a subtask (the built-in review command is one) starts its subagent
      // with no agent check: the server builds the subtask part itself and the task tool skips its own "task"
      // permission request for it. That is right on the computer, where the user typed the command. Over Remote
      // Control the same request the task tool would make is made here first, against the rules the loop uses for
      // the model's own task call (the calling agent's rules with the session's after them). In auto mode they
      // allow it and nothing is asked; in manual mode the request shows on the phone and on the computer. A
      // rejection, or a deny in the rules, ends the command here, before anything is started.
      if (input.remote === true && isSubtask) {
        const caller = yield* agents.get(userAgent)
        const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
        yield* permission
          .ask({
            permission: TaskTool.id,
            patterns: [agent.name],
            always: ["*"],
            metadata: { description: cmd.description ?? "", subagent_type: agent.name },
            sessionID: input.sessionID,
            ruleset: Permission.withSession(caller?.permission ?? [], session.permission),
          })
          .pipe(Effect.orDie)
      }

      yield* plugin.trigger(
        "command.execute.before",
        { command: input.command, sessionID: input.sessionID, arguments: input.arguments },
        { parts },
      )

      const result = yield* prompt({
        sessionID: input.sessionID,
        messageID: input.messageID,
        model: userModel,
        agent: userAgent,
        parts,
        variant: input.variant,
      })
      yield* events.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: result.info.id,
      })
      return result
    })

    return Service.of({
      cancel,
      prompt,
      loop,
      shell,
      command,
      resolvePromptParts,
    })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(SessionRunState.defaultLayer),
    Layer.provide(SessionStatus.defaultLayer),
    Layer.provide(SessionCompaction.defaultLayer),
    Layer.provide(SessionProcessor.defaultLayer),
    Layer.provide(Command.defaultLayer),
    Layer.provide(Permission.defaultLayer),
    Layer.provide(MCP.defaultLayer),
    Layer.provide(LSP.defaultLayer),
    Layer.provide(ToolRegistry.defaultLayer),
    Layer.provide(Truncate.defaultLayer),
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(Instruction.defaultLayer),
    Layer.provide(FSUtil.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(Session.defaultLayer),
    Layer.provide(SessionRevert.defaultLayer),
    Layer.provide(SessionSummary.defaultLayer),
    Layer.provide(Image.defaultLayer),
    Layer.provide(
      Layer.mergeAll(
        Agent.defaultLayer,
        Database.defaultLayer,
        SystemPrompt.defaultLayer,
        LLM.defaultLayer,
        CrossSpawnSpawner.defaultLayer,
        RuntimeFlags.defaultLayer,
        EventV2Bridge.defaultLayer,
      ),
    ),
  ),
)
const ModelRef = Schema.Struct({
  providerID: ProviderV2.ID,
  modelID: ModelV2.ID,
})

export const PromptInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  model: Schema.optional(ModelRef),
  agent: Schema.optional(Schema.String),
  noReply: Schema.optional(Schema.Boolean),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
  }),
  format: Schema.optional(SessionV1.Format),
  system: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  parts: Schema.Array(
    Schema.Union([
      SessionV1.TextPartInput,
      SessionV1.FilePartInput,
      SessionV1.AgentPartInput,
      SessionV1.SubtaskPartInput,
    ]).annotate({ discriminator: "type" }),
  ),
})
export type PromptInput = Schema.Schema.Type<typeof PromptInput>

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
}) {}

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
})
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  arguments: Schema.String,
  command: Schema.String,
  variant: Schema.optional(Schema.String),
  // Inlined (no identifier annotation) to keep the original SDK output — the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(SessionV1.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
})
export type CommandInput = Schema.Schema.Type<typeof CommandInput>
// 22 Nov (audit 13): where a command call came from. Not part of the CommandInput schema on purpose: it is never
// read from a request body, only set by the server from the header the Remote Control tunnel adds (x-praex-remote).
export type CommandOrigin = { remote?: boolean }

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // AI SDK validates args against inputSchema before calling execute()
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}

export const node = LayerNode.make(layer, [
  SessionStatus.node,
  Session.node,
  Agent.node,
  Provider.node,
  SessionProcessor.node,
  SessionCompaction.node,
  Plugin.node,
  Command.node,
  Config.node,
  Permission.node,
  FSUtil.node,
  MCP.node,
  LSP.node,
  ToolRegistry.node,
  Truncate.node,
  Image.node,
  CrossSpawnSpawner.node,
  Instruction.node,
  SessionRunState.node,
  SessionRevert.node,
  SessionSummary.node,
  SystemPrompt.node,
  LLM.node,
  EventV2Bridge.node,
  RuntimeFlags.node,
  Database.node,
])

export * as SessionPrompt from "./prompt"
