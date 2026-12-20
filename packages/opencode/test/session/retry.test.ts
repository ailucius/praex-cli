import { describe, expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { NamedError } from "@opencode-ai/core/util/error"
import { APICallError } from "ai"
import { setTimeout as sleep } from "node:timers/promises"
import { Effect, Layer, Schedule, Schema } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { SessionRetry } from "../../src/session/retry"
import { MessageV2 } from "../../src/session/message-v2"
import { ProviderError } from "../../src/provider/error"
import { SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { testEffect } from "../lib/effect"
import { ProviderV2 } from "@opencode-ai/core/provider"

const providerID = ProviderV2.ID.make("test")
const retryProvider = "test"
const it = testEffect(Layer.mergeAll(SessionStatus.defaultLayer, CrossSpawnSpawner.defaultLayer))

function apiError(headers?: Record<string, string>): SessionV1.APIError {
  return Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
    new SessionV1.APIError({
      message: "boom",
      isRetryable: true,
      responseHeaders: headers,
    }).toObject(),
  )
}

function wrap(message: unknown): ReturnType<NamedError["toObject"]> {
  return { name: "", data: { message } }
}

describe("session.retry.delay", () => {
  test("caps delay at 30 seconds when headers missing", () => {
    const error = apiError()
    const delays = Array.from({ length: 10 }, (_, index) => SessionRetry.delay(index + 1, error))
    expect(delays).toStrictEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000, 30000, 30000])
  })

  test("prefers retry-after-ms when shorter than exponential", () => {
    const error = apiError({ "retry-after-ms": "1500" })
    expect(SessionRetry.delay(4, error)).toBe(1500)
  })

  test("uses retry-after seconds when reasonable", () => {
    const error = apiError({ "retry-after": "30" })
    expect(SessionRetry.delay(3, error)).toBe(30000)
  })

  test("accepts http-date retry-after values", () => {
    const date = new Date(Date.now() + 20000).toUTCString()
    const error = apiError({ "retry-after": date })
    const d = SessionRetry.delay(1, error)
    expect(d).toBeGreaterThanOrEqual(19000)
    expect(d).toBeLessThanOrEqual(20000)
  })

  test("ignores invalid retry hints", () => {
    const error = apiError({ "retry-after": "not-a-number" })
    expect(SessionRetry.delay(1, error)).toBe(2000)
  })

  test("ignores malformed date retry hints", () => {
    const error = apiError({ "retry-after": "Invalid Date String" })
    expect(SessionRetry.delay(1, error)).toBe(2000)
  })

  test("ignores past date retry hints", () => {
    const pastDate = new Date(Date.now() - 5000).toUTCString()
    const error = apiError({ "retry-after": pastDate })
    expect(SessionRetry.delay(1, error)).toBe(2000)
  })

  test("honours retry-after up to 60 seconds, never longer", () => {
    expect(SessionRetry.delay(1, apiError({ "retry-after": "50" }))).toBe(50000)
    expect(SessionRetry.delay(1, apiError({ "retry-after-ms": "700000" }))).toBe(60000)
    expect(SessionRetry.delay(1, apiError({ "retry-after-ms": "999999999999" }))).toBe(SessionRetry.RETRY_MAX_DELAY)
  })

  test("headers without a retry hint still cap backoff at 30 seconds", () => {
    const error = apiError({ "content-type": "application/json" })
    expect(SessionRetry.delay(20, error)).toBe(30000)
  })

  it.instance("policy updates retry status and increments attempts", () =>
    Effect.gen(function* () {
      const sessionID = SessionID.make("session-retry-test")
      const error = apiError({ "retry-after-ms": "0" })
      const status = yield* SessionStatus.Service

      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          parse: Schema.decodeUnknownSync(SessionV1.APIError.Schema),
          set: (info) =>
            status.set(sessionID, {
              type: "retry",
              attempt: info.attempt,
              message: info.message,
              next: info.next,
            }),
        }),
      )
      yield* step(error)
      yield* step(error)

      expect(yield* status.get(sessionID)).toMatchObject({
        type: "retry",
        attempt: 2,
        message: "boom",
      })
    }),
  )
})

