import { describe, expect, test } from "bun:test"
import {
  answerAfter,
  applyPilotSseEvent,
  buildPilotPromptParts,
  buildSidecarUrl,
  createInitialPilotRunState,
  derivePilotStatusBadge,
  estimatePilotHudHeight,
  formatPilotToolSummary,
  formatPulseBudgetSummary,
  formatPulseDuration,
  formatPulseModelBadge,
  getPilotAssistantText,
  hydratePilotMessages,
  parsePilotModelRef,
  permissionRulesForScope,
  sidecarAuthHeader,
  suggestSkillName,
} from "./pilot-hud-state"

describe("Pilot HUD prompt parts", () => {
  test("attaches only explicitly selected context chips", () => {
    const parts = buildPilotPromptParts({
      text: "Explain this error",
      attachScreen: {
        dataUrl: "data:image/png;base64,SCREEN",
        width: 1920,
        height: 1080,
        displayName: "Display 1",
      },
      attachWindow: {
        id: "w1",
        name: "VS Code - app.tsx",
        thumbnailDataUrl: "data:image/png;base64,WIN",
      },
      attachClipboardText: "TypeError: undefined is not a function",
      attachClipboardImage: null,
    })

    expect(parts).toHaveLength(3)
    expect(parts[0]).toEqual({
      type: "text",
      text: "<attached_clipboard>\nTypeError: undefined is not a function\n</attached_clipboard>\n\nExplain this error",
    })
    expect(parts[1]).toEqual({
      type: "file",
      mime: "image/png",
      filename: "pilot-screen.png",
      url: "data:image/png;base64,SCREEN",
    })
    expect(parts[2]).toEqual({
      type: "file",
      mime: "image/png",
      filename: "pilot-window-vs-code-app-tsx.png",
      url: "data:image/png;base64,WIN",
    })
  })

  test("formats sidecar URLs and Basic auth cleanly", () => {
    expect(buildSidecarUrl("http://127.0.0.1:4096", "/session", "/home/dev/app")).toBe(
      "http://127.0.0.1:4096/session?directory=%2Fhome%2Fdev%2Fapp",
    )
    expect(sidecarAuthHeader("opencode", "secret")).toBe(`Basic ${Buffer.from("opencode:secret").toString("base64")}`)
    expect(sidecarAuthHeader("opencode", null)).toBeUndefined()
  })
})

