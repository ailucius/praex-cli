import { describe, expect, test } from "bun:test"
import {
  distanceFromBottom,
  INITIAL_SCROLL_FOLLOW_STATE,
  isAtBottom,
  normalizeMouseScrollDirection,
  reduceScrollFollow,
  reuseSegments,
  shouldShowNewOutputPill,
  type ScrollMetrics,
} from "../../src/util/scroll-follow"
import { groupActivity, sameActivity } from "../../src/util/work-groups"
import type { AssistantMessage, Part } from "@opencode-ai/sdk/v2"

const overflow: ScrollMetrics = { scrollTop: 60, scrollHeight: 100, viewportHeight: 40 }
const oneLineUp: ScrollMetrics = { scrollTop: 59, scrollHeight: 100, viewportHeight: 40 }
const twoLinesUp: ScrollMetrics = { scrollTop: 58, scrollHeight: 100, viewportHeight: 40 }
const midScroll: ScrollMetrics = { scrollTop: 25, scrollHeight: 100, viewportHeight: 40 }
const noOverflow: ScrollMetrics = { scrollTop: 0, scrollHeight: 20, viewportHeight: 40 }

describe("scroll-follow state machine", () => {
  test("starts following at bottom with no new-output indicator", () => {
    expect(INITIAL_SCROLL_FOLLOW_STATE).toEqual({ following: true, hasNewOutput: false })
    expect(shouldShowNewOutputPill(INITIAL_SCROLL_FOLLOW_STATE, true)).toBe(false)
    expect(shouldShowNewOutputPill(INITIAL_SCROLL_FOLLOW_STATE, false)).toBe(false)
  })

  test("ignores scroll-up when content fits within the viewport", () => {
    const next = reduceScrollFollow(INITIAL_SCROLL_FOLLOW_STATE, {
      type: "userScrollUp",
      metrics: noOverflow,
    })
    expect(next).toBe(INITIAL_SCROLL_FOLLOW_STATE)
  })

  test("pauses auto-follow on scroll-up and stays paused across streaming chunks", () => {
    const paused = reduceScrollFollow(INITIAL_SCROLL_FOLLOW_STATE, {
      type: "userScrollUp",
      metrics: overflow,
    })
    expect(paused).toEqual({ following: false, hasNewOutput: false })
    expect(shouldShowNewOutputPill(paused, true)).toBe(true)
    expect(shouldShowNewOutputPill(paused, false)).toBe(false)

    // Incoming tokens while paused mark unread output and NEVER snap back to following.
    const streamed = reduceScrollFollow(paused, { type: "streamOutput" })
    expect(streamed).toEqual({ following: false, hasNewOutput: true })
    expect(shouldShowNewOutputPill(streamed, true)).toBe(true)
    // Remains visible even after stream completes until user jumps or scrolls down.
    expect(shouldShowNewOutputPill(streamed, false)).toBe(true)

    // Subsequent chunks return identical reference (no unnecessary signal updates).
    expect(reduceScrollFollow(streamed, { type: "streamOutput" })).toBe(streamed)
  })

  test("stays paused when scrolling down partially, and re-engages within 1-line bottom threshold", () => {
    let state = reduceScrollFollow(INITIAL_SCROLL_FOLLOW_STATE, { type: "userScrollUp", metrics: overflow })
    state = reduceScrollFollow(state, { type: "streamOutput" })

    const stillMid = reduceScrollFollow(state, { type: "userScrollDown", metrics: midScroll })
    expect(stillMid).toBe(state)
    expect(stillMid.following).toBe(false)

    // 2 lines above bottom stays paused.
    expect(distanceFromBottom(twoLinesUp)).toBe(2)
    expect(isAtBottom(twoLinesUp)).toBe(false)
    const stillTwoUp = reduceScrollFollow(state, { type: "userScrollDown", metrics: twoLinesUp })
    expect(stillTwoUp).toBe(state)
    expect(stillTwoUp.following).toBe(false)

    // Default threshold = 1 treats 1-line rounding at the bottom as at-bottom.
    expect(distanceFromBottom(oneLineUp)).toBe(1)
    expect(isAtBottom(oneLineUp)).toBe(true)
    expect(isAtBottom(oneLineUp, 0)).toBe(false)
    const atOneUp = reduceScrollFollow(state, { type: "userScrollDown", metrics: oneLineUp })
    expect(atOneUp).toEqual({ following: true, hasNewOutput: false })
  })

  test("clears paused state when viewport resize or content shrink removes overflow", () => {
    let state = reduceScrollFollow(INITIAL_SCROLL_FOLLOW_STATE, { type: "userScrollUp", metrics: overflow })
    state = reduceScrollFollow(state, { type: "streamOutput" })

    // Still overflowing -> stays paused.
    expect(reduceScrollFollow(state, { type: "viewportChange", metrics: midScroll })).toBe(state)

    // Content now fits inside viewport -> clears paused and unread pill.
    const cleared = reduceScrollFollow(state, { type: "viewportChange", metrics: noOverflow })
    expect(cleared).toEqual({ following: true, hasNewOutput: false })
    expect(shouldShowNewOutputPill(cleared, true)).toBe(false)
  })

  test("re-engages auto-follow and clears pill when scrolled all the way to bottom", () => {
    let state = reduceScrollFollow(INITIAL_SCROLL_FOLLOW_STATE, { type: "userScrollUp", metrics: overflow })
    state = reduceScrollFollow(state, { type: "streamOutput" })

    const atBottom = reduceScrollFollow(state, { type: "userScrollDown", metrics: overflow })
    expect(atBottom).toEqual({ following: true, hasNewOutput: false })
    expect(shouldShowNewOutputPill(atBottom, true)).toBe(false)
  })

  test("jumpToBottom and reset resume following and clear unread output", () => {
    let state = reduceScrollFollow(INITIAL_SCROLL_FOLLOW_STATE, { type: "userScrollUp", metrics: overflow })
    state = reduceScrollFollow(state, { type: "streamOutput" })

    const jumped = reduceScrollFollow(state, { type: "jumpToBottom" })
    expect(jumped).toEqual({ following: true, hasNewOutput: false })
    expect(reduceScrollFollow(jumped, { type: "jumpToBottom" })).toBe(jumped)

    const reset = reduceScrollFollow(state, { type: "reset" })
    expect(reset).toEqual({ following: true, hasNewOutput: false })
  })

  test("normalizes shift-modified wheel events without remapping horizontal scroll to vertical", () => {
    expect(normalizeMouseScrollDirection("up", false)).toBe("up")
    expect(normalizeMouseScrollDirection("down", false)).toBe("down")
    expect(normalizeMouseScrollDirection("up", true)).toBe("left")
    expect(normalizeMouseScrollDirection("down", true)).toBe("right")
    expect(normalizeMouseScrollDirection("left", true)).toBe("left")
    expect(normalizeMouseScrollDirection("right", true)).toBe("right")
    expect(normalizeMouseScrollDirection(undefined, false)).toBeUndefined()
  })
})

