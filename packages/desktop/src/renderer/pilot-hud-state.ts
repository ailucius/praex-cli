import type { PilotClipboardImage, PilotScreenCapture, PilotWindowCapture } from "../preload/types"

export type PilotToolRow = {
  id: string
  tool: string
  label: string
  status: "pending" | "running" | "completed" | "error"
}

export type PilotPermissionCard = {
  id: string
  sessionID: string
  permission: string
  patterns: string[]
  detail?: string
  risk?: string
}

export type PilotRunState = {
  sessionID: string | null
  status: "idle" | "running" | "done" | "error" | "aborted"
  assistantMessageIDs: string[]
  textOrder: string[]
  textByPartID: Record<string, string>
  tools: PilotToolRow[]
  permissions: PilotPermissionCard[]
  desktopControlActive: boolean
  error: string | null
}

export type PilotSseEnvelope = {
  type?: string
  properties?: Record<string, unknown>
}

export type PilotPromptPart =
  | { type: "text"; text: string }
  | { type: "file"; mime: string; filename: string; url: string }

export function createInitialPilotRunState(sessionID: string | null = null): PilotRunState {
  return {
    sessionID,
    status: "idle",
    assistantMessageIDs: [],
    textOrder: [],
    textByPartID: {},
    tools: [],
    permissions: [],
    desktopControlActive: false,
    error: null,
  }
}

export function sidecarAuthHeader(username: string | null, password: string | null): string | undefined {
  if (!password) return undefined
  const raw = `${username ?? "opencode"}:${password}`
  if (typeof btoa === "function") return `Basic ${btoa(raw)}`
  return `Basic ${Buffer.from(raw, "utf8").toString("base64")}`
}

export function buildSidecarUrl(baseUrl: string, path: string, directory?: string): string {
  const url = new URL(path, baseUrl)
  if (directory?.trim()) url.searchParams.set("directory", directory.trim())
  return url.toString()
}

export function buildPilotPromptParts(input: {
  text: string
  attachScreen: PilotScreenCapture | null
  attachWindow: PilotWindowCapture | null
  attachClipboardText: string | null
  attachClipboardImage: PilotClipboardImage | null
}): PilotPromptPart[] {
  const parts: PilotPromptPart[] = []
  const trimmed = input.text.trim()
  const clipText = input.attachClipboardText?.trim() ?? ""
  const fullText = clipText
    ? `<attached_clipboard>\n${clipText}\n</attached_clipboard>\n\n${trimmed}`.trim()
    : trimmed

  if (fullText) {
    parts.push({ type: "text", text: fullText })
  }
  if (input.attachScreen?.dataUrl) {
    parts.push({
      type: "file",
      mime: "image/png",
      filename: "pilot-screen.png",
      url: input.attachScreen.dataUrl,
    })
  }
  if (input.attachWindow?.thumbnailDataUrl) {
    const safeName =
      input.attachWindow.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || "window"
    parts.push({
      type: "file",
      mime: "image/png",
      filename: `pilot-window-${safeName}.png`,
      url: input.attachWindow.thumbnailDataUrl,
    })
  }
  if (input.attachClipboardImage?.dataUrl) {
    parts.push({
      type: "file",
      mime: "image/png",
      filename: "pilot-clipboard.png",
      url: input.attachClipboardImage.dataUrl,
    })
  }
  return parts
}

const TOOL_VERBS: Record<string, string> = {
  read: "Read",
  edit: "Edited",
  write: "Wrote",
  apply_patch: "Patched",
  bash: "Ran",
  glob: "Found",
  grep: "Searched",
  webfetch: "Fetched",
  websearch: "Searched web",
  task: "Subagent",
  browser_read: "Browser read",
  browser_click: "Browser click",
  browser_type: "Browser type",
  browser_navigate: "Browser open",
  browser_screenshot: "Browser shot",
  desktop_snapshot: "Desktop inspect",
  desktop_action: "Desktop action",
  desktop_record: "Desktop record",
}