describe("Pilot HUD SSE reducer", () => {
  test("streams assistant text, ignores user message parts, tracks tool rows and permissions", () => {
    let state = createInitialPilotRunState("ses_1")

    // Ignore events from unrelated sessions
    state = applyPilotSseEvent(state, {
      type: "message.updated",
      properties: { info: { id: "msg_other", sessionID: "ses_other", role: "assistant" } },
    })
    expect(state.assistantMessageIDs).toEqual([])

    // Register user + assistant messages
    state = applyPilotSseEvent(state, {
      type: "message.updated",
      properties: { info: { id: "msg_user", sessionID: "ses_1", role: "user" } },
    })
    state = applyPilotSseEvent(state, {
      type: "message.updated",
      properties: { info: { id: "msg_asst", sessionID: "ses_1", role: "assistant" } },
    })

    // User text part must never appear in assistant output
    state = applyPilotSseEvent(state, {
      type: "message.part.updated",
      properties: {
        part: { id: "p_user", sessionID: "ses_1", messageID: "msg_user", type: "text", text: "User prompt" },
      },
    })
    expect(getPilotAssistantText(state)).toBe("")

    // Streaming assistant delta + update
    state = applyPilotSseEvent(state, {
      type: "message.part.delta",
      properties: { sessionID: "ses_1", messageID: "msg_asst", partID: "p_1", field: "text", delta: "Fixed " },
    })
    state = applyPilotSseEvent(state, {
      type: "message.part.delta",
      properties: { sessionID: "ses_1", messageID: "msg_asst", partID: "p_1", field: "text", delta: "the build." },
    })
    expect(getPilotAssistantText(state)).toBe("Fixed the build.")

    // Tool call tracks desktop control active state
    state = applyPilotSseEvent(state, {
      type: "message.part.updated",
      properties: {
        part: {
          id: "t_1",
          sessionID: "ses_1",
          messageID: "msg_asst",
          type: "tool",
          tool: "desktop_action",
          state: { status: "running", input: { action: "click", app: "Figma" } },
        },
      },
    })
    expect(state.desktopControlActive).toBe(true)
    expect(state.tools[0]?.label).toBe("Desktop action click")

    // Permission prompt arrives & clears on reply
    state = applyPilotSseEvent(state, {
      type: "permission.asked",
      properties: {
        id: "perm_1",
        sessionID: "ses_1",
        permission: "desktop_act",
        patterns: ["Figma"],
        always: ["Figma"],
        metadata: { detail: "Click Export button", risk: 'Clicks "Export" in Figma' },
      },
    })
    expect(state.permissions).toHaveLength(1)
    expect(state.permissions[0]?.risk).toBe('Clicks "Export" in Figma')
    expect(state.permissions[0]?.always).toEqual(["Figma"])

    state = applyPilotSseEvent(state, {
      type: "permission.replied",
      properties: { sessionID: "ses_1", requestID: "perm_1" },
    })
    expect(state.permissions).toHaveLength(0)

    // Tool completes and session goes idle -> done
    state = applyPilotSseEvent(state, {
      type: "message.part.updated",
      properties: {
        part: {
          id: "t_1",
          sessionID: "ses_1",
          messageID: "msg_asst",
          type: "tool",
          tool: "desktop_action",
          state: { status: "completed", title: "Clicked Export" },
        },
      },
    })
    state = applyPilotSseEvent(state, {
      type: "session.status",
      properties: { sessionID: "ses_1", status: { type: "idle" } },
    })
    expect(state.desktopControlActive).toBe(false)
    expect(state.status).toBe("done")
  })
})

