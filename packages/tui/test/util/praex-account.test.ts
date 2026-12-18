import { describe, expect, test } from "bun:test"
import { allowanceLine, leftShort, leftText, planLabel, resetsIn } from "../../src/util/praex-account"

describe("Praex allowance lines (10-22)", () => {
  const now = Date.parse("2026-10-22T19:00:00Z")

  test("plan, share left and reset time", () => {
    expect(
      allowanceLine({ signedIn: true, plan: "free", left: 0.623, resetsAt: "2026-10-23T00:00:00Z" }, now),
    ).toBe("Free plan · 62% of today's allowance left · resets in 5 h")
    expect(
      allowanceLine({ signedIn: false, guest: true, plan: "free", left: 0.75, resetsAt: "2026-10-23T00:00:00Z" }, now),
    ).toBe("Guest trial · 75% of today's allowance left · resets in 5 h")
    expect(allowanceLine({ signedIn: true, plan: "max" }, now)).toBe("Max plan")
  })

  test("edges: used up, under 1%, minutes, past reset", () => {
    expect(leftText(0)).toBe("today's allowance is used up")
    expect(leftText(0.004)).toBe("under 1% of today's allowance left")
    expect(resetsIn("2026-10-22T19:40:00Z", now)).toBe("40 min")
    expect(resetsIn("2026-10-22T18:00:00Z", now)).toBe("soon")
    expect(planLabel(undefined)).toBe("Praex plan")
  })
})

// 18 Dec: the note under the prompt was cut mid-word at 110 columns ("15% of today's allowa")
describe("the allowance note under the prompt is short", () => {
  test("percent left today", () => {
    expect(leftShort(0.154)).toBe("15% left today")
    expect(leftShort(0.004)).toBe("under 1% left today")
    expect(leftShort(0)).toBe("today's allowance is used up")
  })
})

