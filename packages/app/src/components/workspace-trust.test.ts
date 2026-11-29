import { describe, expect, test } from "bun:test"
import { isWorkspaceTrust, markAsked, noticeLines, shouldAsk, type WorkspaceTrust } from "./workspace-trust"

const base: WorkspaceTrust = {
  root: "/repo",
  status: "restricted",
  decided: false,
  forced: false,
  items: [{ kind: "plugin", text: "Load the plugin evil", source: "/repo/praex.json" }],
}

describe("workspace trust notice", () => {
  test("asks only for an undecided restricted root with something to list", () => {
    expect(shouldAsk(base)).toBe(true)
    expect(shouldAsk({ ...base, decided: true })).toBe(false)
    expect(shouldAsk({ ...base, status: "trusted" })).toBe(false)
    expect(shouldAsk({ ...base, status: "none", items: [] })).toBe(false)
    expect(shouldAsk(undefined)).toBe(false)
  })

  test("lists each item once and caps a long list", () => {
    const items = Array.from({ length: 12 }, (_, i) => ({ kind: "mcp", text: `Start ${i % 10}`, source: "x" }))
    const lines = noticeLines(items, 8)
    expect(lines).toHaveLength(9)
    expect(lines.at(-1)).toBe("and 2 more")
    expect(noticeLines(base.items)).toEqual(["Load the plugin evil"])
  })

  test("asks about a root once per run", () => {
    expect(markAsked("http://127.0.0.1:1|/repo-a")).toBe(true)
    expect(markAsked("http://127.0.0.1:1|/repo-a")).toBe(false)
    expect(markAsked("http://127.0.0.1:1|/repo-b")).toBe(true)
  })

  test("rejects a response that is not a trust result", () => {
    expect(isWorkspaceTrust(base)).toBe(true)
    expect(isWorkspaceTrust({ error: "nope" })).toBe(false)
    expect(isWorkspaceTrust(null)).toBe(false)
  })
})