describe("Pilot HUD formatting helpers", () => {
  test("formats tool summaries cleanly without dumping raw JSON", () => {
    expect(formatPilotToolSummary("read", undefined, { filePath: "src/index.ts" })).toBe("Read src/index.ts")
    expect(formatPilotToolSummary("bash", "Run tests", { command: "bun test" })).toBe("Run tests")
    expect(formatPilotToolSummary("desktop_snapshot")).toBe("Desktop inspect")
  })

  test("suggests clean skill slugs and scales HUD height within bounds", () => {
    expect(suggestSkillName("Check CI failures and summarize root causes!")).toBe("check-ci-failures-and")
    expect(
      estimatePilotHudHeight({
        hasAttachments: false,
        windowPickerOpen: false,
        toolCount: 0,
        answerLength: 0,
        permissionCount: 0,
        hasError: false,
        showPostActions: false,
        drawerOpen: "none",
      }),
    ).toBe(132)
    expect(
      estimatePilotHudHeight({
        hasAttachments: false,
        windowPickerOpen: false,
        toolCount: 0,
        answerLength: 0,
        permissionCount: 0,
        hasError: false,
        showPostActions: false,
        drawerOpen: "none",
        voiceChoiceOpen: true,
      }),
    ).toBeGreaterThan(132)
    expect(
      estimatePilotHudHeight({
        hasAttachments: true,
        windowPickerOpen: true,
        panelOpen: "briefs",
        toolCount: 5,
        answerLength: 1000,
        permissionCount: 1,
        hasError: true,
        showPostActions: true,
        drawerOpen: "schedule",
      }),
    ).toBe(600)

    const pulseHeight = estimatePilotHudHeight({
      hasAttachments: false,
      windowPickerOpen: false,
      panelOpen: "pulse",
      toolCount: 0,
      answerLength: 0,
      permissionCount: 0,
      hasError: false,
      showPostActions: false,
      drawerOpen: "none",
    })
    const pulseExpandedHeight = estimatePilotHudHeight({
      hasAttachments: false,
      windowPickerOpen: false,
      panelOpen: "pulse",
      panelExpanded: true,
      toolCount: 0,
      answerLength: 0,
      permissionCount: 0,
      hasError: false,
      showPostActions: false,
      drawerOpen: "none",
    })
    const memoryHeight = estimatePilotHudHeight({
      hasAttachments: false,
      windowPickerOpen: false,
      panelOpen: "memory",
      toolCount: 0,
      answerLength: 0,
      permissionCount: 0,
      hasError: false,
      showPostActions: false,
      drawerOpen: "none",
    })
    expect(pulseHeight).toBeGreaterThan(400)
    expect(pulseExpandedHeight).toBeGreaterThan(pulseHeight)
    expect(pulseExpandedHeight).toBeLessThanOrEqual(600)
    expect(memoryHeight).toBeGreaterThan(380)
    expect(memoryHeight).toBeLessThanOrEqual(600)

    expect(parsePilotModelRef("praex/velox-iv")).toEqual({ providerID: "praex", modelID: "velox-iv" })
    expect(parsePilotModelRef("invalid-model")).toBeUndefined()
    expect(formatPulseModelBadge("ollama/qwen3", 0)).toBe("Local / $0")
    expect(formatPulseModelBadge("praex/faber-iii", 0.12)).toBe("praex/faber-iii")
    expect(formatPulseModelBadge(undefined, 0)).toBe("Local / $0")
    expect(
      formatPulseBudgetSummary(
        { runs: 3, costUsd: 0.45, overBudget: false },
        { dailyBudgetUsd: 2, maxRunsPerDay: 10 },
      ),
    ).toBe("$0.45 / $2.00, 3 / 10 runs")
    expect(formatPulseDuration(1000, 1450)).toBe("<1s")
    expect(formatPulseDuration(1000, 76000)).toBe("1m 15s")
  })

  test("derives concise live status badges across tool calls, approvals, and idle states", () => {
    const idle = createInitialPilotRunState("ses_1")
    expect(derivePilotStatusBadge(idle)).toEqual({ tone: "idle", label: "Cursor stays free" })

    const reading = {
      ...idle,
      status: "running" as const,
      tools: [{ id: "t1", tool: "read", label: "Read app.ts", status: "running" as const }],
    }
    expect(derivePilotStatusBadge(reading)).toEqual({ tone: "busy", label: "Reading files" })

    const editing = {
      ...idle,
      status: "running" as const,
      tools: [{ id: "t2", tool: "edit", label: "Edited app.ts", status: "running" as const }],
    }
    expect(derivePilotStatusBadge(editing)).toEqual({ tone: "busy", label: "Editing code" })

    const waiting = {
      ...editing,
      permissions: [{ id: "p1", sessionID: "ses_1", permission: "bash", patterns: ["rm -rf"] }],
    }
    expect(derivePilotStatusBadge(waiting)).toEqual({ tone: "warn", label: "Waiting for approval" })
  })

  test("enforces read-only Mini scope denies and hydrates saved Home thread messages cleanly", () => {
    const ro = permissionRulesForScope("read-only")
    expect(ro).toContainEqual({ permission: "edit", pattern: "*", action: "deny" })
    expect(ro).toContainEqual({ permission: "desktop_act", pattern: "*", action: "deny" })
    expect(ro).toContainEqual({ permission: "browser_act", pattern: "*", action: "deny" })
    expect(ro).toContainEqual({ permission: "memory", pattern: "*", action: "deny" })
    expect(ro).toContainEqual({ permission: "readonly", pattern: "*", action: "allow" })

    const hydrated = hydratePilotMessages("ses_home", [
      { info: { id: "m1", role: "user" }, parts: [{ id: "p1", type: "text", text: "Morning brief" }] },
      {
        info: { id: "m2", role: "assistant" },
        parts: [
          { id: "t1", type: "tool", tool: "bash", state: { status: "completed", title: "Checked git log" } },
          { id: "p2", type: "text", text: "All tests green; 2 PRs ready." },
        ],
      },
    ])
    expect(hydrated.sessionID).toBe("ses_home")
    expect(hydrated.status).toBe("done")
    expect(getPilotAssistantText(hydrated)).toBe("All tests green; 2 PRs ready.")
    expect(hydrated.tools).toHaveLength(1)
    expect(hydrated.tools[0]?.label).toBe("Checked git log")
  })
})

