import { spawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { Effect } from "effect"
import { Shell } from "@opencode-ai/core/shell"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { MessageID, SessionID } from "./schema"
import { Sandbox } from "@/tool/sandbox"
import * as Truncate from "@/tool/truncate"

export const DEFAULT_MAX_RETRIES = 2
export const DEFAULT_TIMEOUT_MS = 60_000
export const DEFAULT_MAX_LINES = 200
export const DEFAULT_MAX_BYTES = 16 * 1024
const MAX_CAPTURED_BYTES = 2 * 1024 * 1024

const EDIT_TOOLS = new Set(["edit", "write", "apply_patch"])

export type DoneCheckConfig = {
  command: string
  max_retries?: number
  timeout_ms?: number
}

export type ShouldRunInput = {
  config?: DoneCheckConfig
  parentID?: SessionID
  agent: string
  atStepLimit: boolean
  orphan: boolean
  hasError: boolean
  isSummary: boolean
  retries: number
  messages: readonly SessionV1.WithParts[]
  realUserID: MessageID
}

export type RunResult = {
  passed: boolean
  exitCode: number | null
  timedOut: boolean
  output: string
  truncated: boolean
  outputPath?: string
}

export function turnEditedFiles(messages: readonly SessionV1.WithParts[], realUserID: MessageID): boolean {
  for (const msg of messages) {
    if (msg.info.role !== "assistant") continue
    if (msg.info.id <= realUserID) continue
    for (const part of msg.parts) {
      if (part.type !== "tool") continue
      if (!EDIT_TOOLS.has(part.tool)) continue
      if (part.state.status === "completed") return true
    }
  }
  return false
}

export function shouldRun(input: ShouldRunInput): boolean {
  if (!input.config?.command?.trim()) return false
  if (input.parentID) return false
  if (input.agent === "plan") return false
  if (input.atStepLimit) return false
  if (input.orphan) return false
  if (input.hasError) return false
  if (input.isSummary) return false
  const maxRetries = input.config.max_retries ?? DEFAULT_MAX_RETRIES
  if (input.retries >= maxRetries) return false
  return turnEditedFiles(input.messages, input.realUserID)
}

function runShellProcess(input: {
  spawnCommand: string
  spawnArgs: string[]
  cwd: string
  timeoutMs: number
  abort?: AbortSignal
}): Effect.Effect<{ exitCode: number | null; timedOut: boolean; output: string }> {
  return Effect.callback((resume) => {
    const isWin = process.platform === "win32"
    const env: NodeJS.ProcessEnv = { ...process.env, TERM: "dumb" }
    // Never leak local sidecar admin HTTP credentials into done_check commands.
    delete env.OPENCODE_SERVER_PASSWORD
    delete env.OPENCODE_SERVER_USERNAME

    const child = spawn(input.spawnCommand, input.spawnArgs, {
      cwd: input.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWin,
      windowsHide: true,
    })

    const chunks: Buffer[] = []
    let capturedBytes = 0
    let timedOut = false
    let settled = false

    const append = (chunk: Buffer) => {
      if (capturedBytes >= MAX_CAPTURED_BYTES) return
      const remaining = MAX_CAPTURED_BYTES - capturedBytes
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining)
      chunks.push(slice)
      capturedBytes += slice.length
    }

    child.stdout?.on("data", append)
    child.stderr?.on("data", append)

    const killTree = (signal: NodeJS.Signals) => {
      if (!child.pid) return
      if (isWin) {
        try {
          spawn("taskkill", ["/pid", String(child.pid), "/f", "/t"], {
            stdio: "ignore",
            windowsHide: true,
          })
        } catch {
          try {
            child.kill(signal)
          } catch {}
        }
        return
      }
      try {
        process.kill(-child.pid, signal)
      } catch {
        try {
          child.kill(signal)
        } catch {}
      }
    }

    let killTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleKill = () => {
      killTree("SIGTERM")
      killTimer = setTimeout(() => killTree("SIGKILL"), 500)
      killTimer.unref?.()
    }

    const timer = setTimeout(() => {
      timedOut = true
      scheduleKill()
    }, input.timeoutMs)
    timer.unref?.()

    const cleanupListeners = () => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (input.abort && onAbort) input.abort.removeEventListener("abort", onAbort)
    }

    const finish = (exitCode: number | null) => {
      if (settled) return
      settled = true
      cleanupListeners()
      resume(
        Effect.succeed({
          exitCode,
          timedOut,
          output: Buffer.concat(chunks).toString("utf-8"),
        }),
      )
    }

    const onAbort = () => {
      if (settled) return
      scheduleKill()
    }
    if (input.abort) {
      if (input.abort.aborted) {
        onAbort()
      } else {
        input.abort.addEventListener("abort", onAbort, { once: true })
      }
    }

    child.once("error", (err) => {
      chunks.push(Buffer.from(err.message, "utf-8"))
      finish(1)
    })
    child.once("close", (code) => {
      finish(code)
    })

    // Finalizer runs when the Effect fiber is interrupted, terminating the entire child process tree.
    return Effect.sync(() => {
      if (settled) return
      settled = true
      cleanupListeners()
      scheduleKill()
    })
  })
}

