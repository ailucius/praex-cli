import { expect, test } from "bun:test"
import { keptIndex } from "../../src/util/keep-selection"

const same = (a: string, b: string) => a === b

test("the cursor follows its item when the rows move", () => {
  // cursor on "c" (row 2); "c" starts waiting on you and moves to the top
  expect(keptIndex(["c", "a", "b", "d"], 2, { value: "c" }, same)).toBe(0)
  // a new row above the cursor pushes its item down one
  expect(keptIndex(["new", "a", "b", "c"], 2, { value: "b" }, same)).toBe(2)
  expect(keptIndex(["new", "a", "b", "c"], 1, { value: "a" }, same)).toBe(1)
})

test("when its item is gone, or nothing was held, the cursor stays on its row inside the list", () => {
  expect(keptIndex(["a", "b"], 3, { value: "gone" }, same)).toBe(1)
  expect(keptIndex(["a", "b", "c"], 1, undefined, same)).toBe(1)
  expect(keptIndex([], 4, { value: "a" }, same)).toBe(0)
  expect(keptIndex(["a"], -1, undefined, same)).toBe(0)
})
