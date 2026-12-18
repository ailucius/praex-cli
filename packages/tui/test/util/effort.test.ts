import { describe, expect, test } from "bun:test"
import { effortLabel, effortOrder, effortTitle } from "../../src/util/effort"

// 18 Dec: the founder looked for /effort and could not find it: the command was called /variants, the picker
// "Model variant", and switching thinking off read "effort none".
describe("effort wording", () => {
  test("the level reads as a person would say it", () => {
    expect(effortLabel("none")).toBe("off")
    expect(effortLabel("xhigh")).toBe("extra high")
    expect(effortLabel("low")).toBe("low")
    expect(effortLabel("medium")).toBe("medium")
    expect(effortLabel("high")).toBe("high")
    // a level this build has never heard of is shown as the model names it
    expect(effortLabel("minimal")).toBe("minimal")
    expect(effortLabel("Max")).toBe("max")
  })

  test("no level chosen says nothing", () => {
    expect(effortLabel(undefined)).toBe("")
    expect(effortLabel("")).toBe("")
    expect(effortLabel("default")).toBe("")
  })

  test("the picker's rows start with a capital", () => {
    expect(effortTitle("none")).toBe("Off")
    expect(effortTitle("xhigh")).toBe("Extra high")
    expect(effortTitle("low")).toBe("Low")
  })

  test("the picker lists off first, then the levels in the model's own order", () => {
    expect(effortOrder(["low", "medium", "high", "none"])).toEqual(["none", "low", "medium", "high"])
    expect(effortOrder(["high", "minimal"])).toEqual(["high", "minimal"])
    expect(effortOrder([])).toEqual([])
  })
})
