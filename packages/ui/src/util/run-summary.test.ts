import { describe, expect, test } from "bun:test"
import type { Part } from "@opencode-ai/sdk/v2"
import { dict } from "../i18n/en"
import { shortThoughts, THOUGHT_MIN_MS, workCounts, workSummary, workTitle, type WorkCounts } from "./run-summary"

const t = (key: string, params?: Record<string, string>) => {
  const template = dict[key]
  if (template === undefined) throw new Error(`missing key ${key}`)
  return template.replace(/{{\s*(\w+)\s*}}/g, (_, name: string) => params?.[name] ?? "")
}

const zero: WorkCounts = { read: 0, searched: 0, edited: 0, ran: 0, fetched: 0, webSearched: 0 }

let n = 0
function tool(name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  n++
  return {
    id: `prt_${n}`,
    type: "tool",
    tool: name,
    state: { status: "completed", input, output: "", metadata: {}, time: { start: 0, end: 1 }, ...extra },
  } as unknown as Part
}
function thought(start: number, end: number | undefined, text = "weighing it") {
  n++
  return { id: `prt_${n}`, type: "reasoning", text, time: { start, end } } as unknown as Part
}
function reply(text: string) {
  n++
  return { id: `prt_${n}`, type: "text", text } as unknown as Part
}

describe("workSummary", () => {
  test("the design line: read 2 files, edited 1, ran 2 commands", () => {
    expect(workSummary({ ...zero, read: 2, edited: 1, ran: 2 }, t)).toBe("read 2 files, edited 1, ran 2 commands")
  })

  test("singular and plural", () => {
    expect(workSummary({ ...zero, read: 1, ran: 1 }, t)).toBe("read 1 file, ran 1 command")
    expect(workSummary({ ...zero, searched: 1, fetched: 1, webSearched: 1 }, t)).toBe(
      "searched once, fetched 1 page, searched the web once",
    )
    expect(workSummary({ ...zero, searched: 3, fetched: 2, webSearched: 4 }, t)).toBe(
      "searched 3 times, fetched 2 pages, searched the web 4 times",
    )
  })

  test("edits name the files when nothing was read first", () => {
    expect(workSummary({ ...zero, edited: 1 }, t)).toBe("edited 1 file")
    expect(workSummary({ ...zero, edited: 3, ran: 2 }, t)).toBe("edited 3 files, ran 2 commands")
  })

  test("zero parts are left out; nothing at all is empty", () => {
    expect(workSummary({ ...zero, ran: 2 }, t)).toBe("ran 2 commands")
    expect(workSummary(zero, t)).toBe("")
  })
})

describe("workTitle", () => {
  test("seconds, minutes and no timing", () => {
    expect(workTitle(38_000, t)).toBe("Worked for 38s")
    expect(workTitle(400, t)).toBe("Worked for 0s")
    expect(workTitle(65_400, t)).toBe("Worked for 1m 5s")
    expect(workTitle(undefined, t)).toBe("Worked")
  })
})

describe("workCounts", () => {
  test("files once each, calls each time, turned-down commands not counted", () => {
    const counts = workCounts([
      tool("read", { filePath: "/w/calc.py" }),
      tool("read", { filePath: "/w/calc.py" }),
      tool("read", { filePath: "/w/test_calc.py" }),
      tool("grep", { pattern: "def add" }),
      tool("edit", { filePath: "/w/calc.py" }),
      tool("edit", { filePath: "/w/calc.py" }),
      tool("bash", { command: "python3 test_calc.py" }, { metadata: { exit: 0 } }),
      tool("bash", { command: "pytest" }, { metadata: { exit: 1, output: "1 failed" } }),
      tool("bash", { command: "rm -rf /" }, { status: "error", error: "The user rejected permission to use this tool" }),
      tool("webfetch", { url: "https://example.com" }),
      tool("websearch", { query: "calc" }),
      tool("todowrite", { todos: [] }),
    ])
    expect(counts).toEqual({ read: 2, searched: 1, edited: 1, ran: 2, fetched: 1, webSearched: 1 })
  })

  // 5 Dec (review): the count agrees with the receipt's "Could not run" line
  test("a command whose program is missing, or that did not finish, did not run", () => {
    const counts = workCounts([
      tool("bash", { command: "pytst" }, { metadata: { exit: 127, output: "bash: pytst: command not found" } }),
      tool("bash", { command: "python3 -m pytest" }, { metadata: { exit: 1, output: "No module named pytest" } }),
      tool("bash", { command: "sleep 999" }, { status: "error", error: "Command timed out" }),
      tool("bash", { command: "make" }, { metadata: { exit: 2, output: "make: *** [all] Error 1" } }),
    ])
    expect(counts.ran).toBe(1)
  })

  test("apply_patch counts each file it touched", () => {
    const counts = workCounts([
      tool("apply_patch", {}, { metadata: { files: [{ filePath: "/w/a.py" }, { filePath: "/w/b.py" }] } }),
      tool("write", { filePath: "/w/a.py" }),
    ])
    expect(counts.edited).toBe(2)
  })

  test("calls still running are not counted", () => {
    const counts = workCounts([tool("read", { filePath: "/w/a.py" }, { status: "running" })])
    expect(counts).toEqual(zero)
  })
})

describe("shortThoughts", () => {
  test("the threshold is the terminal's", () => {
    expect(THOUGHT_MIN_MS).toBe(2000)
  })

  test("a finished thought under two seconds is hidden, a longer one is kept", () => {
    const quick = thought(0, 1500)
    const long = thought(0, 2000)
    expect([...shortThoughts([quick, reply("done")])]).toEqual([quick.id])
    expect(shortThoughts([long, reply("done")]).size).toBe(0)
  })

  test("thoughts of one stretch of work count together, across tool calls", () => {
    const a = thought(0, 1200)
    const b = thought(5000, 6000)
    const parts = [a, tool("read", { filePath: "/w/a.py" }), b, reply("answer")]
    expect(shortThoughts(parts).size).toBe(0)
  })

  test("a written reply ends the stretch", () => {
    const a = thought(0, 1200)
    const b = thought(5000, 6000)
    const parts = [a, reply("Let me look."), b, reply("answer")]
    expect([...shortThoughts(parts)].sort()).toEqual([a.id, b.id].sort())
  })

  test("a thought still being written always shows; empty and redacted ones do not count", () => {
    const live = thought(0, undefined)
    const redacted = thought(0, 9000, "[REDACTED]")
    const quick = thought(0, 500)
    const hidden = shortThoughts([live, redacted, quick])
    expect(hidden.has(live.id)).toBe(false)
    expect(hidden.has(redacted.id)).toBe(false)
    expect(hidden.has(quick.id)).toBe(true)
  })
})
