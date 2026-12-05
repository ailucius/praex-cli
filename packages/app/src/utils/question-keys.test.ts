import { describe, expect, test } from "bun:test"
import { keyOption, optionKey } from "./question-keys"

describe("question keys", () => {
  test("numbers the first nine options", () => {
    expect(optionKey(0)).toBe("1")
    expect(optionKey(8)).toBe("9")
    expect(optionKey(9)).toBeUndefined()
    expect(optionKey(-1)).toBeUndefined()
  })

  test("a digit picks an option that exists", () => {
    expect(keyOption("1", 3)).toBe(0)
    expect(keyOption("3", 3)).toBe(2)
    expect(keyOption("4", 3)).toBeUndefined()
  })

  test("other keys pick nothing", () => {
    for (const key of ["0", "a", "Enter", "!", "10", "", " "]) expect(keyOption(key, 9)).toBeUndefined()
  })
})
