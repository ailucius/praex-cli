import { describe, expect, test } from "bun:test"
import { INPUT_HINTS, fitStatus, promptKeys, titleRoom } from "../../src/util/prompt-line"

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

// 18 Dec: with the allowance note on, the line under the prompt was cut in the middle of a word
// ("15% of today's allowa") and the context meter fell off the end.
describe("the status line under the prompt keeps whole items", () => {
  const model = "Velox IV · Free · effort high"
  const items = [
    { id: "mode", label: "manual approvals (shift+tab)", short: "manual approvals" },
    { id: "allowance", label: "15% left today" },
    { id: "context", label: "8.2K of 131.1K" },
  ]
  const ids = (list: { id: string }[]) => list.map((i) => i.id)

  test("everything stays when it fits", () => {
    expect(ids(fitStatus({ width: 140, model, items, right: 15 }))).toEqual(["mode", "allowance", "context"])
  })

  test("a little short of room: the mode gives up its key hint before anything is dropped", () => {
    const kept = fitStatus({ width: 110, model, items, right: 15 })
    expect(ids(kept)).toEqual(["mode", "allowance", "context"])
    expect(kept[0]!.label).toBe("manual approvals")
    expect(fitStatus({ width: 140, model, items, right: 15 })[0]!.label).toBe("manual approvals (shift+tab)")
  })

  test("when it does not fit, whole items go, the context meter first and the mode last", () => {
    expect(ids(fitStatus({ width: 100, model, items, right: 15 }))).toEqual(["mode", "allowance"])
    expect(ids(fitStatus({ width: 80, model, items, right: 15 }))).toEqual(["mode"])
    expect(ids(fitStatus({ width: 40, model, items, right: 15 }))).toEqual([])
  })

  test("what is kept always fits the room", () => {
    for (const width of [60, 72, 80, 90, 100, 110, 120, 140]) {
      const kept = fitStatus({ width, model, items, right: 15 })
      const length = model.length + kept.reduce((n, i) => n + 3 + i.label.length, 0)
      expect(length <= Math.max(model.length, width - 8 - 15 - 3)).toBe(true)
    }
  })

  test("an item the list does not know goes before the known ones", () => {
    const extra = [...items, { id: "plugin-thing", label: "a plugin's note" }]
    expect(ids(fitStatus({ width: 112, model, items: extra, right: 15 }))).toEqual(["mode", "allowance", "context"])
  })
})
