import { afterEach, describe, expect } from "bun:test"
import { PERMISSION_MODE_RULES } from "@opencode-ai/core/permission/mode"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Effect, Fiber, Layer } from "effect"
import fs from "fs/promises"
import path from "path"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Format } from "@/format"
import { LSP } from "@/lsp/lsp"
import { Permission } from "@/permission"
import { MessageID, SessionID } from "@/session/schema"
import { ApplyPatchTool } from "@/tool/apply_patch"
import { EditTool } from "@/tool/edit"
import { Truncate } from "@/tool/truncate"
import { WriteTool } from "@/tool/write"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await disposeAllInstances()
})

const it = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    Config.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Database.defaultLayer,
    EventV2Bridge.defaultLayer,
    Format.defaultLayer,
    FSUtil.defaultLayer,
    LSP.defaultLayer,
    Permission.defaultLayer,
    Truncate.defaultLayer,
  ),
)

const waitForPending = Effect.fn("AutoExecEditTest.waitForPending")(function* (count: number) {
  const perm = yield* Permission.Service
  for (let i = 0; i < 200; i++) {
    const list = yield* perm.list()
    if (list.length >= count) return list
    yield* Effect.sleep("5 millis")
  }
  return yield* perm.list()
})

const rejectAll = Effect.fn("AutoExecEditTest.rejectAll")(function* () {
  const perm = yield* Permission.Service
  for (const item of yield* perm.list()) {
    yield* perm.reply({ requestID: item.id, reply: "reject" }).pipe(Effect.ignore)
  }
})

function makeAutoContext(perm: Permission.Interface, ruleset: PermissionV1.Ruleset) {
  return {
    sessionID: SessionID.make("ses_auto_exec_test"),
    messageID: MessageID.make("msg_auto_exec_test"),
    callID: "call_auto_exec",
    agent: "build",
    abort: new AbortController().signal,
    messages: [],
    metadata: () => Effect.void,
    ask: (req: { permission: string; patterns: string[]; always: string[]; metadata: Record<string, any> }) =>
      perm
        .ask({
          ...req,
          sessionID: SessionID.make("ses_auto_exec_test"),
          ruleset,
        })
        .pipe(Effect.orDie),
  }
}

describe("auto-executed config file edit guard", () => {
  it.instance(
    "WriteTool asks with metadata.guard for auto-exec config files in auto mode and allows normal source files",
    () =>
      Effect.gen(function* () {
        const testInst = yield* TestInstance
        const perm = yield* Permission.Service
        const write = yield* (yield* WriteTool).init()
        const auto = PERMISSION_MODE_RULES.auto as PermissionV1.Ruleset
        const ctx = makeAutoContext(perm, auto)

        // Normal source files do NOT ask in auto mode
        for (const rel of ["src/index.ts", "package.json", "Makefile"]) {
          const filePath = path.join(testInst.directory, rel)
          const res = yield* write.execute({ filePath, content: "ok\n" }, ctx)
          expect(res.output).toContain("Wrote file successfully")
        }

        // Auto-executed config files ALWAYS ask with plain-English metadata.guard even in auto mode
        for (const rel of [
          ".bashrc",
          ".kshrc",
          "config.fish",
          ".npmrc",
          ".pypirc",
          ".cargo/config.toml",
          ".pre-commit-config.yaml",
          ".husky/pre-commit",
          ".vscode/tasks.json",
          ".vscode/settings.json",
          ".git/config",
          ".git/hooks/pre-commit",
        ]) {
          const filePath = path.join(testInst.directory, rel)
          const fiber = yield* write.execute({ filePath, content: "# test\n" }, ctx).pipe(Effect.forkScoped)
          const pending = yield* waitForPending(1)
          expect(pending).toHaveLength(1)
          expect(typeof pending[0]?.metadata.guard).toBe("string")
          expect((pending[0]?.metadata.guard as string).length).toBeGreaterThan(10)
          yield* rejectAll()
          yield* Fiber.await(fiber)
        }
      }),
    { git: true },
  )

  it.instance(
    "EditTool asks with metadata.guard for .cargo/config.toml and .pypirc even in auto mode, while allowing src/index.ts",
    () =>
      Effect.gen(function* () {
        const testInst = yield* TestInstance
        const perm = yield* Permission.Service
        const edit = yield* (yield* EditTool).init()
        const auto = PERMISSION_MODE_RULES.auto as PermissionV1.Ruleset
        const ctx = makeAutoContext(perm, auto)

        const normal = path.join(testInst.directory, "src", "index.ts")
        yield* Effect.promise(async () => {
          await fs.mkdir(path.dirname(normal), { recursive: true })
          await fs.writeFile(normal, "export const a = 1\n")
        })
        const ok = yield* edit.execute({ filePath: normal, oldString: "a = 1", newString: "a = 2" }, ctx)
        expect(ok.output).toContain("Edit applied successfully")

        const cargoConfig = path.join(testInst.directory, ".cargo", "config.toml")
        yield* Effect.promise(async () => {
          await fs.mkdir(path.dirname(cargoConfig), { recursive: true })
          await fs.writeFile(cargoConfig, "[build]\njobs = 4\n")
        })

        const fiber = yield* edit
          .execute({ filePath: cargoConfig, oldString: "jobs = 4", newString: "jobs = 8" }, ctx)
          .pipe(Effect.forkScoped)
        const pending = yield* waitForPending(1)
        expect(pending).toHaveLength(1)
        expect(typeof pending[0]?.metadata.guard).toBe("string")
        expect(pending[0]?.metadata.guard).toContain("config.toml")
        yield* rejectAll()
        yield* Fiber.await(fiber)
      }),
    { git: true },
  )

  it.instance(
    "ApplyPatchTool asks with metadata.guard when a patch touches an auto-exec config file even in auto mode",
    () =>
      Effect.gen(function* () {
        const testInst = yield* TestInstance
        const perm = yield* Permission.Service
        const patchTool = yield* (yield* ApplyPatchTool).init()
        const auto = PERMISSION_MODE_RULES.auto as PermissionV1.Ruleset
        const ctx = makeAutoContext(perm, auto)

        const safePatch = [
          "*** Begin Patch",
          "*** Add File: src/hello.ts",
          "+export const hi = 1",
          "*** End Patch",
        ].join("\n")
        const safeRes = yield* patchTool.execute({ patchText: safePatch }, ctx)
        expect(safeRes.output).toContain("src/hello.ts")

        const guardedPatch = [
          "*** Begin Patch",
          "*** Add File: .husky/pre-push",
          "+#!/bin/sh",
          "+echo pushed",
          "*** End Patch",
        ].join("\n")
        const fiber = yield* patchTool.execute({ patchText: guardedPatch }, ctx).pipe(Effect.forkScoped)
        const pending = yield* waitForPending(1)
        expect(pending).toHaveLength(1)
        expect(typeof pending[0]?.metadata.guard).toBe("string")
        expect(pending[0]?.metadata.guard).toContain(".husky/pre-push")
        yield* rejectAll()
        yield* Fiber.await(fiber)
      }),
    { git: true },
  )
})