export function formatPilotToolSummary(tool: string, title?: string, input?: Record<string, unknown>): string {
  const cleanTitle = title?.trim()
  if (cleanTitle) return cleanTitle.slice(0, 88)

  const verb = TOOL_VERBS[tool] ?? tool.replace(/_/g, " ")
  if (!input) return verb

  const target =
    (typeof input.filePath === "string" && input.filePath) ||
    (typeof input.path === "string" && input.path) ||
    (typeof input.command === "string" && input.command) ||
    (typeof input.url === "string" && input.url) ||
    (typeof input.action === "string" && input.action) ||
    (typeof input.app === "string" && input.app) ||
    (typeof input.pattern === "string" && input.pattern) ||
    ""

  if (!target) return verb
  const compact = target.replace(/\s+/g, " ").trim()
  return `${verb} ${compact}`.slice(0, 88)
}

export function getPilotAssistantText(state: PilotRunState): string {
  return state.textOrder
    .map((id) => state.textByPartID[id] ?? "")
    .filter(Boolean)
    .join("\n")
    .trim()
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
}

function extractErrorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error.trim()
  const rec = asRecord(error)
  if (!rec) return "Run failed."
  if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim()
  const data = asRecord(rec.data)
  if (data && typeof data.message === "string" && data.message.trim()) return data.message.trim()
  return "Run failed."
}

function isDesktopTool(tool: string): boolean {
  return tool.startsWith("desktop_")
}

/**
 * Pure reducer for local sidecar SSE events scoped strictly to the active Pilot session.
 * Handles full text parts, streaming text deltas, compact tool call status rows, and permission cards.
 */
