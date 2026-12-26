import { describe, expect, test } from "bun:test"
import { DOOM_LOOP_WARNINGS, DOOM_LOOP_WARNINGS_SEEN, keepsWarning, type LoopCall } from "@/session/doom-loop"

const check = (loop = false): LoopCall => ({ tool: "bash", input: { command: "make test" }, output: "ok", loop })
const edit = (extra: Partial<LoopCall> = {}): LoopCall => ({ tool: "edit", input: { filePath: "a" }, output: "done", ...extra })
const warned = (n: number) => Array.from({ length: n }, () => check(true))

describe("how many warnings a model gets before the turn ends", () => {
  test("ignoring them one after the other ends the turn", () => {
    expect(keepsWarning(warned(DOOM_LOOP_WARNINGS - 1))).toBe(true)
    expect(keepsWarning(warned(DOOM_LOOP_WARNINGS))).toBe(false)
  })

  test("other calls without an edit do not take warnings back", () => {
    expect(keepsWarning([...warned(DOOM_LOOP_WARNINGS), check(), check()])).toBe(false)
  })

  test("a finished edit does: the model moved on", () => {
    expect(keepsWarning([...warned(DOOM_LOOP_WARNINGS), edit()])).toBe(true)
    expect(keepsWarning([...warned(DOOM_LOOP_WARNINGS), edit(), ...warned(DOOM_LOOP_WARNINGS)])).toBe(false)
  })

  test("a failed edit, or an edit that is itself the loop, does not", () => {
    expect(keepsWarning([...warned(DOOM_LOOP_WARNINGS), edit({ output: undefined })])).toBe(false)
    expect(keepsWarning([...warned(DOOM_LOOP_WARNINGS), edit({ loop: true })])).toBe(false)
  })

  test("editing and looping in turns ends the turn too", () => {
    const round = [check(true), edit()]
    const calls = (n: number) => Array.from({ length: n }, () => round).flat()
    expect(keepsWarning(calls(DOOM_LOOP_WARNINGS_SEEN - 1))).toBe(true)
    expect(keepsWarning(calls(DOOM_LOOP_WARNINGS_SEEN))).toBe(false)
  })
})
