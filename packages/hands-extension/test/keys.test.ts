import { describe, expect, test } from "bun:test"
import { parseCombo, parseKeys } from "../src/keys"

describe("parseCombo", () => {
  test.each([
    ["Enter", { key: "Enter", code: "Enter", vk: 13, text: "\r" }],
    ["escape", { key: "Escape", code: "Escape", vk: 27 }],
    ["Tab", { key: "Tab", code: "Tab", vk: 9 }],
    ["Backspace", { key: "Backspace", code: "Backspace", vk: 8 }],
    ["ArrowDown", { key: "ArrowDown", code: "ArrowDown", vk: 40 }],
    ["PageUp", { key: "PageUp", code: "PageUp", vk: 33 }],
    ["Space", { key: " ", code: "Space", vk: 32, text: " " }],
  ])("named key %s", (name, def) => {
    const c = parseCombo(name)
    expect(c.def).toEqual(def)
    expect(c.modifiers).toBe(0)
    expect(c.mods).toEqual([])
  })

  test("single characters", () => {
    expect(parseCombo("a").def).toEqual({ key: "a", code: "KeyA", vk: 65, text: "a" })
    expect(parseCombo("7").def).toEqual({ key: "7", code: "Digit7", vk: 55, text: "7" })
    expect(parseCombo("ć").def).toEqual({ key: "ć", code: "", vk: 0, text: "ć" })
    expect(parseCombo("+").def.key).toBe("+")
    expect(parseCombo("Control++").def.key).toBe("+")
  })

  test("Control+A is a shortcut: no text, selectAll command, Control bit", () => {
    const c = parseCombo("Control+A")
    expect(c.modifiers).toBe(2)
    expect(c.def.text).toBeUndefined()
    expect(c.commands).toEqual(["selectAll"])
    expect(c.mods.map((m) => m.key)).toEqual(["Control"])
  })

  test("Shift+Tab carries Shift only, and Shift+a still types", () => {
    const c = parseCombo("Shift+Tab")
    expect(c.modifiers).toBe(8)
    expect(c.def.key).toBe("Tab")
    expect(c.commands).toBeUndefined()
    expect(parseCombo("Shift+a").def.text).toBe("a")
  })

  test("unknown names throw a failed error", () => {
    expect(() => parseCombo("Frobnicate")).toThrow(/Unknown key/)
    expect(() => parseCombo("Hyper+A")).toThrow(/Unknown key modifier/)
    try {
      parseCombo("nope")
    } catch (error) {
      expect((error as { code?: string }).code).toBe("failed")
    }
  })
})

describe("parseKeys", () => {
  test("splits a sequence on whitespace", () => {
    expect(parseKeys("Tab  a Shift+Tab").map((c) => c.def.key)).toEqual(["Tab", "a", "Tab"])
  })
  test("empty or non-string input throws", () => {
    expect(() => parseKeys("  ")).toThrow(/keys to press/)
    expect(() => parseKeys(undefined)).toThrow(/keys to press/)
  })
})
