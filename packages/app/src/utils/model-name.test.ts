import { describe, expect, test } from "bun:test"
import { isFreePlan, splitModelName } from "./model-name"

describe("splitModelName", () => {
  test("splits a Praex name into model and plan", () => {
    expect(splitModelName("Velox III · free")).toEqual({ name: "Velox III", plan: "free" })
    expect(splitModelName("Lucia III · Max")).toEqual({ name: "Lucia III", plan: "Max" })
  })

  test("a name without a plan stays whole", () => {
    expect(splitModelName("Claude Sonnet 5.5")).toEqual({ name: "Claude Sonnet 5.5" })
    expect(splitModelName("Faber II · ")).toEqual({ name: "Faber II ·" })
  })

  test("only the first dot separates the plan", () => {
    expect(splitModelName("A · b · c")).toEqual({ name: "A", plan: "b · c" })
  })
})

describe("isFreePlan", () => {
  test("free in any case", () => {
    expect(isFreePlan("free")).toBe(true)
    expect(isFreePlan("Free")).toBe(true)
    expect(isFreePlan("Pro")).toBe(false)
    expect(isFreePlan(undefined)).toBe(false)
  })
})
