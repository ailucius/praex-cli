import { describe, expect, test } from "bun:test"
import type { AssistantMessage, Message, Part, Todo, UserMessage } from "@opencode-ai/sdk/v2"
import { formatElapsedFocus, resolveLiveFocus, toolActivityKey } from "./session-live-focus"

const userMsg = (id: string, created: number): UserMessage =>
  ({
    id,
    sessionID: "ses_1",
    role: "user",
    time: { created },
    agent: "build",
    model: { providerID: "openai", modelID: "gpt-5" },
  }) as unknown as UserMessage

const assistantMsg = (id: string, parentID: string, created: number, completed?: number): AssistantMessage =>
  ({
    id,
    sessionID: "ses_1",
    role: "assistant",
    parentID,
    time: completed !== undefined ? { created, completed } : { created },
  }) as unknown as AssistantMessage

const toolPart = (id: string, tool: string, status: "pending" | "running" | "completed" | "error"): Part =>
  ({
    id,
    sessionID: "ses_1",
    messageID: "msg_a1",
    type: "tool",
    callID: `call_${id}`,
    tool,
    state: { status, input: {} },
  }) as unknown as Part

describe("resolveLiveFocus", () => {
  test("returns undefined when session is idle and no todo is in progress", () => {
    const todos: Todo[] = [{ content: "Done item", status: "completed", priority: "medium" }]
    expect(
      resolveLiveFocus({
        status: { type: "idle" },
        todos,
        messages: [],
        partsByMessage: () => undefined,
      }),
    ).toBeUndefined()
  })

  test("prefers active in-progress todo title over running tools", () => {
    const messages: Message[] = [userMsg("msg_u1", 1000), assistantMsg("msg_a1", "msg_u1", 1200)]
    const todos: Todo[] = [
      { content: "Read config", status: "completed", priority: "medium" },
      { content: "Refactor auth middleware", status: "in_progress", priority: "high" },
    ]
    const focus = resolveLiveFocus({
      status: { type: "busy" },
      todos,
      messages,
      partsByMessage: () => [toolPart("p1", "bash", "running")],
    })
    expect(focus).toEqual({
      label: { kind: "todo", text: "Refactor auth middleware" },
      startedAt: 1000,
    })
  })

  test("does not show live busy focus or timer when session status is idle or missing, even with stale in-progress todos", () => {
    const todos: Todo[] = [{ content: "Run test suite", status: "in_progress", priority: "medium" }]
    expect(
      resolveLiveFocus({
        status: { type: "idle" },
        todos,
        messages: [userMsg("msg_u1", 5000)],
        partsByMessage: () => undefined,
      }),
    ).toBeUndefined()
    expect(
      resolveLiveFocus({
        status: undefined,
        todos,
        messages: [userMsg("msg_u1", 5000)],
        partsByMessage: () => undefined,
      }),
    ).toBeUndefined()
  })

  test("shows live focus when session status is retrying", () => {
    const todos: Todo[] = [{ content: "Run test suite", status: "in_progress", priority: "medium" }]
    const focus = resolveLiveFocus({
      status: { type: "retry", attempt: 2, message: "Rate limited", next: 9000 },
      todos,
      messages: [userMsg("msg_u1", 5000)],
      partsByMessage: () => undefined,
    })
    expect(focus).toEqual({
      label: { kind: "todo", text: "Run test suite" },
      startedAt: 5000,
    })
  })

  test("falls back to the newest running tool activity verb when busy without active todos", () => {
    const messages: Message[] = [userMsg("msg_u1", 2000), assistantMsg("msg_a1", "msg_u1", 2100)]
    const focus = resolveLiveFocus({
      status: { type: "busy" },
      todos: [],
      messages,
      partsByMessage: (id) =>
        id === "msg_a1"
          ? [toolPart("p1", "read", "completed"), toolPart("p2", "apply_patch", "running")]
          : undefined,
    })
    expect(focus).toEqual({
      label: { kind: "activity", key: "session.header.focus.editing" },
      startedAt: 2000,
    })
  })

  test("falls back to thinking when busy with no running tool parts", () => {
    const messages: Message[] = [userMsg("msg_u1", 3000), assistantMsg("msg_a1", "msg_u1", 3100)]
    const focus = resolveLiveFocus({
      status: { type: "busy" },
      todos: [],
      messages,
      partsByMessage: () => [toolPart("p1", "grep", "completed")],
    })
    expect(focus).toEqual({
      label: { kind: "activity", key: "session.header.focus.thinking" },
      startedAt: 3000,
    })
  })

  test("maps tool names to calm high-level verbs", () => {
    expect(toolActivityKey("edit")).toBe("session.header.focus.editing")
    expect(toolActivityKey("write")).toBe("session.header.focus.editing")
    expect(toolActivityKey("apply_patch")).toBe("session.header.focus.editing")
    expect(toolActivityKey("bash")).toBe("session.header.focus.running")
    expect(toolActivityKey("read")).toBe("session.header.focus.reading")
    expect(toolActivityKey("grep")).toBe("session.header.focus.searching")
    expect(toolActivityKey("glob")).toBe("session.header.focus.searching")
    expect(toolActivityKey("webfetch")).toBe("session.header.focus.web")
    expect(toolActivityKey("task")).toBe("session.header.focus.agent")
    expect(toolActivityKey("todowrite")).toBe("session.header.focus.planning")
    expect(toolActivityKey("custom_mcp_tool")).toBe("session.header.focus.working")
  })
})

describe("formatElapsedFocus", () => {
  test("formats seconds, minutes, and hours cleanly", () => {
    expect(formatElapsedFocus(-500)).toBe("0s")
    expect(formatElapsedFocus(0)).toBe("0s")
    expect(formatElapsedFocus(9500)).toBe("9s")
    expect(formatElapsedFocus(59_999)).toBe("59s")
    expect(formatElapsedFocus(60_000)).toBe("1m 00s")
    expect(formatElapsedFocus(65_000)).toBe("1m 05s")
    expect(formatElapsedFocus(3_600_000)).toBe("1h 00m")
    expect(formatElapsedFocus(3_900_000)).toBe("1h 05m")
  })
})