export const execute = Effect.fn("DoneCheck.execute")(function* (input: {
  command: string
  cwd: string
  shell?: string
  timeoutMs?: number
  maxLines?: number
  maxBytes?: number
  truncate?: Truncate.Interface
  sandbox?: { enabled: boolean; workspace?: string }
  abort?: AbortSignal
}) {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxLines = input.maxLines ?? DEFAULT_MAX_LINES
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES
  const shell = Shell.acceptable(input.shell)

  let spawnCommand = shell
  let spawnArgs = Shell.args(shell, input.command, input.cwd)
  if (input.sandbox?.enabled) {
    try {
      mkdirSync(Truncate.DIR, { recursive: true })
    } catch {
      // Ignore; Sandbox.buildBwrapArgs verifies existsSync before binding extraWritable.
    }
    const wrapped = Sandbox.wrapCommand({
      shell,
      command: input.command,
      cwd: input.cwd,
      workspace: input.sandbox.workspace ?? input.cwd,
      extraWritable: [Truncate.DIR],
    })
    if (wrapped.sandboxed) {
      spawnCommand = wrapped.command
      spawnArgs = wrapped.args
    } else if (wrapped.warning) {
      yield* Effect.logWarning(wrapped.warning)
    }
  }

  const raw = yield* runShellProcess({
    spawnCommand,
    spawnArgs,
    cwd: input.cwd,
    timeoutMs,
    abort: input.abort,
  })

  const passed = !raw.timedOut && raw.exitCode === 0
  if (passed) {
    return {
      passed: true,
      exitCode: 0,
      timedOut: false,
      output: raw.output,
      truncated: false,
    }
  }

  const trimmed = raw.output.trim()
  if (!trimmed) {
    return {
      passed: false,
      exitCode: raw.exitCode,
      timedOut: raw.timedOut,
      output: "(no output)",
      truncated: false,
    }
  }

  if (input.truncate) {
    const out = yield* input.truncate.output(trimmed, { maxLines, maxBytes, direction: "middle" })
    return {
      passed: false,
      exitCode: raw.exitCode,
      timedOut: raw.timedOut,
      output: out.content,
      truncated: out.truncated,
      ...(out.truncated ? { outputPath: out.outputPath } : {}),
    }
  }

  const kept = Truncate.clip(trimmed, maxLines, maxBytes)
  const output = kept.cut
    ? [kept.head, Truncate.divider(kept), kept.tail].filter(Boolean).join("\n\n")
    : kept.head
  return {
    passed: false,
    exitCode: raw.exitCode,
    timedOut: raw.timedOut,
    output,
    truncated: kept.cut,
  }
})

export function formatFailure(input: {
  command: string
  exitCode: number | null
  timedOut: boolean
  timeoutMs: number
  output: string
  outputPath?: string
  attempt: number
  maxRetries: number
}): string {
  const status = input.timedOut
    ? `timed out after ${input.timeoutMs} ms`
    : `exited with code ${input.exitCode ?? "unknown"}`
  const lines = [
    `The configured done_check command failed before completing this turn (attempt ${input.attempt}/${input.maxRetries}).`,
    `Command: ${input.command}`,
    `Result: ${status}`,
    ...(input.outputPath ? [`Full output saved to: ${input.outputPath}`] : []),
    "",
    "<done_check_output>",
    input.output,
    "</done_check_output>",
    "",
    "Fix the failure reported above, verify the fix, and then summarize your changes.",
  ]
  return lines.join("\n")
}

export * as DoneCheck from "./done-check"
