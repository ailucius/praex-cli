import { Agent } from "@/agent/agent"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { MCP } from "@/mcp"
import { McpLazy } from "@/mcp/lazy"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Tool } from "@/tool/tool"
import { ToolJsonSchema } from "@/tool/json-schema"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"

import { Plugin } from "@/plugin"
import type { TaskPromptOps } from "@/tool/task"
import { type Tool as AITool, tool, jsonSchema, type ToolExecutionOptions, asSchema } from "ai"
import { Effect, Option } from "effect"
import { MessageV2 } from "./message-v2"
import { Session } from "./session"
import { SessionProcessor } from "./processor"
import { PartID } from "./schema"
import { EffectBridge } from "@/effect/bridge"
import { InstanceRef } from "@/effect/instance-ref"
import { Global } from "@opencode-ai/core/global"
import fs from "fs/promises"
import path from "path"

/**
 * A thread in the chat workspace (Chat, or Cowork from before the merge) works in its own folder,
 * <state>/chat/<sessionID>, so threads cannot touch each other's files: its tools (and its
 * environment block) see that folder as both the working directory and the root.
 */
export const coworkInstance = Effect.fn("SessionTools.coworkInstance")(function* (
  agent: Pick<Agent.Info, "name">,
  sessionID: string,
) {
  if (!Agent.isWorkspaceAgent(agent)) return undefined
  const ctx = yield* InstanceRef
  if (!ctx || path.resolve(ctx.directory) !== path.resolve(Global.Path.chat)) return undefined
  const folder = path.join(Global.Path.chat, sessionID)
  yield* Effect.promise(() => fs.mkdir(folder, { recursive: true }))
  return { ...ctx, directory: folder, worktree: folder }
})

/**
 * A workspace agent that reaches outside its folder (a write to an invented /tmp/... path, a shell
 * command naming another directory) gets a denial that says where it can save, so it retries with
 * a relative path on the next step. The rules themselves are unchanged. Runs inside the tool's
 * instance scope, so the folder named is the thread's own.
 */
const workspaceDenied = Effect.fn("SessionTools.workspaceDenied")(function* (
  agent: Pick<Agent.Info, "name">,
  permission: string,
  error: PermissionV1.DeniedError,
) {
  if (!Agent.isWorkspaceAgent(agent) || permission !== "external_directory" || error.workspace) return yield* error
  const ctx = yield* InstanceRef
  if (!ctx) return yield* error
  return yield* new PermissionV1.DeniedError({ ruleset: error.ruleset, workspace: path.resolve(ctx.directory) })
})
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"

