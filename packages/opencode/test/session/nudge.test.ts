import { describe, expect, test } from "bun:test"
import {
  MAX_STALL_PUSHES,
  STALL_TOOL_CALLS,
  detectReasoningRepetition,
  dryToolCalls,
  nudgeReason,
  shouldPushStall,
  shouldVerifyBeforeFinish,
  stallText,
} from "../../src/session/nudge"
import { SystemPrompt } from "../../src/session/system"

describe("nudgeReason", () => {
  // Real step endings from the 22 Oct Terminal-Bench run where the turn stopped with the work half done.
  test("an announced action with no tool call gets a nudge", () => {
    expect(nudgeReason("stop", "Now I will run the tests to see what happens:")).toBe("announce")
    expect(nudgeReason("stop", "Still out of range. Let me add debug output to see what's happening:")).toBe("announce")
    expect(nudgeReason("stop", "The build failed on the import.\n\nLet me fix the import path.")).toBe("announce")
    expect(nudgeReason("stop", "Okay, now I'll check the log file...")).toBe("announce")
    expect(nudgeReason("stop", "**Next, I will try a different seed:**")).toBe("announce")
  })

  // 15 Dec: after saving a memory the model said "Saved. I'll use tabs for indentation in all code going forward.",
  // the nudge read it as an unfinished step, and the model had to answer a second time.
  test("a standing promise about later work is not an announced next step", () => {
    const done = { usedTools: true }
    expect(nudgeReason("stop", "Saved. I'll use tabs for indentation in all code going forward.", done)).toBeUndefined()
    expect(nudgeReason("stop", "Got it. I'll use tabs from now on.", done)).toBeUndefined()
    expect(nudgeReason("stop", "Noted. I will write tests first in future sessions.", done)).toBeUndefined()
    expect(nudgeReason("stop", "Understood, I'll check with you first next time.", done)).toBeUndefined()
    expect(nudgeReason("stop", "Saved. I'll always use pnpm in this repo.", done)).toBeUndefined()
  })

  test("a real next step is still nudged, even after a promise word elsewhere", () => {
    expect(nudgeReason("stop", "Now I'll run the tests.")).toBe("announce")
    expect(nudgeReason("stop", "Done going forward with the plan. Let me fix the import:")).toBe("announce")
  })

  test("a tool call written as text gets a nudge", () => {
    expect(nudgeReason("stop", "I checked the ratio.\n<image> </function> </tool_call>")).toBe("tool-as-text")
    expect(nudgeReason("stop", '<tool_call>\n{"name": "bash", "arguments": {"command": "ls"}}\n</tool_call>')).toBe(
      "tool-as-text",
    )
    // 12-12: DeepSeek V4.1 DSML and Kimi tool call markup leaked as plain text
    expect(
      nudgeReason(
        "stop",
        'Let me search the filesystem.\n</｜DSML｜ parameter> <｜DSML｜ parameter name="description" string="true">Search</｜DSML｜ parameter> </｜DSML｜ invoke> </｜DSML｜ calls>',
      ),
    ).toBe("tool-as-text")
    expect(nudgeReason("stop", '<｜DSML｜ invoke name="bash">')).toBe("tool-as-text")
    expect(nudgeReason("stop", "<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>bash")).toBe("tool-as-text")
    expect(nudgeReason("stop", "<|tool_calls_section_begin|><|tool_call_begin|>functions.bash:0")).toBe("tool-as-text")
  })

  test("a message cut at the output limit gets a nudge", () => {
    expect(nudgeReason("length", "def main():\n    for i in range(")).toBe("cut")
  })

  test("finished answers and questions do not", () => {
    expect(nudgeReason("stop", "Done. All 3 tests pass and the fix is in src/orders.py:13.")).toBeUndefined()
    expect(nudgeReason("stop", "4")).toBeUndefined()
    expect(nudgeReason("stop", "Should I also update the README?")).toBeUndefined()
    expect(nudgeReason("stop", "Let me know if you want the old behaviour back.")).toBeUndefined()
    expect(nudgeReason("stop", "I'll leave the server running on port 8080.")).toBeUndefined()
    expect(nudgeReason("stop", "Here is the fix:\n```python\nx = float(order['amount'])\n```")).toBeUndefined()
    expect(nudgeReason("stop", "")).toBeUndefined()
    expect(nudgeReason("tool-calls", "Let me run the tests:")).toBeUndefined()
    expect(nudgeReason(undefined, "Let me run the tests:")).toBeUndefined()
    expect(nudgeReason("stop", "Should I delete the old files?")).toBeUndefined()
  })

  test("10-24: tool-call markup quoted in code is an explanation, not a call", () => {
    expect(nudgeReason("stop", "The model must wrap calls in `<tool_call>` tags.")).toBeUndefined()
    expect(nudgeReason("stop", "DeepSeek uses `<｜DSML｜ invoke>` inside code spans.")).toBeUndefined()
    expect(
      nudgeReason(
        "stop",
        'The format is:\n```xml\n<tool_call>\n{"name": "bash"}\n</tool_call>\n```\nThat is all it needs.',
      ),
    ).toBeUndefined()
  })

  test("preserves code-fence parity when a fence opens more than 4000 chars before the end", () => {
    const padding = "x".repeat(4500)
    // Tool-call markup inside a >4000-char code block must stay ignored (no false positive).
    expect(
      nudgeReason("stop", `\`\`\`xml\n${padding}\n<tool_call>{"name":"bash"}</tool_call>\n\`\`\`\nDone.`),
    ).toBeUndefined()
    // Real leaked tool-call markup AFTER a >4000-char code block must still be caught (no false negative).
    expect(nudgeReason("stop", `\`\`\`txt\n${padding}\n\`\`\`\n<tool_call>{"name":"bash"}</tool_call>`)).toBe(
      "tool-as-text",
    )
    // A closed code block before the 4000-char boundary must not invert parity in the tail.
    expect(nudgeReason("stop", `\`\`\`txt\nshort\n\`\`\`\n${padding}\n<tool_call>{"name":"bash"}</tool_call>`)).toBe(
      "tool-as-text",
    )
    // A fence sitting directly across the 4000-char slice boundary keeps its parity.
    const prefix = "a".repeat(200) + "```"
    const body = "b".repeat(3999) + "\n```\n<tool_call>bash</tool_call>"
    expect(nudgeReason("stop", prefix + body)).toBe("tool-as-text")
  })

  test("12-08: an empty reply after tool use gets a nudge", () => {
    expect(nudgeReason("stop", "", { usedTools: true })).toBe("empty")
    expect(nudgeReason("stop", "  \n", { usedTools: true })).toBe("empty")
    expect(nudgeReason("stop", "", { usedTools: true, headless: true })).toBe("empty")
  })

  test("12-08: an empty reply without tool use, or a step that did not stop, gets no empty nudge", () => {
    expect(nudgeReason("stop", "", { usedTools: false })).toBeUndefined()
    expect(nudgeReason("stop", "")).toBeUndefined()
    expect(nudgeReason("length", "", { usedTools: true })).toBe("cut")
    expect(nudgeReason("tool-calls", "", { usedTools: true })).toBeUndefined()
  })

  test("12-08: a headless run that used tools and ends on a question gets a nudge", () => {
    const questions = [
      "Want me to continue with that now?",
      "Analysis done.\n\nWant me to proceed with the row-2 diagnosis and the shrink pass?",
      "**Should I also update the README?**",
    ]
    for (const text of questions) {
      expect(nudgeReason("stop", text, { headless: true, usedTools: true })).toBe("question")
      expect(nudgeReason("stop", text, { headless: false, usedTools: true })).toBeUndefined()
      expect(nudgeReason("stop", text)).toBeUndefined()
    }
    expect(nudgeReason("stop", "Done. Is 3 the right count", { headless: true, usedTools: true })).toBeUndefined()
  })

  test("12-08: a headless question with no tool use in the turn gets no nudge", () => {
    expect(nudgeReason("stop", "Which file do you mean?", { headless: true })).toBeUndefined()
    expect(nudgeReason("stop", "Which file do you mean?", { headless: true, usedTools: false })).toBeUndefined()
  })

  test("12-08: a full-width question mark counts as a question mark", () => {
    expect(nudgeReason("stop", "分析完成。要我继续吗？", { headless: true, usedTools: true })).toBe("question")
    expect(nudgeReason("stop", "**要我继续吗？**", { headless: true, usedTools: true })).toBe("question")
    expect(nudgeReason("stop", "要我继续吗？", { usedTools: true })).toBeUndefined()
    // a question is never an announcement
    expect(nudgeReason("stop", "Let me run the tests？")).toBeUndefined()
    expect(nudgeReason("stop", "Let me run the tests？", { usedTools: true })).toBeUndefined()
  })

  test("12-14: Kimi-K3 XTML tool markup leaked inside reasoning or text gets tool-as-text nudge even on Step 1", () => {
    const xtmlReasoning =
      '<|open|>response<|sep|><|close|>response<|sep|><|open|>tools<|sep|><|open|>call tool="todowrite" index="1"<|sep|><|open|>argument key="todos" type="array"<|sep|>[]<|close|>argument<|sep|><|close|>call<|sep|><|close|>tools<|sep|><|close|>message<|sep|>'
    expect(nudgeReason("stop", "", { usedTools: false, headless: true, reasoning: xtmlReasoning })).toBe("tool-as-text")
    expect(nudgeReason("stop", "", { usedTools: false, headless: false, reasoning: xtmlReasoning })).toBe(
      "tool-as-text",
    )
    expect(nudgeReason("stop", '<|open|>call tool="bash" index="1"<|sep|>', { usedTools: false })).toBe("tool-as-text")
    // Quoted XTML in markdown code remains ignored
    expect(nudgeReason("stop", "Kimi K3 uses `<|open|>tools<|sep|>` in its chat template.")).toBeUndefined()
  })

  test("12-14: headless Step-1 empty reply after reasoning or placeholder stub gets empty nudge, normal Q&A does not", () => {
    expect(nudgeReason("stop", "", { usedTools: false, headless: true, reasoning: "Let me inspect /app first." })).toBe(
      "empty",
    )
    expect(nudgeReason("stop", "Placeholder only; no tools were used.", { usedTools: false, headless: true })).toBe(
      "empty",
    )
    // Normal headless text answers (e.g. identity checks) never trigger a nudge
    expect(nudgeReason("stop", "I was built by Praex.", { usedTools: false, headless: true })).toBeUndefined()
    expect(
      nudgeReason("stop", "Placeholder only; no tools were used.", { usedTools: false, headless: false }),
    ).toBeUndefined()
  })
})