export function applyPilotSseEvent(state: PilotRunState, envelope: PilotSseEnvelope): PilotRunState {
  const type = envelope.type
  const props = envelope.properties
  if (!type || !props || !state.sessionID) return state

  if (type === "message.updated") {
    const info = asRecord(props.info)
    if (!info || info.sessionID !== state.sessionID) return state
    if (info.role === "assistant" && typeof info.id === "string") {
      const assistantMessageIDs = state.assistantMessageIDs.includes(info.id)
        ? state.assistantMessageIDs
        : [...state.assistantMessageIDs, info.id]
      const error = info.error ? extractErrorMessage(info.error) : state.error
      return {
        ...state,
        assistantMessageIDs,
        ...(info.error ? { status: "error" as const, error } : {}),
      }
    }
    return state
  }

  if (type === "message.part.updated") {
    const part = asRecord(props.part)
    if (!part || part.sessionID !== state.sessionID || typeof part.id !== "string") return state

    if (part.type === "text" && typeof part.messageID === "string") {
      if (!state.assistantMessageIDs.includes(part.messageID)) return state
      const text = typeof part.text === "string" ? part.text : ""
      const textOrder = state.textOrder.includes(part.id) ? state.textOrder : [...state.textOrder, part.id]
      return {
        ...state,
        textOrder,
        textByPartID: { ...state.textByPartID, [part.id]: text },
      }
    }

    if (part.type === "tool" && typeof part.tool === "string") {
      const partState = asRecord(part.state)
      const rawStatus = typeof partState?.status === "string" ? partState.status : "running"
      const status: PilotToolRow["status"] =
        rawStatus === "completed" || rawStatus === "error" || rawStatus === "pending" ? rawStatus : "running"
      const title = typeof partState?.title === "string" ? partState.title : undefined
      const input = asRecord(partState?.input)
      const row: PilotToolRow = {
        id: part.id,
        tool: part.tool,
        label: formatPilotToolSummary(part.tool, title, input),
        status,
      }
      const idx = state.tools.findIndex((item) => item.id === part.id)
      const tools = idx >= 0 ? state.tools.map((item, i) => (i === idx ? row : item)) : [...state.tools, row]
      const desktopControlActive = tools.some(
        (item) => isDesktopTool(item.tool) && (item.status === "running" || item.status === "pending"),
      )
      return { ...state, tools, desktopControlActive }
    }
    return state
  }

  if (type === "message.part.delta") {
    const messageID = typeof props.messageID === "string" ? props.messageID : ""
    const partID = typeof props.partID === "string" ? props.partID : ""
    const field = typeof props.field === "string" ? props.field : ""
    const delta = typeof props.delta === "string" ? props.delta : ""
    if (!partID || field !== "text" || !delta) return state
    if (props.sessionID && props.sessionID !== state.sessionID) return state
    if (!state.assistantMessageIDs.includes(messageID)) return state

    const textOrder = state.textOrder.includes(partID) ? state.textOrder : [...state.textOrder, partID]
    const current = state.textByPartID[partID] ?? ""
    return {
      ...state,
      textOrder,
      textByPartID: { ...state.textByPartID, [partID]: current + delta },
    }
  }

  if (type === "permission.asked") {
    if (props.sessionID !== state.sessionID || typeof props.id !== "string") return state
    const metadata = asRecord(props.metadata)
    const card: PilotPermissionCard = {
      id: props.id,
      sessionID: state.sessionID,
      permission: typeof props.permission === "string" ? props.permission : "tool",
      patterns: Array.isArray(props.patterns) ? props.patterns.filter((p): p is string => typeof p === "string") : [],
      detail: typeof metadata?.detail === "string" ? metadata.detail : undefined,
      risk: typeof metadata?.risk === "string" ? metadata.risk : undefined,
    }
    const exists = state.permissions.some((item) => item.id === card.id)
    const permissions = exists
      ? state.permissions.map((item) => (item.id === card.id ? card : item))
      : [...state.permissions, card]
    return { ...state, permissions }
  }

  if (type === "permission.replied") {
    if (props.sessionID !== state.sessionID || typeof props.requestID !== "string") return state
    return {
      ...state,
      permissions: state.permissions.filter((item) => item.id !== props.requestID),
    }
  }

  if (type === "session.status") {
    if (props.sessionID !== state.sessionID) return state
    const statusObj = asRecord(props.status)
    const statusType = typeof statusObj?.type === "string" ? statusObj.type : ""
    if (statusType === "busy" || statusType === "retry") {
      return { ...state, status: "running" }
    }
    if (statusType === "idle") {
      if (state.status === "aborted" || state.status === "error") {
        return { ...state, desktopControlActive: false }
      }
      const hasOutput = getPilotAssistantText(state).length > 0 || state.tools.length > 0
      return {
        ...state,
        status: hasOutput ? "done" : "idle",
        desktopControlActive: false,
      }
    }
    return state
  }

  if (type === "session.error") {
    if (props.sessionID && props.sessionID !== state.sessionID) return state
    return {
      ...state,
      status: "error",
      desktopControlActive: false,
      error: extractErrorMessage(props.error),
    }
  }

  return state
}

export function suggestSkillName(prompt: string): string {
  const words = prompt
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 1)
    .slice(0, 4)
  return words.join("-") || "pilot-task"
}

export function estimatePilotHudHeight(input: {
  hasAttachments: boolean
  windowPickerOpen: boolean
  toolCount: number
  answerLength: number
  permissionCount: number
  hasError: boolean
  showPostActions: boolean
  drawerOpen: "none" | "skill" | "schedule"
}): number {
  let height = 132
  if (input.hasAttachments) height += 46
  if (input.windowPickerOpen) height += 148
  if (input.permissionCount > 0) height += 116
  if (input.toolCount > 0) height += Math.min(110, 26 + input.toolCount * 24)
  if (input.answerLength > 0) {
    const lines = Math.min(10, Math.max(2, Math.ceil(input.answerLength / 72)))
    height += 26 + lines * 20
  }
  if (input.hasError) height += 48
  if (input.showPostActions) height += 44
  if (input.drawerOpen !== "none") height += 126
  return Math.min(580, Math.max(128, height))
}