export const resolve = Effect.fn("SessionTools.resolve")(function* (input: {
  agent: Agent.Info
  model: Provider.Model
  session: Session.Info
  permission?: Effect.Effect<PermissionV1.Ruleset | undefined, unknown>
  processor: Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">
  bypassAgentCheck: boolean
  messages: SessionV1.WithParts[]
  promptOps: TaskPromptOps
}) {
  const tools: Record<string, AITool> = {}
  const run = yield* EffectBridge.make()
  const workspace = yield* InstanceRef
  const scoped = yield* coworkInstance(input.agent, input.session.id)
  const inScope = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    scoped ? effect.pipe(Effect.provideService(InstanceRef, scoped)) : effect
  // Permission requests and questions wait on the user, so a chat thread registers them in the chat
  // workspace the app lists and answers them in (<state>/chat), not in the thread's own folder: there
  // the desktop app never showed them and the tool waited forever.
  const inWorkspace = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    scoped && workspace ? effect.pipe(Effect.provideService(InstanceRef, workspace)) : effect
  const plugin = yield* Plugin.Service
  const permission = yield* Permission.Service
  const registry = yield* ToolRegistry.Service
  const mcp = yield* MCP.Service
  const truncate = yield* Truncate.Service
  const configOpt = yield* Effect.serviceOption(Config.Service)
  const lazyMcpSetting = Option.isSome(configOpt)
    ? (yield* configOpt.value.get().pipe(Effect.catch(() => Effect.succeed(undefined))))?.experimental?.lazy_mcp_tools
    : undefined
  // 4 Dec: the session's rules are read when a tool asks, not when the step starts (`permission`, given by the loop,
  // reads them). The rules of `session` were used for the whole step, so a mode switched while it ran (shift+tab)
  // did not reach the next tool call: auto still asked, manual still did not. If the read fails, the rules the step
  // started with are used, so a failed read loosens nothing.
  const rules: Effect.Effect<PermissionV1.Ruleset | undefined> = input.permission
    ? input.permission.pipe(Effect.catchCause(() => Effect.succeed(input.session.permission)))
    : Effect.succeed(input.session.permission)

  const META_THROTTLE_MS = 150
  const metaState = new Map<
    string,
    {
      lastFlush: number
      pending?: { title?: string; metadata?: Record<string, any> }
      timer?: ReturnType<typeof setTimeout>
      args: Record<string, unknown>
    }
  >()

  const applyMeta = (
    toolCallId: string,
    args: Record<string, unknown>,
    val: { title?: string; metadata?: Record<string, any> },
    now: number,
  ) =>
    input.processor.updateToolCall(toolCallId, (match) => {
      if (!["running", "pending"].includes(match.state.status)) return match
      const start = match.state.status === "running" ? match.state.time.start : now
      return {
        ...match,
        state: {
          title: val.title ?? (match.state.status === "running" ? match.state.title : undefined),
          metadata: val.metadata,
          status: "running",
          input: args,
          time: { start },
        },
      }
    })

  const clearPendingMeta = (toolCallId: string) => {
    const entry = metaState.get(toolCallId)
    if (!entry) return
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    entry.pending = undefined
    metaState.delete(toolCallId)
  }

  const context = (args: Record<string, unknown>, options: ToolExecutionOptions): Tool.Context => ({
    sessionID: input.session.id,
    abort: options.abortSignal!,
    messageID: input.processor.message.id,
    callID: options.toolCallId,
    extra: { model: input.model, bypassAgentCheck: input.bypassAgentCheck, promptOps: input.promptOps },
    agent: input.agent.name,
    messages: input.messages,
    metadata: (val) =>
      Effect.suspend(() => {
        const now = Date.now()
        let entry = metaState.get(options.toolCallId)
        if (!entry) {
          entry = { lastFlush: 0, args }
          metaState.set(options.toolCallId, entry)
        }
        entry.args = args
        const elapsed = now - entry.lastFlush
        if (elapsed >= META_THROTTLE_MS) {
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer)
            entry.timer = undefined
          }
          entry.pending = undefined
          entry.lastFlush = now
          return applyMeta(options.toolCallId, args, val, now)
        }
        entry.pending = val
        if (entry.timer === undefined) {
          const wait = META_THROTTLE_MS - elapsed
          entry.timer = setTimeout(() => {
            const current = metaState.get(options.toolCallId)
            if (!current) return
            current.timer = undefined
            const next = current.pending
            current.pending = undefined
            if (!next) return
            const ts = Date.now()
            current.lastFlush = ts
            run.fork(applyMeta(options.toolCallId, current.args, next, ts).pipe(Effect.ignore))
          }, wait)
          entry.timer.unref?.()
        }
        return Effect.void
      }),
    ask: (req) =>
      rules.pipe(
        Effect.flatMap((current) =>
          inWorkspace(
            permission.ask({
              ...req,
              sessionID: input.session.id,
              tool: { messageID: input.processor.message.id, callID: options.toolCallId },
              ruleset: Permission.withSession(input.agent.permission, current),
            }),
          ),
        ),
        Effect.catchTag("PermissionDeniedError", (error) => workspaceDenied(input.agent, req.permission, error)),
        Effect.orDie,
      ),
  })

  for (const item of yield* registry.tools({
    modelID: ModelV2.ID.make(input.model.api.id),
    providerID: input.model.providerID,
    agent: input.agent,
  })) {
    const schema = ProviderTransform.schema(input.model, ToolJsonSchema.fromTool(item))
    tools[item.id] = tool({
      description: item.description,
      inputSchema: jsonSchema(schema),
      execute(args, options) {
        return run.promise(
          Effect.gen(function* () {
            const ctx = context(args, options)
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID },
              { args },
            )
            // the question tool touches no files: it runs where its question can be seen and answered
            const result = yield* (item.id === "question" ? inWorkspace : inScope)(item.execute(args, ctx)).pipe(
              Effect.ensuring(Effect.sync(() => clearPendingMeta(options.toolCallId))),
            )
            const output = {
              ...result,
              attachments: result.attachments?.map((attachment) => ({
                ...attachment,
                id: PartID.ascending(),
                sessionID: ctx.sessionID,
                messageID: input.processor.message.id,
              })),
            }
            yield* plugin.trigger(
              "tool.execute.after",
              { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID, args },
              output,
            )
            if (options.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(options.toolCallId, output)
            }
            return output
          }),
        )
      },
    })
  }

  const allMcpEntries = Object.entries(yield* mcp.tools())
    .filter(([, item]) => Boolean(item.execute))
    .toSorted(([a], [b]) => a.localeCompare(b))
  const currentRules = yield* rules
  const disabledMcp = Permission.disabled(
    allMcpEntries.map(([key]) => key),
    Permission.withSession(input.agent.permission, currentRules),
  )
  const enabledMcpEntries = allMcpEntries.filter(([key]) => !disabledMcp.has(key))
  const useLazyMcp = McpLazy.shouldLazyLoadMcpTools(enabledMcpEntries.length, lazyMcpSetting)
  let mcpEntriesToExpose = enabledMcpEntries

  if (useLazyMcp) {
    const activeMcp = McpLazy.getActivatedMcpTools(input.session.id, input.messages)
    const summaries = enabledMcpEntries.map(([key, item]) => McpLazy.summarizeMcpTool(key, item.description))
    tools[McpLazy.MCP_LOAD_TOOL_ID] = McpLazy.createMcpLoadTool({
      sessionID: input.session.id,
      available: summaries,
    })
    mcpEntriesToExpose = enabledMcpEntries.filter(([key]) => activeMcp.has(key))
  }

  for (const [key, item] of mcpEntriesToExpose) {
    const execute = item.execute
    if (!execute) continue

    const schema = yield* Effect.promise(() => Promise.resolve(asSchema(item.inputSchema).jsonSchema))
    const transformed = ProviderTransform.schema(input.model, schema)
    item.inputSchema = jsonSchema(transformed)
    item.execute = (args, opts) =>
      run.promise(
        Effect.gen(function* () {
          const ctx = context(args, opts)
          yield* plugin.trigger(
            "tool.execute.before",
            { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId },
            { args },
          )
          const result: Awaited<ReturnType<NonNullable<typeof execute>>> = yield* Effect.gen(function* () {
            yield* ctx.ask({ permission: key, metadata: {}, patterns: ["*"], always: ["*"] })
            return yield* Effect.promise(() => execute(args, opts))
          }).pipe(
            Effect.ensuring(Effect.sync(() => clearPendingMeta(opts.toolCallId))),
            Effect.withSpan("Tool.execute", {
              attributes: {
                "tool.name": key,
                "tool.call_id": opts.toolCallId,
                "session.id": ctx.sessionID,
                "message.id": input.processor.message.id,
              },
            }),
          )
          yield* plugin.trigger(
            "tool.execute.after",
            { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
            result,
          )

          const textParts: string[] = []
          const attachments: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[] = []
          for (const contentItem of result.content) {
            if (contentItem.type === "text") textParts.push(contentItem.text)
            else if (contentItem.type === "image") {
              attachments.push({
                type: "file",
                mime: contentItem.mimeType,
                url: `data:${contentItem.mimeType};base64,${contentItem.data}`,
              })
            } else if (contentItem.type === "resource") {
              const { resource } = contentItem
              if (resource.text) textParts.push(resource.text)
              if (resource.blob) {
                attachments.push({
                  type: "file",
                  mime: resource.mimeType ?? "application/octet-stream",
                  url: `data:${resource.mimeType ?? "application/octet-stream"};base64,${resource.blob}`,
                  filename: resource.uri,
                })
              }
            }
          }

          const truncated = yield* truncate.output(textParts.join("\n\n"), {}, input.agent)
          const metadata = {
            ...result.metadata,
            truncated: truncated.truncated,
            ...(truncated.truncated && { outputPath: truncated.outputPath }),
          }

          const output = {
            title: "",
            metadata,
            output: truncated.content,
            attachments: attachments.map((attachment) => ({
              ...attachment,
              id: PartID.ascending(),
              sessionID: ctx.sessionID,
              messageID: input.processor.message.id,
            })),
            content: result.content,
          }
          if (opts.abortSignal?.aborted) {
            yield* input.processor.completeToolCall(opts.toolCallId, output)
          }
          return output
        }),
      )
    tools[key] = item
  }

  return tools
})

export * as SessionTools from "./tools"
