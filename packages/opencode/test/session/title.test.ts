import { describe, expect, test } from "bun:test"
import { SessionTitle } from "../../src/session/title"

describe("session titles describe the task, not the answer (10-22)", () => {
  test("an answer for a title is caught", () => {
    expect(SessionTitle.answered("Tokyo", "Name the capital of Japan in one word.")).toBe(true)
    expect(SessionTitle.answered("51", "What is 17 times 3? Reply with only the number.")).toBe(true)
  })

  test("real titles pass", () => {
    expect(SessionTitle.answered("Capital of Japan", "Name the capital of Japan in one word.")).toBe(false)
    expect(SessionTitle.answered("Multiplying 17 by 3", "What is 17 times 3? Reply with only the number.")).toBe(false)
    expect(SessionTitle.answered("Debugging production errors", "debug 500 errors in production")).toBe(false)
    expect(SessionTitle.answered("Greeting", "hello")).toBe(false)
    expect(SessionTitle.answered("Auth refresh tokens", "@src/auth.ts can you add refresh token support")).toBe(false)
  })

  test("the request becomes the title, shortened at a space", () => {
    expect(SessionTitle.fromRequest("Name the capital of Japan in one word.")).toBe("Name the capital of Japan in one word")
    expect(SessionTitle.fromRequest("can you look at @src/a.ts and explain why the build keeps failing on CI today?")).toBe(
      "Can you look at a.ts and explain why the build",
    )
  })
})

describe("a greeting does not name the session (26 Dec)", () => {
  test("small talk is recognised, requests are not", () => {
    for (const text of ["yo bro", "hi", "Hey there!", "hello again 👋", "good morning", "how are you"])
      expect(SessionTitle.smallTalk(text)).toBe(true)
    for (const text of ["fix the tests", "test it", "yo bro fix the build", "help", "why?", "@src/a.ts", "/home/me/a.wav", ""])
      expect(SessionTitle.smallTalk(text)).toBe(false)
  })

  test("the first real request is titled, once", () => {
    expect(SessionTitle.pick(["fix the build"])).toBe(0)
    expect(SessionTitle.pick(["yo bro"])).toBeUndefined()
    expect(SessionTitle.pick(["yo bro", "help me finish this recording"])).toBe(1)
    expect(SessionTitle.pick(["yo bro", "help me finish this recording", "do it"])).toBeUndefined()
    expect(SessionTitle.pick(["fix the build", "now the docs"])).toBeUndefined()
    expect(SessionTitle.pick([])).toBeUndefined()
  })
})