describe("streaming segment and activity reuse", () => {
  test("reuseSegments keeps identical references for completed earlier segments", () => {
    const first = [
      { type: "markdown", text: "Intro paragraph" },
      { type: "code", lang: "ts", text: "const x = 1" },
    ]
    const next = [
      { type: "markdown", text: "Intro paragraph" },
      { type: "code", lang: "ts", text: "const x = 1\nconst y = 2" },
    ]

    const reused = reuseSegments(first, next)
    expect(reused[0]).toBe(first[0])
    expect(reused[1]).toBe(next[1])

    // Identical segment list returns previous array reference.
    const unchanged = reuseSegments(reused, [
      { type: "markdown", text: "Intro paragraph" },
      { type: "code", lang: "ts", text: "const x = 1\nconst y = 2" },
    ])
    expect(unchanged).toBe(reused)
  })

  test("sameActivity treats streaming text deltas without tool changes as equal", () => {
    const msg = {
      id: "msg_1",
      sessionID: "ses_1",
      role: "assistant",
      agent: "build",
      modelID: "claude",
      providerID: "anthropic",
      parentID: "msg_0",
      mode: "build",
      path: { cwd: "/repo", root: "/repo" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 1 },
    } as AssistantMessage

    const readPart = {
      id: "part_tool",
      sessionID: "ses_1",
      messageID: "msg_1",
      type: "tool",
      callID: "call_1",
      tool: "read",
      state: {
        status: "completed",
        input: { filePath: "/repo/a.ts" },
        output: "ok",
        title: "a.ts",
        metadata: {},
        time: { start: 1, end: 2 },
      },
    } as Part

    const textA = {
      id: "part_text",
      sessionID: "ses_1",
      messageID: "msg_1",
      type: "text",
      text: "Working on",
    } as Part

    const textB = { ...textA, text: "Working on the fix now" } as Part

    const a = groupActivity([msg], { msg_1: [readPart, textA] })
    const b = groupActivity([msg], { msg_1: [readPart, textB] })
    expect(sameActivity(a, b)).toBe(true)
  })
})