describe("shouldVerifyBeforeFinish", () => {
  const base = {
    alreadyRan: false,
    headless: true,
    parentID: undefined,
    agent: "build",
    atStepLimit: false,
    orphan: false,
    hasError: false,
    isSummary: false,
    editedFiles: true,
    toolCallCount: 6,
  }

  test("fires by default on multi-step headless engineering turns up to maxRounds", () => {
    expect(shouldVerifyBeforeFinish(base)).toBe(true)
    expect(shouldVerifyBeforeFinish({ ...base, roundsRun: 0, maxRounds: 2 })).toBe(true)
    expect(shouldVerifyBeforeFinish({ ...base, roundsRun: 1, maxRounds: 2 })).toBe(true)
    expect(shouldVerifyBeforeFinish({ ...base, roundsRun: 2, maxRounds: 2 })).toBe(false)
    expect(shouldVerifyBeforeFinish({ ...base, editedFiles: false, toolCallCount: 5 })).toBe(true)
    expect(shouldVerifyBeforeFinish({ ...base, editedFiles: false, toolCallCount: 4 })).toBe(false)
    expect(shouldVerifyBeforeFinish({ ...base, alreadyRan: true })).toBe(false)
    expect(shouldVerifyBeforeFinish({ ...base, headless: false })).toBe(false)
    expect(shouldVerifyBeforeFinish({ ...base, parentID: "ses_parent" })).toBe(false)
    expect(shouldVerifyBeforeFinish({ ...base, agent: "plan" })).toBe(false)
    expect(shouldVerifyBeforeFinish({ ...base, atStepLimit: true })).toBe(false)
    expect(shouldVerifyBeforeFinish({ ...base, hasError: true })).toBe(false)
  })
})