describe("session.retry.retryable", () => {
  test("maps too_many_requests json messages", () => {
    const error = wrap(JSON.stringify({ type: "error", error: { type: "too_many_requests" } }))
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "Too Many Requests" })
  })

  test("maps overloaded provider codes", () => {
    const error = wrap(JSON.stringify({ code: "resource_exhausted" }))
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "Provider is overloaded" })
  })

  test("does not retry unknown json messages", () => {
    const error = wrap(JSON.stringify({ error: { message: "no_kv_space" } }))
    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
  })

  test("does not throw on numeric error codes", () => {
    const error = wrap(JSON.stringify({ type: "error", error: { code: 123 } }))
    const result = SessionRetry.retryable(error, retryProvider)
    expect(result).toBeUndefined()
  })

  test("returns undefined for non-json message", () => {
    const error = wrap("not-json")
    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
  })

  test("retries plain text rate limit errors from Alibaba", () => {
    const msg =
      "Upstream error from Alibaba: Request rate increased too quickly. To ensure system stability, please adjust your client logic to scale requests more smoothly over time."
    const error = wrap(msg)
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: msg })
  })

  test("retries plain text rate limit errors", () => {
    const msg = "Rate limit exceeded, please try again later"
    const error = wrap(msg)
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: msg })
  })

  test("retries too many requests in plain text", () => {
    const msg = "Too many requests, please slow down"
    const error = wrap(msg)
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: msg })
  })

  test("retries transport timeout errors", () => {
    const request = MessageV2.fromError(new ProviderError.HeaderTimeoutError(10000), { providerID })
    expect(SessionV1.APIError.isInstance(request)).toBe(true)
    expect(SessionRetry.retryable(request, retryProvider)).toEqual({
      message: "Provider response headers timed out after 10000ms",
    })
  })

  test("retries websocket stream transport errors", () => {
    const request = MessageV2.fromError(
      new ProviderError.ResponseStreamError("WebSocket closed before response.completed (code 1006: Connection ended)"),
      { providerID },
    )
    expect(SessionV1.APIError.isInstance(request)).toBe(true)
    expect(SessionRetry.retryable(request, retryProvider)).toEqual({
      message: "WebSocket closed before response.completed (code 1006: Connection ended)",
    })
  })

  test("does not retry context overflow errors", () => {
    const error = new SessionV1.ContextOverflowError({
      message: "Input exceeds context window of this model",
      responseBody: '{"error":{"code":"context_length_exceeded"}}',
    }).toObject()

    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
  })

  test("retries 500 errors even when isRetryable is false", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Internal server error",
        isRetryable: false,
        statusCode: 500,
        responseBody: '{"type":"api_error","message":"Internal server error"}',
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "Internal server error" })
  })

  test("retries 502 bad gateway errors", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Bad gateway",
        isRetryable: false,
        statusCode: 502,
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "Bad gateway" })
  })

  test("retries 503 service unavailable errors", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Service unavailable",
        isRetryable: false,
        statusCode: 503,
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "Service unavailable" })
  })

  test("praex-cloud: a model that could not start is final; waking up keeps retrying", () => {
    const gateway = (message: string) =>
      Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
        new SessionV1.APIError({ message, isRetryable: false, statusCode: 503, responseHeaders: { "retry-after": "60" } }).toObject(),
      )
    const full = gateway("Faber II could not start: GPU capacity is full. Try again in a few minutes.")
    expect(SessionRetry.retryable(full, "praex-cloud")).toBeUndefined()
    expect(SessionRetry.retryable(gateway("Faber II has used this month's capacity. Back on the 1st."), "praex-cloud")).toBeUndefined()
    expect(SessionRetry.retryable(gateway("Faber II is waking up, usually live in ~15 minutes."), "praex-cloud")).toEqual({
      message: "Faber II is waking up, usually live in ~15 minutes.",
    })
    // other providers keep upstream behaviour
    expect(SessionRetry.retryable(full, retryProvider)).toBeDefined()
  })

  test("praex-cloud: allowance, trial limit and daily capacity are final; quota 429s are not retried", () => {
    const gateway = (message: string, status: number, headers?: Record<string, string>, code?: string) =>
      Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
        new SessionV1.APIError({
          message,
          isRetryable: true,
          statusCode: status,
          responseHeaders: headers,
          responseBody: JSON.stringify({ error: { message, type: "praex_gateway", ...(code ? { code } : {}) } }),
        }).toObject(),
      )
    const final = [
      gateway("Daily allowance reached (200000 tokens). Resets at midnight UTC. Upgrade at praex.ai for more.", 429),
      gateway("Free trial limit reached. Sign in to keep chatting free every day.", 429),
      gateway("Faber II has used today's capacity for you. Back tomorrow.", 503, { "retry-after": "60" }),
      gateway("Some other quota answer", 429),
    ]
    for (const e of final) expect(SessionRetry.retryable(e, "praex-cloud")).toBeUndefined()
    // the busy refusal clears when one of the user's own requests ends: retried although it names no time
    expect(
      SessionRetry.retryable(gateway("Too many of your requests are running at once. Let one finish first.", 429), "praex-cloud"),
    ).toBeDefined()
    // a 429 that says when to come back (fleet restart) keeps retrying
    expect(SessionRetry.retryable(gateway("Restarting, back in a minute.", 429, { "retry-after": "60" }), "praex-cloud")).toBeDefined()
    // 5xx keeps retrying (bounded by the policy)
    expect(SessionRetry.retryable(gateway("Something went wrong", 500), "praex-cloud")).toBeDefined()
  })

  test("auth, payment, deletion and context errors are never retried, on any provider", () => {
    const e = (status: number, code?: string) =>
      Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
        new SessionV1.APIError({
          message: "nope",
          isRetryable: true,
          statusCode: status,
          responseBody: JSON.stringify({ error: { message: "nope", ...(code ? { code } : {}) } }),
        }).toObject(),
      )
    expect(SessionRetry.retryable(e(401), retryProvider)).toBeUndefined()
    expect(SessionRetry.retryable(e(403), retryProvider)).toBeUndefined()
    expect(SessionRetry.retryable(e(409, "payment_past_due"), "praex-cloud")).toBeUndefined()
    expect(SessionRetry.retryable(e(409, "deletion_pending"), "praex-cloud")).toBeUndefined()
    expect(SessionRetry.retryable(e(400, "context_length_exceeded"), "praex-cloud")).toBeUndefined()
    expect(SessionRetry.retryable(e(503), retryProvider)).toBeDefined()
  })

  test("policy gives up after the attempt cap; a waking Praex model polls longer", async () => {
    const run = async (provider: string, error: SessionV1.APIError, steps: number) => {
      const step = await Effect.runPromise(
        Schedule.toStepWithMetadata(
          SessionRetry.policy({
            provider,
            parse: Schema.decodeUnknownSync(SessionV1.APIError.Schema),
            set: () => Effect.void,
          }),
        ),
      )
      let done = 0
      for (let i = 1; i <= steps; i++) {
        const exit = await Effect.runPromiseExit(step(error))
        if (exit._tag === "Failure") {
          done = i
          break
        }
      }
      return done
    }
    const offline = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({ message: "Cannot connect to API", isRetryable: true, responseHeaders: { "retry-after-ms": "0" } }).toObject(),
    )
    // attempts 1..5 retry, the 6th failure ends the turn
    expect(await run(retryProvider, offline, 10)).toBe(SessionRetry.RETRY_MAX_ATTEMPTS + 1)
    const waking = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Faber II is waking up, usually live in ~15 minutes.",
        isRetryable: false,
        statusCode: 503,
        responseHeaders: { "retry-after-ms": "0" },
      }).toObject(),
    )
    expect(await run("praex-cloud", waking, 40)).toBe(SessionRetry.RETRY_MAX_ATTEMPTS_WAKE + 1)
  })

  // The error as a headless run printed it: the gateway's empty-reply answer is an error frame inside a 200
  // stream, so it arrives with no status and no code, only the message (JSON-encoded once more on the way).
  const emptyReply: ReturnType<NamedError["toObject"]> = {
    name: "UnknownError",
    data: { message: JSON.stringify("Praex didn't answer this time. Try again in a moment.") },
  }

  test("praex-cloud: an empty reply from the gateway is asked again; other providers are left alone", () => {
    expect(SessionRetry.retryable(emptyReply, "praex-cloud")).toStrictEqual({ message: "Praex didn't answer" })
    expect(SessionRetry.retryable(emptyReply, retryProvider)).toBeUndefined()
  })

  test("an empty reply is asked again twice, then the error is shown", () => {
    const retry = SessionRetry.retryable(emptyReply, "praex-cloud")!
    // attempts 1 and 2 retry, the 3rd empty reply ends the turn: each ask can hold the model for minutes
    expect(SessionRetry.RETRY_MAX_ATTEMPTS_EMPTY).toBe(2)
    expect(SessionRetry.maxAttempts("praex-cloud", retry)).toBe(SessionRetry.RETRY_MAX_ATTEMPTS_EMPTY)
    // the caps of other failures are unchanged
    expect(SessionRetry.maxAttempts("praex-cloud", { message: "Faber II is waking up" })).toBe(SessionRetry.RETRY_MAX_ATTEMPTS_WAKE)
    expect(SessionRetry.maxAttempts("praex-cloud", { message: "Provider is overloaded" })).toBe(SessionRetry.RETRY_MAX_ATTEMPTS)
    expect(SessionRetry.maxAttempts(retryProvider, retry)).toBe(SessionRetry.RETRY_MAX_ATTEMPTS)
  })

  test("does not retry 4xx errors when isRetryable is false", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Bad request",
        isRetryable: false,
        statusCode: 400,
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
  })

  test("retries ZlibError decompression failures", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Response decompression failed",
        isRetryable: true,
        metadata: { code: "ZlibError" },
      }).toObject(),
    )

    const retryable = SessionRetry.retryable(error, retryProvider)
    expect(retryable).toBeDefined()
    expect(retryable).toEqual({ message: "Response decompression failed" })
  })

  test("maps free limits to a plain message, without the Go upsell", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Free usage exceeded",
        isRetryable: true,
        statusCode: 429,
        responseBody: JSON.stringify({
          type: "error",
          error: { type: "FreeUsageLimitError", message: "Free usage exceeded" },
        }),
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, "opencode")).toEqual({ message: SessionRetry.GO_UPSELL_MESSAGE })
  })

  test("maps Go subscription limits to a reset time, without the workspace upsell", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Subscription quota exceeded. You can continue using free models.",
        isRetryable: true,
        statusCode: 429,
        responseHeaders: {
          "retry-after": "19380",
        },
        responseBody: JSON.stringify({
          type: "error",
          error: {
            type: "GoUsageLimitError",
            message: "Subscription quota exceeded. You can continue using free models.",
          },
          metadata: {
            workspace: "wrk_01K6XGM22R6FM8JVABE9XDQXGH",
            limitName: "5 hour",
          },
        }),
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, "opencode-go")).toEqual({
      message: "5 hour usage limit reached. It will reset in 5 hours 23 minutes.",
    })
  })

  test("maps Go subscription limits without limit metadata", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Subscription quota exceeded. You can continue using free models.",
        isRetryable: true,
        statusCode: 429,
        responseHeaders: {
          "retry-after": "900",
        },
        responseBody: JSON.stringify({
          type: "error",
          error: {
            type: "GoUsageLimitError",
            message: "Subscription quota exceeded. You can continue using free models.",
          },
          metadata: {
            workspace: "wrk_01K6XGM22R6FM8JVABE9XDQXGH",
          },
        }),
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, "opencode-go")?.message).toBe("Usage limit reached. It will reset in 15 minutes.")
  })
})

