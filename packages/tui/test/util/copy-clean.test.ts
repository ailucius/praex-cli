import { describe, expect, test } from "bun:test"
import { cleanCopyText, stripAnsiCodes } from "../../src/util/copy-clean"
import { Selection } from "../../src/util/selection"
import { formatPart, type TranscriptOptions } from "../../src/util/transcript"
import type { Part } from "@opencode-ai/sdk/v2"

describe("cleanCopyText", () => {
  test("strips SplitBorder and HairlineGutter prefixes while preserving code indentation", () => {
    const raw = [
      "┃ function sum(xs: number[]) {",
      "┃   let total = 0",
      "┃   for (const x of xs) {",
      "┃     total += x",
      "┃   }",
      "┃",
      "┃   return total",
      "┃ }",
    ].join("\n")

    expect(cleanCopyText(raw)).toBe(
      [
        "function sum(xs: number[]) {",
        "  let total = 0",
        "  for (const x of xs) {",
        "    total += x",
        "  }",
        "",
        "  return total",
        "}",
      ].join("\n"),
    )
  })

  test("strips rounded and single box frames including top and bottom rules", () => {
    const raw = [
      "╭──────────────────────╮",
      "│ const ok = true      │",
      "│   const nested = 1   │",
      "╰──────────────────────╯",
    ].join("\n")

    expect(cleanCopyText(raw)).toBe("const ok = true\n  const nested = 1")
  })

  test("strips at most one outer gutter column only when a majority shares the same glyph", () => {
    const uniformNested = ["│ ┃ const a = 1", "│ ┃   const b = 2", "│ ┃ return a + b"].join("\n")
    expect(cleanCopyText(uniformNested)).toBe(["┃ const a = 1", "┃   const b = 2", "┃ return a + b"].join("\n"))

    const promptGutter = ["▎ Write a quick test", "▎ cover edge cases"].join("\n")
    expect(cleanCopyText(promptGutter)).toBe("Write a quick test\ncover edge cases")

    // 15 Dec design: the user's message bar is the half block ▌.
    const userBar = ["▌ add a subtract function", "▌ to calc.py"].join("\n")
    expect(cleanCopyText(userBar)).toBe("add a subtract function\nto calc.py")

    // Mixed minority glyphs must not be stripped.
    const mixed = ["plain line 1", "plain line 2", "plain line 3", "│ single bar line"].join("\n")
    expect(cleanCopyText(mixed)).toBe(mixed)
  })

  test("strips stray ANSI SGR and OSC escape codes", () => {
    const raw =
      "\u001b[32m┃ \u001b[1mPASS\u001b[0m src/app.test.ts\r\n\u001b[38;5;242m┃ \u001b[0m  12 tests passed\u001b[0m"
    expect(cleanCopyText(raw)).toBe("PASS src/app.test.ts\n  12 tests passed")
    expect(stripAnsiCodes("\u001b[31merror\u001b[0m")).toBe("error")
  })

  test("preserves ASCII markdown rules, pipe tables, and union types", () => {
    const raw = ["---", "| Name | Value |", "| --- | --- |", "| a | string | number |", "---"].join("\n")

    expect(cleanCopyText(raw)).toBe(raw)
  })

  test("preserves tree command output including deep branches", () => {
    const tree = [
      "project/",
      "├── src/",
      "│   ├── a.ts",
      "│   ├── b.ts",
      "│   ├── c.ts",
      "│   ├── d.ts",
      "│   └── e.ts",
      "└── package.json",
    ].join("\n")

    expect(cleanCopyText(tree)).toBe(tree)

    // When wrapped inside a TUI panel gutter, only the single outer gutter is stripped.
    const wrappedTree = tree
      .split("\n")
      .map((line) => `┃ ${line}`)
      .join("\n")
    expect(cleanCopyText(wrappedTree)).toBe(tree)
  })

  test("preserves Unicode box tables outside and inside fenced code blocks", () => {
    const table = [
      "┌───────┬───────┐",
      "│ Name  │ Value │",
      "├───────┼───────┤",
      "│ alpha │ 1     │",
      "│ beta  │ 2     │",
      "└───────┴───────┘",
    ].join("\n")

    expect(cleanCopyText(table)).toBe(table)

    const wrappedTable = table
      .split("\n")
      .map((line) => `┃ ${line}`)
      .join("\n")
    expect(cleanCopyText(wrappedTable)).toBe(table)
  })

  test("never deletes box-drawing lines inside fenced code blocks", () => {
    const fenced = ["```text", "╭──────────╮", "│ box art  │", "╰──────────╯", "────────────", "```"].join("\n")

    expect(cleanCopyText(fenced)).toBe(fenced)

    const wrappedFenced = fenced
      .split("\n")
      .map((line) => `┃ ${line}`)
      .join("\n")
    expect(cleanCopyText(wrappedFenced)).toBe(fenced)
  })

  test("returns empty string for pure horizontal box-drawing divider selections", () => {
    expect(cleanCopyText("╭──────────╮\n╰──────────╯")).toBe("")
    expect(cleanCopyText("────────────")).toBe("")
  })
})

