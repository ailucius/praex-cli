import { describe, expect, test } from "bun:test"
import { output } from "../../src/tool/invalid"

describe("invalid tool: what the model is told", () => {
  test("a validator message gets the lead-in that names the arguments as the problem", () => {
    expect(output("Invalid input for tool read: filePath is missing")).toBe(
      "The arguments provided to the tool are invalid: Invalid input for tool read: filePath is missing",
    )
  })

  test("a sentence that already says what happened is passed on as it is", () => {
    const unknown = "There is no tool named read_file. Use read."
    const cut = "The call to write ended before its arguments were complete. Nothing was run."
    expect(output(unknown)).toBe(unknown)
    expect(output(cut)).toBe(cut)
  })
})
