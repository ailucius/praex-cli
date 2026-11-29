// 29 Nov: workspace trust notice in the terminal UI: when it asks and what it lists.
import { expect, test } from "bun:test"
import { noticeLines, shouldAsk, type WorkspaceTrust } from "../../src/component/dialog-workspace-trust"

const base: WorkspaceTrust = {
  root: "/repo",
  status: "restricted",
  decided: false,
  forced: false,
  items: [
    { kind: "plugin", text: "Load the plugin evil", source: "/repo/praex.json" },
    { kind: "mcp", text: "Start the MCP server x: node x.js", source: "/repo/praex.json" },
  ],
}

test("asks only for an undecided restricted root", () => {
  expect(shouldAsk(base)).toBe(true)
  expect(shouldAsk({ ...base, decided: true })).toBe(false)
  expect(shouldAsk({ ...base, status: "trusted", forced: true })).toBe(false)
  expect(shouldAsk({ ...base, status: "none", items: [] })).toBe(false)
  expect(shouldAsk(undefined)).toBe(false)
})

test("lists exactly what the project wants, once each, capped", () => {
  expect(noticeLines(base.items)).toEqual(["Load the plugin evil", "Start the MCP server x: node x.js"])
  const many = Array.from({ length: 11 }, (_, i) => ({ kind: "tool", text: `Tool ${i}`, source: "s" }))
  expect(noticeLines([...many, ...many], 8)).toEqual([...many.slice(0, 8).map((item) => item.text), "and 3 more"])
})
