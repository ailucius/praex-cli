import { describe, expect, test } from "bun:test"
import { bar, contextBreakdown } from "../../src/util/context-breakdown"
import { contextUsage } from "../../src/util/context-usage"

const user = (id: string) => ({ id, role: "user" }) as any
const assistant = (id: string, input: number, output: number, extra: Record<string, unknown> = {}) =>
  ({
    id,
    role: "assistant",
    parentID: "",
    tokens: { input, output, reasoning: 0, cache: { read: 0, write: 0 } },
    ...extra,
  }) as any
const text = (value: string, extra: Record<string, unknown> = {}) => ({ type: "text", text: value, ...extra }) as any
const tool = (input: unknown, output: string, compacted = false) =>
  ({
    type: "tool",
    state: { status: "completed", input, output, time: { start: 0, end: 1, ...(compacted ? { compacted: 2 } : {}) } },
  }) as any
const tokens = (result: ReturnType<typeof contextBreakdown>, id: string) =>
  result?.categories.find((item) => item.id === id)?.tokens

describe("context breakdown", () => {
  test("the total is the footer's number, and the rows add up to it", () => {
    const messages = [user("m1"), assistant("m2", 11_000, 1_000)]
    const parts = {
      m1: [text("a".repeat(400))],
      m2: [text("b".repeat(800)), tool({ path: "calc.py" }, "c".repeat(4_000))],
    }
    const result = contextBreakdown({ messages, parts, limit: 131_072 })!
    expect(result.label).toBe(contextUsage([messages[1]], 131_072)!.label)
    expect(result.label).toBe("12.0K of 131.1K")
    expect(result.total).toBe(12_000)
    expect(result.free).toBe(119_072)
    expect(tokens(result, "messages")).toBe(300)
    expect(tokens(result, "tools")).toBe(1_005)
    expect(tokens(result, "files")).toBe(0)
    // what is left of the exact total after the measured rows
    expect(tokens(result, "system")).toBe(12_000 - 300 - 1_005)
    expect(result.categories.reduce((sum, item) => sum + item.tokens, 0)).toBe(12_000)
    expect(result.categories.every((item) => item.estimate)).toBe(true)
    expect(result.rough).toBe(false)
  })

  test("attached files are their own row; images are counted but not measured", () => {
    const messages = [user("m1"), assistant("m2", 5_000, 100)]
    const parts = {
      m1: [
        text("look at this"),
        text("d".repeat(2_000), { synthetic: true }),
        { type: "file", mime: "text/plain", url: "file:///x" } as any,
        { type: "file", mime: "image/png", url: "data:..." } as any,
      ],
      m2: [text("ok")],
    }
    const result = contextBreakdown({ messages, parts, limit: 32_768 })!
    expect(tokens(result, "files")).toBe(500)
    expect(result.images).toBe(1)
  })

  test("cleared tool output and turns after the last reply are not counted", () => {
    const messages = [user("m1"), assistant("m2", 3_000, 50), user("m3")]
    const parts = {
      m1: [text("hi")],
      m2: [tool({}, "e".repeat(40_000), true)],
      m3: [text("f".repeat(40_000))],
    }
    const result = contextBreakdown({ messages, parts, limit: 32_768 })!
    expect(tokens(result, "tools")).toBe(1)
    expect(tokens(result, "messages")).toBe(1)
  })

  test("after a compaction only the summary and later turns are measured", () => {
    const messages = [
      user("m1"),
      assistant("m2", 30_000, 500),
      user("m3"),
      assistant("m4", 30_000, 400, { summary: true, finish: "stop", parentID: "m3" }),
      user("m5"),
      assistant("m6", 4_000, 100),
    ]
    const parts = {
      m1: [text("g".repeat(80_000))],
      m2: [text("h".repeat(40_000))],
      m3: [{ type: "compaction", auto: true } as any],
      m4: [text("i".repeat(1_200))],
      m5: [text("j".repeat(400))],
      m6: [text("k".repeat(400))],
    }
    const result = contextBreakdown({ messages, parts, limit: 32_768 })!
    expect(result.compacted).toBe(true)
    expect(tokens(result, "messages")).toBe(500)
    expect(result.rough).toBe(false)
  })

  test("measured rows above the total are flagged as rough, never negative", () => {
    const messages = [user("m1"), assistant("m2", 100, 10)]
    const result = contextBreakdown({ messages, parts: { m1: [text("z".repeat(4_000))] }, limit: 32_768 })!
    expect(result.rough).toBe(true)
    expect(tokens(result, "system")).toBe(0)
  })

  test("no answered reply yet: nothing to show", () => {
    expect(contextBreakdown({ messages: [user("m1")], parts: {}, limit: 32_768 })).toBeUndefined()
  })

  test("bars", () => {
    expect(bar(0.5, 10)).toEqual({ filled: "█████", empty: "░░░░░" })
    expect(bar(0, 10)).toEqual({ filled: "", empty: "░░░░░░░░░░" })
    expect(bar(0.001, 10).filled).toBe("█")
    expect(bar(3, 4)).toEqual({ filled: "████", empty: "" })
  })
})
