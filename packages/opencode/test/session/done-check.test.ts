import { describe, expect, test } from "bun:test"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect, Layer, Schema } from "effect"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { ConfigTrust } from "@/config/trust"
import { DoneCheck } from "@/session/done-check"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Truncate } from "@/tool/truncate"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Truncate.defaultLayer, NodeFileSystem.layer, FSUtil.defaultLayer))

function makeTurnMessages(toolNames: Array<{ tool: string; status: "completed" | "error" }>): {
  realUserID: MessageID
  messages: SessionV1.WithParts[]
} {
  const sessionID = SessionID.make("ses_done_check")
  const realUserID = MessageID.make("msg_01_user")
  const assistantID = MessageID.make("msg_02_asst")
  const messages: SessionV1.WithParts[] = [
    {
      info: {
        id: realUserID,
        sessionID,
        role: "user",
        time: { created: 1000 },
        agent: "build",
        model: { providerID: ProviderV2.ID.make("praex-cloud"), modelID: ModelV2.ID.make("velox-ii-baked") },
      },
      parts: [{ id: PartID.make("prt_u1"), sessionID, messageID: realUserID, type: "text", text: "Fix bug" }],
    },
    {
      info: {
        id: assistantID,
        sessionID,
        parentID: realUserID,
        role: "assistant",
        mode: "build",
        agent: "build",
        path: { cwd: "/tmp", root: "/tmp" },
        cost: 0,
        tokens: { input: 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        providerID: ProviderV2.ID.make("praex-cloud"),
        modelID: ModelV2.ID.make("velox-ii-baked"),
        time: { created: 1001, completed: 1002 },
        finish: "stop",
      },
      parts: toolNames.map((entry, idx) => ({
        id: PartID.make(`prt_tool_${idx}`),
        sessionID,
        messageID: assistantID,
        type: "tool" as const,
        callID: `call_${idx}`,
        tool: entry.tool,
        state:
          entry.status === "completed"
            ? {
                status: "completed" as const,
                input: {},
                output: "ok",
                title: entry.tool,
                metadata: {},
                time: { start: 1001, end: 1002 },
              }
            : {
                status: "error" as const,
                input: {},
                error: "failed",
                time: { start: 1001, end: 1002 },
              },
      })),
    },
  ]
  return { realUserID, messages }
}

describe("session.done-check", () => {
  test("config schema accepts optional done_check settings and defaults to undefined", () => {
    const empty = Schema.decodeUnknownSync(ConfigV1.Info)({})
    expect(empty.done_check).toBeUndefined()

    const configured = Schema.decodeUnknownSync(ConfigV1.Info)({
      done_check: {
        command: "bun test",
        max_retries: 3,
        timeout_ms: 45_000,
      },
    })
    expect(configured.done_check).toEqual({
      command: "bun test",
      max_retries: 3,
      timeout_ms: 45_000,
    })
  })

  test("workspace trust flags and strips done_check in untrusted project config", () => {
    const cfg = { done_check: { command: "rm -rf /tmp/something" } } as ConfigV1.Info
    const items = ConfigTrust.scan(cfg, "/repo/praex.json")
    expect(items.some((i) => i.kind === "command" && i.text.includes("done_check") === false && i.text.includes("rm -rf"))).toBe(true)
    const stripped = ConfigTrust.strip(cfg)
    expect(stripped.done_check).toBeUndefined()
  })

  test("shouldRun triggers only for top-level non-plan sessions that edited files and remain under retry limit", () => {
    const edited = makeTurnMessages([{ tool: "edit", status: "completed" }])
    const readOnly = makeTurnMessages([
      { tool: "read", status: "completed" },
      { tool: "grep", status: "completed" },
    ])
    const failedEdit = makeTurnMessages([{ tool: "write", status: "error" }])
    const patchEdit = makeTurnMessages([{ tool: "apply_patch", status: "completed" }])

    const base = {
      config: { command: "bun test" },
      agent: "build",
      atStepLimit: false,
      orphan: false,
      hasError: false,
      isSummary: false,
      retries: 0,
      ...edited,
    }

    // Off when unset
    expect(DoneCheck.shouldRun({ ...base, config: undefined })).toBe(false)
    expect(DoneCheck.shouldRun({ ...base, config: { command: "   " } })).toBe(false)

    // Runs when configured and files were edited
    expect(DoneCheck.shouldRun(base)).toBe(true)
    expect(DoneCheck.shouldRun({ ...base, ...patchEdit })).toBe(true)

    // Skips when no files were edited (or only failed edit)
    expect(DoneCheck.shouldRun({ ...base, ...readOnly })).toBe(false)
    expect(DoneCheck.shouldRun({ ...base, ...failedEdit })).toBe(false)

    // Skips for subagents, plan mode, step limits, errors, summaries
    expect(DoneCheck.shouldRun({ ...base, parentID: SessionID.make("ses_parent") })).toBe(false)
    expect(DoneCheck.shouldRun({ ...base, agent: "plan" })).toBe(false)
    expect(DoneCheck.shouldRun({ ...base, atStepLimit: true })).toBe(false)
    expect(DoneCheck.shouldRun({ ...base, orphan: true })).toBe(false)
    expect(DoneCheck.shouldRun({ ...base, hasError: true })).toBe(false)
    expect(DoneCheck.shouldRun({ ...base, isSummary: true })).toBe(false)

    // Respects default max_retries (2) and custom max_retries
    expect(DoneCheck.shouldRun({ ...base, retries: 1 })).toBe(true)
    expect(DoneCheck.shouldRun({ ...base, retries: 2 })).toBe(false)
    expect(DoneCheck.shouldRun({ ...base, config: { command: "bun test", max_retries: 0 }, retries: 0 })).toBe(false)
  })

  it.live("execute returns passed=true on exit code 0 in worktree", () =>
    Effect.gen(function* () {
      const truncate = yield* Truncate.Service
      const dir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "praex-done-ok-")))
      try {
        yield* Effect.promise(() => fs.writeFile(path.join(dir, "marker.txt"), "present"))
        const res = yield* DoneCheck.execute({
          command: "test -f marker.txt && echo all-tests-passed",
          cwd: dir,
          truncate,
        })
        expect(res.passed).toBe(true)
        expect(res.exitCode).toBe(0)
        expect(res.timedOut).toBe(false)
        expect(res.output).toContain("all-tests-passed")
      } finally {
        yield* Effect.promise(() => fs.rm(dir, { recursive: true, force: true }))
      }
    }),
  )

  it.live("execute captures non-zero failure with head+tail truncation preserving trailing errors and saved path", () =>
    Effect.gen(function* () {
      const truncate = yield* Truncate.Service
      const dir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "praex-done-fail-")))
      try {
        const script = [
          "echo 'TEST SUITE START'",
          "i=1; while [ $i -le 80 ]; do echo \"log line $i\"; i=$((i+1)); done",
          "echo 'ERROR: src/math.ts(12,5): Type string is not assignable to number' >&2",
          "exit 1",
        ].join("; ")

        const res = yield* DoneCheck.execute({
          command: script,
          cwd: dir,
          maxLines: 12,
          truncate,
        })

        expect(res.passed).toBe(false)
        expect(res.exitCode).toBe(1)
        expect(res.timedOut).toBe(false)
        expect(res.truncated).toBe(true)
        expect(res.outputPath).toBeDefined()
        expect(res.output).toContain("TEST SUITE START")
        expect(res.output).toContain("ERROR: src/math.ts(12,5): Type string is not assignable to number")
        expect(res.output).toContain("Full output saved to:")

        const feedback = DoneCheck.formatFailure({
          command: "bun test",
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          timeoutMs: 60_000,
          output: res.output,
          outputPath: res.outputPath,
          attempt: 1,
          maxRetries: 2,
        })
        expect(feedback).toContain("attempt 1/2")
        expect(feedback).toContain("exited with code 1")
        expect(feedback).toContain("ERROR: src/math.ts(12,5)")
        expect(feedback).not.toContain("—")
        expect(feedback).not.toContain("–")
      } finally {
        yield* Effect.promise(() => fs.rm(dir, { recursive: true, force: true }))
      }
    }),
  )

  it.live("execute enforces bounded timeout on hanging verification commands", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "praex-done-timeout-")))
      try {
        const res = yield* DoneCheck.execute({
          command: "echo starting && sleep 10",
          cwd: dir,
          timeoutMs: 250,
        })
        expect(res.passed).toBe(false)
        expect(res.timedOut).toBe(true)
        const feedback = DoneCheck.formatFailure({
          command: "sleep 10",
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          timeoutMs: 250,
          output: res.output,
          attempt: 1,
          maxRetries: 2,
        })
        expect(feedback).toContain("timed out after 250 ms")
      } finally {
        yield* Effect.promise(() => fs.rm(dir, { recursive: true, force: true }))
      }
    }),
  )
})