describe("detectReasoningRepetition", () => {
  test("catches degenerate periodic reasoning loops early without false positives", () => {
    const shadowRelayLoop = "Perhaps IV = " + "= **IV ".repeat(200)
    expect(detectReasoningRepetition(shadowRelayLoop)).toBe(true)

    const repeatedSentence = "Initial thoughts. " + "Wait, let me double check the IV offset. ".repeat(30)
    expect(detectReasoningRepetition(repeatedSentence)).toBe(true)

    // Short text never triggers
    expect(detectReasoningRepetition("= **IV ".repeat(80))).toBe(false)

    // Normal varied reasoning never triggers
    const normal = Array.from(
      { length: 80 },
      (_, i) => `Step ${i}: check hypothesis ${i * 7} against file ${i}.py.`,
    ).join(" ")
    expect(detectReasoningRepetition(normal)).toBe(false)

    // Markdown separators and repeated single-digit zeros never trigger
    expect(detectReasoningRepetition("Analysis:\n" + "| --- ".repeat(250))).toBe(false)
    expect(detectReasoningRepetition("Vector:\n" + "0, ".repeat(400))).toBe(false)
  })
})

describe("isPraexModel", () => {
  test("Praex model ids", () => {
    for (const id of ["velox-iii", "velox-ii-baked", "faber-ii", "lucia-ii", "Velox"])
      expect(SystemPrompt.isPraexModel(id)).toBe(true)
    for (const id of ["qwen3.8-27b", "glm-5.3", "claude-sonnet-5-5", "veloxity", "gpt-5"])
      expect(SystemPrompt.isPraexModel(id)).toBe(false)
  })
})

