import { describe, expect, test } from "bun:test"
import { INPUT_HINTS, promptKeys, titleRoom } from "../../src/util/prompt-line"

const base = { home: true, shell: false, busy: false, typed: false, queued: 0, paletteKey: "ctrl+p", historyKey: "↑" }

describe("hint line under the prompt (15 Dec design)", () => {
  test("the start screen names what the input takes", () => {
    expect(INPUT_HINTS.map((hint) => `${hint.key} ${hint.label}`).join("   ")).toBe("@ file   ! shell   / commands")
  })

  test("idle: the palette key alone on the start screen, with its name in a conversation", () => {
    expect(promptKeys(base)).toEqual([{ key: "ctrl+p", label: "" }])
    expect(promptKeys({ ...base, home: false })).toEqual([{ key: "ctrl+p", label: "commands" }])
    expect(promptKeys({ ...base, paletteKey: "" })).toEqual([])
  })

  test("shell mode and a running turn say what the keys do there", () => {
    expect(promptKeys({ ...base, shell: true })).toEqual([{ key: "esc", label: "to exit shell mode" }])
    expect(promptKeys({ ...base, busy: true, typed: true })).toEqual([{ key: "enter", label: "to queue" }])
    expect(promptKeys({ ...base, busy: true, queued: 2 })).toEqual([{ key: "↑", label: "to edit queued" }])
    expect(promptKeys({ ...base, busy: true })).toEqual([])
  })
})

describe("session title on the line under the prompt", () => {
  test("the title only gets the room the status and the keys leave", () => {
    // 110 wide: 8 cells of page and line padding, a 63-cell status, 15 cells of keys, two 3-cell gaps leave 18
    expect(titleRoom({ width: 110, left: 63, right: 15 })).toBe(18)
    expect(titleRoom({ width: 160, left: 63, right: 15 })).toBe(68)
  })

  test("too little room leaves the title out instead of cutting it to noise", () => {
    expect(titleRoom({ width: 90, left: 63, right: 15 })).toBe(0)
  })
})