describe("Pilot calls", () => {
  const text = (messageID: string, id: string, value: string, ended = false) => ({
    type: "message.part.updated",
    properties: {
      part: { type: "text", id, messageID, sessionID: "s1", text: value, time: { start: 1, ...(ended ? { end: 2 } : {}) } },
    },
  })
  const message = (id: string) => ({
    type: "message.updated",
    properties: { info: { id, sessionID: "s1", role: "assistant" } },
  })
  const after = (...events: Parameters<typeof applyPilotSseEvent>[1][]) =>
    events.reduce(applyPilotSseEvent, createInitialPilotRunState("s1"))

  test("reads only answers that came after what was said", () => {
    const state = after(message("m1"), text("m1", "p1", "Old answer."), message("m2"), text("m2", "p2", "New"))
    expect(answerAfter(state, new Set(["m1"]))).toBe("New")
    expect(answerAfter(state, new Set())).toBe("Old answer.\nNew")
    expect(answerAfter(state, new Set(["m1", "m2"]))).toBe("")
  })

  test("a finished text ends its last sentence, so it is read before the next command runs", () => {
    expect(answerAfter(after(message("m1"), text("m1", "p1", "I run the tests.")), new Set())).toBe("I run the tests.")
    expect(answerAfter(after(message("m1"), text("m1", "p1", "I run the tests.", true)), new Set())).toBe(
      "I run the tests.\n",
    )
  })

  test("text that arrives in small pieces belongs to its message too", () => {
    const delta = {
      type: "message.part.delta",
      properties: { sessionID: "s1", messageID: "m1", partID: "p1", field: "text", delta: "Hello" },
    }
    expect(answerAfter(after(message("m1"), delta), new Set())).toBe("Hello")
    expect(answerAfter(after(message("m1"), delta), new Set(["m1"]))).toBe("")
  })

  test("an answer from before the window was opened is never read", () => {
    const state = hydratePilotMessages("s1", [
      { info: { id: "m1", role: "assistant" }, parts: [{ id: "p1", type: "text", text: "Yesterday." }] },
    ])
    expect(answerAfter(state, new Set())).toBe("")
  })

  test("a spoken message tells the model that its answer is heard, without showing that as the user's words", () => {
    const none = { attachScreen: null, attachWindow: null, attachClipboardText: null, attachClipboardImage: null }
    const parts = buildPilotPromptParts({ text: "Run the tests", spoken: true, ...none })
    expect(parts).toHaveLength(2)
    expect(parts[0]).toEqual({ type: "text", text: "Run the tests" })
    expect(parts[1]).toMatchObject({ type: "text", synthetic: true })
    expect(buildPilotPromptParts({ text: "Run the tests", ...none })).toHaveLength(1)
  })
})

describe("stopping a run", () => {
  test("stays stopped when the server reports the stop as an error", () => {
    const stopped = { ...createInitialPilotRunState("ses_1"), status: "aborted" as const }
    const error = { name: "MessageAbortedError", data: { message: "Aborted" } }
    const events = [
      { type: "session.error", properties: { sessionID: "ses_1", error } },
      { type: "message.updated", properties: { info: { id: "msg_1", role: "assistant", sessionID: "ses_1", error } } },
      { type: "session.status", properties: { sessionID: "ses_1", status: { type: "idle" } } },
    ]
    const after = events.reduce(applyPilotSseEvent, stopped)
    expect(after.status).toBe("aborted")
    expect(after.error).toBeNull()
  })
})
