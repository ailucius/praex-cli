import { describe, expect, test } from "bun:test"
import {
  applyPilotSseEvent,
  buildPilotPromptParts,
  buildSidecarUrl,
  createInitialPilotRunState,
  estimatePilotHudHeight,
  formatPilotToolSummary,
  getPilotAssistantText,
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
        metadata: { detail: "Click Export button", risk: 'Clicks "Export" in Figma' },
      },
    })
    expect(state.permissions).toHaveLength(1)
    expect(state.permissions[0]?.risk).toBe('Clicks "Export" in Figma')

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
        hasAttachments: true,
        windowPickerOpen: true,
        toolCount: 5,
        answerLength: 1000,
        permissionCount: 1,
        hasError: true,
        showPostActions: true,
        drawerOpen: "schedule",
      }),
    ).toBe(580)
  })
})
