import { describe, expect, test } from "bun:test"
import {
  fetchedHost,
  latestPlanPart,
  memoryRow,
  shellPending,
  shellRow,
  toolDisplayMetadata,
  toolFailureLine,
  webSearchProviderLabel,
} from "../../src/util/tool-display"

describe("webSearchProviderLabel", () => {
  test("labels known providers", () => {
    expect(webSearchProviderLabel("parallel")).toBe("Parallel Web Search")
    expect(webSearchProviderLabel("exa")).toBe("Exa Web Search")
  })

  for (const [name, provider] of [
    ["undefined", undefined],
    ["null", null],
    ["an object", {}],
    ["an array", []],
    ["a number", 1],
    ["an unexpected string", "other"],
  ] as const) {
    test(`uses the generic label for ${name}`, () => {
      expect(webSearchProviderLabel(provider)).toBe("Web Search")
    })
  }
})

describe("toolDisplayMetadata", () => {
  test("returns structured metadata for non-pending states", () => {
    const structured = { provider: "parallel", numResults: 3 }

    expect(toolDisplayMetadata({ status: "running", structured })).toBe(structured)
    expect(toolDisplayMetadata({ status: "completed", structured })).toBe(structured)
    expect(toolDisplayMetadata({ status: "error", structured })).toBe(structured)
  })

  test("does not expose pending or malformed metadata", () => {
    expect(toolDisplayMetadata({ status: "pending", structured: { provider: "exa" } })).toEqual({})
    expect(toolDisplayMetadata({ status: "completed" })).toEqual({})
    expect(toolDisplayMetadata({ status: "completed", structured: null })).toEqual({})
    expect(toolDisplayMetadata({ status: "completed", structured: [] })).toEqual({})
    expect(toolDisplayMetadata(undefined)).toEqual({})
  })
})

describe("toolFailureLine", () => {
  test("a short error is shown whole, without its closing full stop", () => {
    expect(toolFailureLine("File not found: /w/calc.py")).toBe("Failed: File not found: /w/calc.py")
    expect(toolFailureLine("Error: oldString not found in content.")).toBe("Failed: oldString not found in content")
  })

  test("only the first line is used", () => {
    expect(toolFailureLine("File not found: /w/calc.py\n\nDid you mean one of these?\n/w/calc2.py")).toBe(
      "Failed: File not found: /w/calc.py",
    )
  })

  test("a long error is cut at its first sentence", () => {
    const text =
      'There is no tool named "read_file". Use the tool named "read" with these arguments: filePath. The tools are: bash, edit, glob, grep, read, write.'
    expect(toolFailureLine(text)).toBe('Failed: There is no tool named "read_file"')
  })

  test("a long sentence is cut to the limit", () => {
    const line = toolFailureLine("x".repeat(300))!
    expect(line.length).toBe(96)
    expect(line.endsWith("…")).toBe(true)
  })

  test("no error, no line", () => {
    expect(toolFailureLine(undefined)).toBeUndefined()
    expect(toolFailureLine("  \n ")).toBeUndefined()
  })
})

describe("plain-word tool rows (15 Dec design)", () => {
  test("a fetch names the host, or the address when it is not a URL", () => {
    expect(fetchedHost("https://docs.python.org/3/library/math.html")).toBe("docs.python.org")
    expect(fetchedHost("not a url")).toBe("not a url")
    expect(fetchedHost(undefined)).toBe("a page")
  })

  test("a command row reads 'ran <command>' and says whether the body must repeat it", () => {
    expect(shellRow("python3 -c 'print(1)'", undefined)).toEqual({ title: "ran python3 -c 'print(1)'", repeat: false })
    expect(shellRow("pytest -q", "packages/app")).toEqual({ title: "ran pytest -q in packages/app", repeat: false })
    const long = 'python3 -c "' + "x".repeat(100) + '"'
    const row = shellRow(long, undefined)
    expect(row.title.startsWith("ran python3 -c")).toBe(true)
    expect(row.title.endsWith("…")).toBe(true)
    expect(row.repeat).toBe(true)
    expect(shellRow("cd app\nnpm test", undefined)).toEqual({ title: "ran cd app …", repeat: true })
    expect(shellRow(undefined, undefined)).toEqual({ title: "ran a command", repeat: false })
  })
})

// 18 Dec: a command waiting for approval was printed whole above the approval prompt, which shows it too:
// a 20-line script filled the screen twice.
describe("a command that has not run yet is one line", () => {
  test("a short command is shown whole", () => {
    expect(shellPending("pytest -q", 80)).toBe("run pytest -q")
  })
  test("a script shows its first line and a mark that there is more", () => {
    expect(shellPending("python3 - <<'EOF'\nfrom collections import deque\nprint(1)\nEOF", 80)).toBe("run python3 - <<'EOF' …")
  })
  test("a long line is cut to the room there is", () => {
    const out = shellPending("x".repeat(200), 40)
    expect(out.length).toBeLessThanOrEqual(40)
    expect(out.endsWith("…")).toBe(true)
  })
  test("nothing written yet", () => {
    expect(shellPending(undefined, 80)).toBe("run a command")
    expect(shellPending("   ", 80)).toBe("run a command")
  })
})

// 18 Dec: the row read "remembered ..." while the prompt under it still asked "Save memory?".
describe("a memory row says what has happened, not what is about to", () => {
  test("done", () => {
    expect(memoryRow("remember", "Prefers tabs", { done: true })).toBe('remembered "Prefers tabs"')
    expect(memoryRow("remember", "Prefers tabs", { done: true, overwritten: true })).toBe('updated "Prefers tabs"')
    expect(memoryRow("forget", "Prefers tabs", { done: true })).toBe('forgot memory "Prefers tabs"')
    expect(memoryRow("recall", "Prefers tabs", { done: true })).toBe('recalled memory "Prefers tabs"')
    expect(memoryRow("recall", undefined, { done: true })).toBe("checked saved memories")
    expect(memoryRow("remember", undefined, { done: true })).toBe("saved a memory")
  })
  test("not done yet (still running, or waiting for approval)", () => {
    expect(memoryRow("remember", "Prefers tabs", { done: false })).toBe('remember "Prefers tabs"')
    expect(memoryRow("forget", "Prefers tabs", { done: false })).toBe('forget memory "Prefers tabs"')
    expect(memoryRow("recall", "Prefers tabs", { done: false })).toBe('recall memory "Prefers tabs"')
    expect(memoryRow("recall", undefined, { done: false })).toBe("check saved memories")
    expect(memoryRow("remember", undefined, { done: false })).toBe("save a memory")
  })
})

// 18 Dec: every update of the plan printed the whole checklist again, three times in one short turn.
describe("only the newest plan shows its checklist", () => {
  const tool = (id: string, name: string) => ({ id, type: "tool", tool: name })
  test("the last plan update of the session is the newest", () => {
    const parts = [tool("a", "todowrite"), tool("b", "bash"), tool("c", "todowrite"), { id: "d", type: "text" }]
    expect(latestPlanPart(parts)).toBe("c")
  })
  test("no plan yet", () => {
    expect(latestPlanPart([tool("b", "bash")])).toBeUndefined()
    expect(latestPlanPart([])).toBeUndefined()
  })
})

