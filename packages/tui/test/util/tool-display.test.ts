import { describe, expect, test } from "bun:test"
import { toolDisplayMetadata, toolFailureLine, webSearchProviderLabel } from "../../src/util/tool-display"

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
