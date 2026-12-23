import { describe, expect, test } from "bun:test"
import { type LoopCall, loopAdvice, loopFacts } from "../../src/session/doom-loop"

const call = (command: string, output?: string, loop?: boolean): LoopCall => ({
  tool: "bash",
  input: { command, description: `run ${output}` },
  output,
  loop,
})
const edit = (file: string, done = true): LoopCall => ({
  tool: "edit",
  input: { filePath: file },
  output: done ? "ok" : undefined,
})

describe("session.loop-advice", () => {
  test("counts runs of the latest call, sees equal output and the last edit", () => {
    const facts = loopFacts(
      [edit("a.py"), call("check", "fine"), call("look", "x"), call("check", "fine"), call("check")],
      true,
    )
    expect(facts).toEqual({ runs: 3, calls: 5, same: true, sinceEdit: 4, whole: true })
  })

  test("a changed output is seen, and the guard's own advice is not part of the output", () => {
    expect(loopFacts([call("check", "one"), call("check", "two"), call("check")], true).same).toBe(false)
    const warned = `fine\n\nStopped a repeating tool-call loop. This call ran 3 times.`
    expect(loopFacts([call("check", "fine"), call("check", warned, true), call("check")], true).same).toBe(true)
  })

  test("one finished run says nothing about equal output, and a failed edit is not an edit", () => {
    const facts = loopFacts([edit("a.py", false), call("check", "fine"), call("check")], false)
    expect(facts.same).toBeUndefined()
    expect(facts.sinceEdit).toBeUndefined()
  })

  test("after an edit it asks to finish, change the code or check something new", () => {
    const text = loopAdvice({ runs: 4, calls: 31, same: true, sinceEdit: 23, whole: false })
    expect(text).toStartWith("Stopped a repeating tool-call loop.")
    expect(text).toContain("ran 4 times in your last 31 calls, with the same output each time")
    expect(text).toContain("no edit in the last 23 calls")
    expect(text).toContain("finish")
    expect(text).toContain("change the code")
  })

  test("says there was no edit at all only when it saw the whole turn", () => {
    const seen = { runs: 4, calls: 20, same: true, sinceEdit: undefined }
    expect(loopAdvice({ ...seen, whole: true })).toContain("no edit in this turn yet")
    const cut = loopAdvice({ ...seen, whole: false })
    expect(cut).not.toContain("in this turn yet")
    expect(cut).toContain("no edit in the last 20 calls")
  })

  test("a recent edit is not held against the model, and changing output gets its own advice", () => {
    expect(loopAdvice({ runs: 3, calls: 9, same: true, sinceEdit: 3, whole: true })).not.toContain("no edit")
    const text = loopAdvice({ runs: 4, calls: 16, same: false, sinceEdit: 12, whole: true })
    expect(text).toContain("output changes from run to run")
    expect(text).not.toContain("same output")
  })

  test("the advice has no dashes and stays short", () => {
    for (const same of [true, false, undefined])
      for (const whole of [true, false])
        for (const sinceEdit of [undefined, 2, 30]) {
          const text = loopAdvice({ runs: 4, calls: 32, same, sinceEdit, whole })
          expect(text).not.toMatch(/[–—]/)
          expect(text.length).toBeLessThan(420)
        }
  })
})
