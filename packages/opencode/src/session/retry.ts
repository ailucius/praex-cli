import type { NamedError } from "@opencode-ai/core/util/error"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Cause, Clock, Duration, Effect, Schedule } from "effect"
import { MessageV2 } from "./message-v2"
import { iife } from "@/util/iife"
import { isRecord } from "@/util/record"

export type Err = ReturnType<NamedError["toObject"]>

// Praex: no upstream Zen/Go upsell (opencode.ai/go). These limits come from a provider the user
// connected, so they are reported in plain words, without a subscribe link or action.
export const GO_UPSELL_MESSAGE = "Free usage limit reached"
export type RetryReason = "free_tier_limit" | "account_rate_limit" | (string & {})

export type Retryable = {
  message: string
  action?: {
    reason: RetryReason
    provider: string
    title: string
    message: string
    label: string
    link?: string
  }
}

export const RETRY_INITIAL_DELAY = 2000
export const RETRY_BACKOFF_FACTOR = 2
export const RETRY_MAX_DELAY_NO_HEADERS = 30_000 // 30 seconds
// A server's retry-after is honoured up to a minute; a longer hint means "not soon", and the
// attempt cap below ends the turn instead of sleeping for hours (10-20 audit F2).
export const RETRY_MAX_DELAY = 60_000
// Transient failures (5xx, offline, rate limits) get this many retries, then the error is shown
// and `praex run` exits.
export const RETRY_MAX_ATTEMPTS = 5
// A Praex model waking on demand answers "waking up" / "warming up" with retry-after 60 until it is
// live (usually ~15 minutes), so that one case polls longer.
export const RETRY_MAX_ATTEMPTS_WAKE = 30
// An empty reply from the Praex gateway is asked again twice only: each ask can hold the model for minutes when the
// reply runs to the output limit with nothing visible in it.
export const RETRY_MAX_ATTEMPTS_EMPTY = 2

function cap(ms: number) {
  return Math.min(ms, RETRY_MAX_DELAY)
}

export function delay(attempt: number, error?: SessionV1.APIError) {
  if (error) {
    const headers = error.data.responseHeaders
    if (headers) {
      const retryAfterMs = headers["retry-after-ms"]
      if (retryAfterMs) {
        const parsedMs = Number.parseFloat(retryAfterMs)
        if (!Number.isNaN(parsedMs)) {
          return cap(parsedMs)
        }
      }

      const retryAfter = headers["retry-after"]
      if (retryAfter) {
        const parsedSeconds = Number.parseFloat(retryAfter)
        if (!Number.isNaN(parsedSeconds)) {
          // convert seconds to milliseconds
          return cap(Math.ceil(parsedSeconds * 1000))
        }
        // Try parsing as HTTP date format
        const parsed = Date.parse(retryAfter) - Date.now()
        if (!Number.isNaN(parsed) && parsed > 0) {
          return cap(Math.ceil(parsed))
        }
      }
    }
  }

  return cap(Math.min(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1), RETRY_MAX_DELAY_NO_HEADERS))
}

// Praex gateway: a failed GPU start ("Faber II could not start: GPU capacity is full…") or a spent
// monthly wake budget will not clear in 60s, and every retry asks for the GPU again. Waking/warming
// messages stay retryable: the wake path relies on the CLI polling until the model is live.
// The daily allowance, the guest trial limit and a spent daily wake budget reset at midnight, and a
// sign-in prompt needs the user: retrying only hits the gateway again (10-20 audit F2).
const PRAEX_FINAL =
  /\bcould not start\b|used (?:this month's|today's) capacity|allowance reached|trial limit reached|sign in required/i
const PRAEX_WAKE = /\b(?:waking|warming) up\b/i
// "Too many of your requests are running at once" clears as soon as one of them ends (a second window, a
// subagent fan-out, a title call), so it is worth waiting for although the gateway sends no retry-after with it.
const PRAEX_BUSY = /requests are running at once/i
// The gateway's empty-reply answer ("Praex didn't answer this time. Try again in a moment.") is an error frame inside
// a 200 stream: by the time it gets here it has no status and no code, only the message. The gateway has already
// asked the model twice; a fresh ask usually gets an answer, and without one a headless run ended mid-task.
const PRAEX_EMPTY = /\bdidn't answer this time\b/i
const PRAEX_EMPTY_RETRY = "Praex didn't answer"
// Machine codes that need the user (start a new chat, fix the payment, sign in), whatever the status.
const FINAL_CODES = new Set([
  "allowance_exceeded",
  "context_length_exceeded",
  "payment_past_due",
  "deletion_pending",
  "insufficient_quota",
  "invalid_api_key",
])

function errorCode(body: string | undefined) {
  const json = parseJSON(body)
  const code = json?.error?.code ?? json?.code
  return typeof code === "string" ? code : undefined
}