describe("Selection.copy", () => {
  test("cleans TUI gutter glyphs and ANSI codes when copying viewport selection", async () => {
    const writes: string[] = []
    let cleared = 0
    let toasted = 0

    const renderer = {
      getSelection: () => ({
        getSelectedText: () => "\u001b[36m┃ \u001b[0mconst a = 1\n┃   const b = 2\n╰──────╯",
        selectedRenderables: [],
      }),
      clearSelection: () => {
        cleared += 1
      },
    }
    const toast = {
      show: () => {
        toasted += 1
      },
      error: () => {
        throw new Error("unexpected toast error")
      },
    }
    const clipboard = {
      write: async (value: string) => {
        writes.push(value)
      },
    }

    expect(Selection.copy(renderer, toast, clipboard)).toBe(true)
    await Promise.resolve()

    expect(writes).toEqual(["const a = 1\n  const b = 2"])
    expect(cleared).toBe(1)
    expect(toasted).toBe(1)
  })

  test("delegates raw editor text unchanged when focused target provides getClipboardText", async () => {
    const writes: string[] = []
    const focus = {
      hasSelection: () => true,
      getClipboardText: () => "┃ literal editor text",
    }
    const renderer = {
      currentFocusedRenderable: focus,
      getSelection: () => ({
        getSelectedText: () => "ignored",
        selectedRenderables: [focus],
      }),
      clearSelection: () => {},
    }
    const toast = { show: () => {}, error: () => {} }
    const clipboard = {
      write: async (value: string) => {
        writes.push(value)
      },
    }

    expect(Selection.copy(renderer, toast, clipboard)).toBe(true)
    await Promise.resolve()
    expect(writes).toEqual(["┃ literal editor text"])
  })

  test("skips clipboard write when selection contains only box borders", () => {
    const writes: string[] = []
    let cleared = 0
    const renderer = {
      getSelection: () => ({
        getSelectedText: () => "╭────────╮\n╰────────╯",
        selectedRenderables: [],
      }),
      clearSelection: () => {
        cleared += 1
      },
    }
    const toast = { show: () => {}, error: () => {} }
    const clipboard = {
      write: async (value: string) => {
        writes.push(value)
      },
    }

    expect(Selection.copy(renderer, toast, clipboard)).toBe(false)
    expect(writes).toEqual([])
    expect(cleared).toBe(1)
  })
})

describe("transcript ANSI and box cleaning", () => {
  test("strips ANSI escapes and box gutters from tool output in formatPart", () => {
    const part = {
      id: "part_1",
      sessionID: "ses_1",
      messageID: "msg_1",
      type: "tool",
      callID: "call_1",
      tool: "bash",
      state: {
        status: "completed",
        input: { command: "bun test" },
        output: "\u001b[32m╭──────╮\n│ 5 pass │\n╰──────╯\u001b[0m",
        title: "bun test",
        metadata: {},
        time: { start: 1, end: 2 },
      },
    } as Part
    const options: TranscriptOptions = {
      thinking: false,
      toolDetails: true,
      assistantMetadata: false,
    }

    const formatted = formatPart(part, options)
    expect(formatted).toContain("5 pass")
    expect(formatted).not.toContain("\u001b[")
    expect(formatted).not.toContain("╭")
    expect(formatted).not.toContain("│")
  })
})
