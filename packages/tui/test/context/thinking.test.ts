import { describe, expect, test } from "bun:test"
import { thoughtPreview } from "../../src/context/thinking"

// 18 Dec: while a model thought, the screen said "Thinking" twice (the row and the working line) and nothing
// else. The collapsed row now shows the thought it last finished, on one line.
describe("live thought preview", () => {
  test("shows the last finished sentence, not the half-written one", () => {
    const text = "The goat cannot be left with the cabbage. So the first trip has to carry the goat. Then the wo"
    expect(thoughtPreview(text, 80)).toBe("So the first trip has to carry the goat…")
  })

  test("stays the same while the next sentence is being written, so the line does not flicker", () => {
    const a = thoughtPreview("First check the label on each box. Now consider the b", 80)
    const b = thoughtPreview("First check the label on each box. Now consider the box marked mix", 80)
    expect(a).toBe("First check the label on each box…")
    expect(b).toBe(a)
  })

  test("a line break ends a thought too", () => {
    expect(thoughtPreview("Plan:\nRead calc.py to see how add is written\nThen", 80)).toBe(
      "Read calc.py to see how add is written…",
    )
  })

  test("markdown marks and list markers are not shown", () => {
    expect(thoughtPreview("**Checking the edge cases**\n\n- `subtract(3, 5)` must give a negative number.\n", 80)).toBe(
      "subtract(3, 5) must give a negative number…",
    )
    expect(thoughtPreview("1. Verify the function exists in the file.\n", 80)).toBe("Verify the function exists in the file…")
  })

  test("before any sentence is finished, a long enough start is shown; a few words are not", () => {
    expect(thoughtPreview("Let me", 80)).toBeUndefined()
    expect(thoughtPreview("", 80)).toBeUndefined()
    expect(thoughtPreview("Let me work out which box gives the most information when", 80)).toBe(
      "Let me work out which box gives the most information when…",
    )
  })

  test("a fragment too short to say anything is skipped for the sentence before it", () => {
    expect(thoughtPreview("The boat holds the farmer and one item. OK. Next", 80)).toBe(
      "The boat holds the farmer and one item…",
    )
  })

  test("one line only: cut to the room there is", () => {
    const out = thoughtPreview("This sentence is far too long to fit on a narrow terminal line without a cut. Next", 30)!
    expect(out.length).toBeLessThanOrEqual(30)
    expect(out.endsWith("…")).toBe(true)
    expect(out.includes("\n")).toBe(false)
  })
})
