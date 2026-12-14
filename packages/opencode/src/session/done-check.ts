import { spawn } from "node:child_process"
import { Effect } from "effect"
import { Shell } from "@opencode-ai/core/shell"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { MessageID, SessionID } from "./schema"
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
  command: string
  cwd: string
  shell: string
  timeoutMs: number
}): Promise<{ exitCode: number | null; timedOut: boolean; output: string }> {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32"
    const args = isWin && Shell.ps(input.shell)
      ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", input.command]
      : ["-c", input.command]

    const child = spawn(input.shell, args, {
      cwd: input.cwd,
      env: { ...process.env, TERM: "dumb" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWin,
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
      try {
        if (!isWin) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch {
        try {
          child.kill(signal)
        } catch {}
      }
    }

    let killTimer: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(() => {
      timedOut = true
      killTree("SIGTERM")
      killTimer = setTimeout(() => killTree("SIGKILL"), 500)
      killTimer.unref?.()
    }, input.timeoutMs)
    timer.unref?.()

    const finish = (exitCode: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolve({
        exitCode,
        timedOut,
        output: Buffer.concat(chunks).toString("utf-8"),
      })
    }

    child.once("error", (err) => {
      chunks.push(Buffer.from(err.message, "utf-8"))
      finish(1)
    })
    child.once("close", (code) => {
      finish(code)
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
}) {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxLines = input.maxLines ?? DEFAULT_MAX_LINES
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES
  const shell = Shell.acceptable(input.shell)

  const raw = yield* Effect.promise(() =>
    runShellProcess({
      command: input.command,
      cwd: input.cwd,
      shell,
      timeoutMs,
    }),
  )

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