describe("session.message-v2.fromError", () => {
  test.concurrent(
    "converts ECONNRESET socket errors to retryable APIError",
    async () => {
      using server = Bun.serve({
        port: 0,
        idleTimeout: 8,
        async fetch(_req) {
          return new Response(
            new ReadableStream({
              async pull(controller) {
                controller.enqueue("Hello,")
                await sleep(10000)
                controller.enqueue(" World!")
                controller.close()
              },
            }),
            { headers: { "Content-Type": "text/plain" } },
          )
        },
      })

      const error = await fetch(new URL("/", server.url.origin))
        .then((res) => res.text())
        .catch((e) => e)

      const result = MessageV2.fromError(error, { providerID })

      expect(SessionV1.APIError.isInstance(result)).toBe(true)
      if (!SessionV1.APIError.isInstance(result)) throw new Error("expected APIError")
      expect(result.data.isRetryable).toBe(true)
      expect(result.data.message).toBe("Connection reset by server")
      expect(result.data.metadata?.code).toBe("ECONNRESET")
      expect(result.data.metadata?.message).toInclude("socket connection")
    },
    15_000,
  )

  test("ECONNRESET socket error is retryable", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Connection reset by server",
        isRetryable: true,
        metadata: { code: "ECONNRESET", message: "The socket connection was closed unexpectedly" },
      }).toObject(),
    )

    const retryable = SessionRetry.retryable(error, retryProvider)
    expect(retryable).toBeDefined()
    expect(retryable).toEqual({ message: "Connection reset by server" })
  })

  test("marks OpenAI 404 status codes as retryable", () => {
    const error = new APICallError({
      message: "boom",
      url: "https://api.openai.com/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 404,
      responseHeaders: { "content-type": "application/json" },
      responseBody: '{"error":"boom"}',
      isRetryable: false,
    })
    const result = MessageV2.fromError(error, { providerID: ProviderV2.ID.make("openai") })
    if (!SessionV1.APIError.isInstance(result)) throw new Error("expected APIError")
    expect(result.data.isRetryable).toBe(true)
  })

  test("converts OpenAI server_error stream chunks to retryable APIError", () => {
    const result = MessageV2.fromError(
      {
        message: JSON.stringify({
          type: "error",
          sequence_number: 2,
          error: {
            type: "server_error",
            code: "server_error",
            message: "An error occurred while processing your request.",
            param: null,
          },
        }),
      },
      { providerID: ProviderV2.ID.make("openai") },
    )

    expect(SessionV1.APIError.isInstance(result)).toBe(true)
    if (!SessionV1.APIError.isInstance(result)) throw new Error("expected APIError")
    expect(result.data.isRetryable).toBe(true)
    expect(SessionRetry.retryable(result, retryProvider)).toEqual({
      message: "An error occurred while processing your request.",
    })
  })
})
