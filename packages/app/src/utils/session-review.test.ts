import { describe, expect, test } from "bun:test"
import type { Message } from "@opencode-ai/sdk/v2/client"
import { changedTurn, needsReview, pruned } from "./session-review"

const user = (id: string, files: number) =>
  ({
    id,
    role: "user",
    sessionID: "s1",
    time: { created: 1 },
    summary: { diffs: Array.from({ length: files }, (_, i) => ({ file: `f${i}`, additions: 1, deletions: 0 })) },
  }) as unknown as Message

describe("session review", () => {
  test("a user turn with a non-empty diff is a changing turn", () => {
    expect(changedTurn(user("msg_2", 2))).toBe("msg_2")
    expect(changedTurn(user("msg_2", 0))).toBeUndefined()
    expect(changedTurn({ id: "msg_3", role: "assistant" } as unknown as Message)).toBeUndefined()
  })

  test("changes need review until that turn is kept", () => {
    const state = { changed: { s1: "msg_5" }, kept: {} as Record<string, string | undefined> }
    expect(needsReview(state, { id: "s1" })).toBe(true)
    expect(needsReview({ ...state, kept: { s1: "msg_5" } }, { id: "s1" })).toBe(false)
    expect(needsReview({ ...state, kept: { s1: "msg_3" } }, { id: "s1" })).toBe(true)
    expect(needsReview(state, { id: "s2" })).toBe(false)
  })

  test("an undone turn needs no review", () => {
    const state = { changed: { s1: "msg_5" }, kept: {} }
    expect(needsReview(state, { id: "s1", revert: { messageID: "msg_5" } })).toBe(false)
    expect(needsReview(state, { id: "s1", revert: { messageID: "msg_4" } })).toBe(false)
    expect(needsReview(state, { id: "s1", revert: { messageID: "msg_6" } })).toBe(true)
  })

  test("pruning keeps the newest entries", () => {
    expect(pruned({ a: "1", b: "2" }, 3)).toBeUndefined()
    expect(pruned({ a: "1", b: "2", c: "3", d: undefined, e: "5" }, 2)).toEqual({ c: "3", e: "5" })
  })
})
