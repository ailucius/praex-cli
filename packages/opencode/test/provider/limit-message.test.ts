import { describe, expect, test } from "bun:test"
import { APICallError } from "ai"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ProviderError } from "../../src/provider/error"
import { limitMessage } from "../../src/provider/limit-message"

const now = new Date("2026-12-31T11:19:47Z")
const free = "Daily allowance reached (500000 tokens). Resets at midnight UTC. Upgrade at praex.ai for more."
const pro = "Daily allowance reached (2500000 tokens). Resets at midnight UTC."

describe("the day's limit on Praex's own models", () => {
  test("says when it starts over in the user's own time, and what works until then", () => {
    const text = limitMessage(free, now, "Europe/Sarajevo")
    expect(text).toBe(
      "You've used today's free Praex limit. It starts over at 01:00. Until then your own API key or a local model still works, and Praex Pro gives you more: praex.ai",
    )
    expect(limitMessage(free, now, "America/Los_Angeles")).toContain("It starts over at 16:00.")
    expect(limitMessage(free, now, "Asia/Kolkata")).toContain("It starts over at 05:30.")
  })

  test("a paying user is not told to upgrade", () => {
    expect(limitMessage(pro, now, "Europe/Sarajevo")).toBe(
      "You've used today's Praex limit. It starts over at 01:00. Until then your own API key or a local model still works.",
    )
  })

  test("only Praex's own answer with this code is reworded", () => {
    const parse = (provider: string, code: string) => {
      const responseBody = JSON.stringify({ error: { message: free, code } })
      const error = new APICallError({
        message: free,
        url: "https://api.praex.ai/v1/chat/completions",
        requestBodyValues: {},
        statusCode: 429,
        responseBody,
        isRetryable: true,
      })
      return ProviderError.parseAPICallError({ providerID: ProviderV2.ID.make(provider), error })
    }
    expect(parse("praex-cloud", "allowance_exceeded").message).toStartWith("You've used today's free Praex limit.")
    expect(parse("praex-cloud", "allowance_exceeded")).toMatchObject({ type: "api_error", statusCode: 429 })
    expect(parse("praex-cloud", "rate_limited").message).toBe(free)
    expect(parse("my-gateway", "allowance_exceeded").message).toBe(free)
  })
})