export function retryable(error: Err, provider: string): Retryable | undefined {
  // context overflow errors should not be retried
  if (SessionV1.ContextOverflowError.isInstance(error)) return undefined
  if (SessionV1.APIError.isInstance(error)) {
    if (provider === "praex-cloud" && PRAEX_FINAL.test(error.data.message)) return undefined
    const status = error.data.statusCode
    // auth and account errors never clear on their own
    if (status === 401 || status === 403) return undefined
    const code = errorCode(error.data.responseBody)
    if (code && FINAL_CODES.has(code)) return undefined
    // The gateway sends retry-after on every 429 that is worth waiting for (fleet restart, plan
    // lookup); one without it is a quota answer.
    if (provider === "praex-cloud" && status === 429 && !retryHint(error) && !PRAEX_BUSY.test(error.data.message))
      return undefined
    // 5xx errors are transient server failures and should always be retried,
    // even when the provider SDK doesn't explicitly mark them as retryable.
    if (!error.data.isRetryable && !(status !== undefined && status >= 500)) return undefined
    if (error.data.responseBody?.includes("FreeUsageLimitError")) {
      return { message: GO_UPSELL_MESSAGE }
    }
    if (error.data.responseBody?.includes("GoUsageLimitError")) {
      const body = parseJSON(error.data.responseBody)
      const limitName = str(body?.metadata?.limitName)
      const retryAfter = num(error.data.responseHeaders?.["retry-after"])
      const resetIn = iife(() => {
        if (retryAfter === undefined) return ""
        const seconds = Math.max(0, Math.ceil(retryAfter))
        const days = Math.floor(seconds / 86_400)
        const hours = Math.floor((seconds % 86_400) / 3_600)
        const minutes = Math.ceil((seconds % 3_600) / 60)
        const unit = (value: number, name: string) => `${value} ${name}${value === 1 ? "" : "s"}`

        if (days > 0) return hours > 0 ? `${unit(days, "day")} ${unit(hours, "hour")}` : unit(days, "day")
        if (hours > 0) return minutes > 0 ? `${unit(hours, "hour")} ${unit(minutes, "minute")}` : unit(hours, "hour")
        return minutes > 0 ? unit(minutes, "minute") : "less than a minute"
      })

      return { message: `${limitName ? `${limitName} usage limit` : "Usage limit"} reached. It will reset in ${resetIn}.` }
    }
    return { message: error.data.message.includes("Overloaded") ? "Provider is overloaded" : error.data.message }
  }

  // Check for rate limit patterns in plain text error messages
  const msg = isRecord(error.data) ? error.data.message : undefined
  if (typeof msg === "string") {
    if (provider === "praex-cloud" && PRAEX_EMPTY.test(msg)) return { message: PRAEX_EMPTY_RETRY }
    const lower = msg.toLowerCase()
    if (
      lower.includes("rate increased too quickly") ||
      lower.includes("rate limit") ||
      lower.includes("too many requests")
    ) {
      return { message: msg }
    }
  }

  const json = parseJSON(msg)
  if (!json || typeof json !== "object") return undefined
  const code = typeof json.code === "string" ? json.code : ""

  if (json.type === "error" && json.error?.type === "too_many_requests") {
    return { message: "Too Many Requests" }
  }
  if (code.includes("exhausted") || code.includes("unavailable")) {
    return { message: "Provider is overloaded" }
  }
  if (json.type === "error" && typeof json.error?.code === "string" && json.error.code.includes("rate_limit")) {
    return { message: "Rate Limited" }
  }
  return undefined
}

function retryHint(error: SessionV1.APIError) {
  const headers = error.data.responseHeaders
  return Boolean(headers?.["retry-after"] || headers?.["retry-after-ms"])
}

function str(value: unknown) {
  if (value === undefined || value === null) return ""
  return String(value)
}

function num(value: unknown) {
  const parsed = Number.parseFloat(str(value))
  if (Number.isNaN(parsed)) return undefined
  return parsed
}

function parseJSON(value: unknown) {
  return iife(() => {
    try {
      if (typeof value !== "string") return undefined
      return JSON.parse(value)
    } catch {
      return undefined
    }
  })
}

// How many times one kind of failure is retried before the error is shown.
export function maxAttempts(provider: string, retry: Retryable) {
  if (provider !== "praex-cloud") return RETRY_MAX_ATTEMPTS
  if (PRAEX_WAKE.test(retry.message)) return RETRY_MAX_ATTEMPTS_WAKE
  if (retry.message === PRAEX_EMPTY_RETRY) return RETRY_MAX_ATTEMPTS_EMPTY
  return RETRY_MAX_ATTEMPTS
}

export function policy(opts: {
  provider: string
  parse: (error: unknown) => Err
  set: (input: { attempt: number; message: string; action?: Retryable["action"]; next: number }) => Effect.Effect<void>
}) {
  return Schedule.fromStepWithMetadata(
    Effect.succeed((meta: Schedule.InputMetadata<unknown>) => {
      const error = opts.parse(meta.input)
      const retry = retryable(error, opts.provider)
      if (!retry) return Cause.done(meta.attempt)
      if (meta.attempt > maxAttempts(opts.provider, retry)) return Cause.done(meta.attempt)
      return Effect.gen(function* () {
        const wait = delay(meta.attempt, SessionV1.APIError.isInstance(error) ? error : undefined)
        const now = yield* Clock.currentTimeMillis
        yield* opts.set({
          attempt: meta.attempt,
          message: retry.message,
          action: retry.action,
          next: now + wait,
        })
        return [meta.attempt, Duration.millis(wait)] as [number, Duration.Duration]
      })
    }),
  )
}

export * as SessionRetry from "./retry"