// 12-17: one ab20 trial ran 495 steps and 2 h 35 min without writing a single file, while the other sample of
// the same task passed in 31 min. The exact-repeat detector never fired: every probe was a little different.
describe("stall push", () => {
  const user = (id: string) => ({ info: { id, role: "user", time: { created: 1_000 } }, parts: [] }) as any
  const tool = (name: string, status = "completed", end = 5_000) => ({
    type: "tool",
    tool: name,
    state: status === "completed" ? { status, input: {}, time: { start: end - 1, end } } : { status, input: {} },
  })
  const assistant = (id: string, parts: unknown[]) => ({ info: { id, role: "assistant" }, parts }) as any

  test("dryToolCalls counts tool calls since the last file-writing tool of the turn", () => {
    const msgs = [
      user("msg_1"),
      assistant("msg_2", [tool("bash"), tool("read"), { type: "text", text: "thinking" }]),
      assistant("msg_3", [tool("grep"), tool("bash", "error")]),
    ]
    expect(dryToolCalls(msgs, "msg_1" as any)).toEqual({ calls: 4, lastWriteAt: undefined })
    // Calls from an earlier turn do not count.
    expect(dryToolCalls(msgs, "msg_2" as any)).toEqual({ calls: 2, lastWriteAt: undefined })
    // A completed write resets the streak; a failed or still-running one does not.
    const withWrite = [...msgs, assistant("msg_4", [tool("write", "completed", 9_000), tool("bash")])]
    expect(dryToolCalls(withWrite, "msg_1" as any)).toEqual({ calls: 1, lastWriteAt: 9_000 })
    const failedEdit = [...msgs, assistant("msg_4", [tool("edit", "error"), tool("apply_patch", "running")])]
    expect(dryToolCalls(failedEdit, "msg_1" as any)).toEqual({ calls: 5, lastWriteAt: undefined })
    expect(dryToolCalls([user("msg_1")], "msg_1" as any)).toEqual({ calls: 0, lastWriteAt: undefined })
  })

  test("shouldPushStall fires once per window, only in a headless top-level run, at most three times", () => {
    const base = { calls: STALL_TOOL_CALLS, mark: 0, pushes: 0, headless: true, agent: "build" }
    expect(STALL_TOOL_CALLS).toBe(40)
    expect(MAX_STALL_PUSHES).toBe(3)
    expect(shouldPushStall(base)).toBe(true)
    expect(shouldPushStall({ ...base, calls: STALL_TOOL_CALLS - 1 })).toBe(false)
    // After a push at 40 the next one needs another full window.
    expect(shouldPushStall({ ...base, calls: 79, mark: 40, pushes: 1 })).toBe(false)
    expect(shouldPushStall({ ...base, calls: 80, mark: 40, pushes: 1 })).toBe(true)
    expect(shouldPushStall({ ...base, calls: 400, mark: 120, pushes: MAX_STALL_PUSHES })).toBe(false)
    // Someone is watching, a subagent reports to its parent, and plan mode is meant to write nothing.
    expect(shouldPushStall({ ...base, headless: false })).toBe(false)
    expect(shouldPushStall({ ...base, parentID: "ses_parent" })).toBe(false)
    expect(shouldPushStall({ ...base, agent: "plan" })).toBe(false)
  })

  test("stallText names the count and leaves answer-only work and work outside the workspace alone", () => {
    const text = stallText(40)
    expect(text).toContain("40 tool calls")
    expect(text).toContain("simplest version that could work")
    // An audit that only reads, or a task that changes things outside the workspace, must not be rushed.
    expect(text).toContain("the request does not ask for files")
    expect(text).toContain("changes are being made elsewhere")
    expect(text).toContain("ignore this message and carry on")
    expect(text).not.toContain("as soon as")
  })
})
