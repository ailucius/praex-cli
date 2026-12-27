import type {
  PilotClipboardImage,
  PilotMiniScope,
  PilotScreenCapture,
  PilotWindowCapture,
  PulseBudgetPolicy,
  PulseTodayUsage,
} from "../preload/types"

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
  /** What "always" would allow; empty when this has to be asked about every time. */
  always: string[]
}

export type PilotRunState = {
  sessionID: string | null
  status: "idle" | "running" | "done" | "error" | "aborted"
  assistantMessageIDs: string[]
  textOrder: string[]
  textByPartID: Record<string, string>
  textSource: Record<string, { messageID: string; ended: boolean }>
  tools: PilotToolRow[]
  permissions: PilotPermissionCard[]
  desktopControlActive: boolean
  error: string | null
}

export type PilotStatusBadge = {
  tone: "idle" | "busy" | "active" | "warn" | "done" | "error"
  label: string
}

export type PilotSseEnvelope = {
  type?: string
  properties?: Record<string, unknown>
}

export type PilotPromptPart =
  | { type: "text"; text: string; synthetic?: true }
  | { type: "file"; mime: string; filename: string; url: string }

export type PilotPermissionRule = {
  permission: string
  pattern: string
  action: "ask" | "allow" | "deny"
}

export function createInitialPilotRunState(sessionID: string | null = null): PilotRunState {
  return {
    sessionID,
    status: "idle",
    assistantMessageIDs: [],
    textOrder: [],
    textByPartID: {},
    textSource: {},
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

/**
 * Returns session permission rules matching a Pilot Mini's explicit scope.
 * "read-only" hard-denies file edits, desktop actions, browser clicks, and memory writes while still allowing
 * read-only shell commands (e.g. git status, gh pr list).
 */
export function permissionRulesForScope(scope: PilotMiniScope = "workspace"): PilotPermissionRule[] {
  const base: PilotPermissionRule[] = [
    { permission: "edit", pattern: "*", action: "ask" },
    { permission: "bash", pattern: "*", action: "ask" },
    { permission: "task", pattern: "*", action: "ask" },
    { permission: "webfetch", pattern: "*", action: "ask" },
    { permission: "websearch", pattern: "*", action: "ask" },
    { permission: "browser", pattern: "*", action: "ask" },
    { permission: "browser_act", pattern: "*", action: "ask" },
    { permission: "desktop", pattern: "*", action: "ask" },
    { permission: "desktop_act", pattern: "*", action: "ask" },
    { permission: "memory", pattern: "*", action: "ask" },
    { permission: "readonly", pattern: "*", action: "allow" },
    { permission: "destructive", pattern: "*", action: "ask" },
  ]
  if (scope !== "read-only") return base
  return [
    ...base,
    { permission: "edit", pattern: "*", action: "deny" },
    { permission: "browser_act", pattern: "*", action: "deny" },
    { permission: "desktop_act", pattern: "*", action: "deny" },
    { permission: "memory", pattern: "*", action: "deny" },
  ]
}

const SPOKEN =
  "The user said this out loud and your answer is read aloud to them. Do the work as thoroughly as always, but answer " +
  "the way people talk: a few short sentences in the user's language, numbers written as words, and no lists, links or " +
  "file paths. Fenced code blocks are shown on the screen and not read."

export function buildPilotPromptParts(input: {
  text: string
  spoken?: boolean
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
  if (input.spoken) parts.push({ type: "text", text: SPOKEN, synthetic: true })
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
  memory: "Memory",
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

/** The text of answers that are not in `known`. A line break follows every text that is finished. */
export function answerAfter(state: PilotRunState, known: ReadonlySet<string>): string {
  const ids = state.textOrder.filter((id) => {
    const source = state.textSource[id]
    return source && !known.has(source.messageID)
  })
  return ids
    .map((id, i) => (state.textByPartID[id] ?? "") + (i < ids.length - 1 || state.textSource[id]!.ended ? "\n" : ""))
    .join("")
}

/**
 * Produces a concise, single-phrase live status pill for the HUD header
 * (e.g. "Reading files", "Editing code", "Running command", "Waiting for approval", "Done").
 */
export function derivePilotStatusBadge(state: PilotRunState): PilotStatusBadge {
  if (state.permissions.length > 0) {
    return { tone: "warn", label: "Waiting for approval" }
  }
  if (state.desktopControlActive) {
    return { tone: "active", label: "Desktop control active" }
  }
  const activeTool = [...state.tools].reverse().find((t) => t.status === "running" || t.status === "pending")
  if (activeTool) {
    const t = activeTool.tool
    if (t === "read" || t === "glob" || t === "grep") return { tone: "busy", label: "Reading files" }
    if (t === "edit" || t === "write" || t === "apply_patch") return { tone: "busy", label: "Editing code" }
    if (t === "bash") return { tone: "busy", label: "Running command" }
    if (t === "webfetch" || t === "websearch") return { tone: "busy", label: "Checking web" }
    if (t.startsWith("browser_")) return { tone: "busy", label: "Using browser" }
    if (t === "memory") return { tone: "busy", label: "Updating memory" }
    if (t === "task") return { tone: "busy", label: "Running subagent" }
    return { tone: "busy", label: `Running ${t.replace(/_/g, " ")}` }
  }
  if (state.status === "running") return { tone: "busy", label: "Thinking" }
  if (state.status === "done") return { tone: "done", label: "Done" }
  if (state.status === "error") return { tone: "error", label: "Error" }
  if (state.status === "aborted") return { tone: "idle", label: "Stopped" }
  return { tone: "idle", label: "Cursor stays free" }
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
 * Hydrates the latest assistant turn from `GET /session/:id/message` so opening the continuous Home thread
 * immediately restores context without re-running anything.
 */
export function hydratePilotMessages(sessionID: string, rawMessages: unknown): PilotRunState {
  const base = createInitialPilotRunState(sessionID)
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) return base

  const assistantIDs: string[] = []
  let lastAssistantParts: Record<string, unknown>[] = []

  for (const item of rawMessages) {
    const rec = asRecord(item)
    const info = asRecord(rec?.info)
    if (!info || info.role !== "assistant" || typeof info.id !== "string") continue
    assistantIDs.push(info.id)
    if (Array.isArray(rec?.parts)) {
      lastAssistantParts = rec.parts.map((p) => asRecord(p)).filter((p): p is Record<string, unknown> => Boolean(p))
    }
  }

  const textOrder: string[] = []
  const textByPartID: Record<string, string> = {}
  const tools: PilotToolRow[] = []

  for (const part of lastAssistantParts) {
    const id = typeof part.id === "string" ? part.id : ""
    if (!id) continue
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      textOrder.push(id)
      textByPartID[id] = part.text
    } else if (part.type === "tool" && typeof part.tool === "string") {
      const partState = asRecord(part.state)
      const rawStatus = typeof partState?.status === "string" ? partState.status : "completed"
      const status: PilotToolRow["status"] =
        rawStatus === "completed" || rawStatus === "error" || rawStatus === "pending" ? rawStatus : "running"
      tools.push({
        id,
        tool: part.tool,
        label: formatPilotToolSummary(
          part.tool,
          typeof partState?.title === "string" ? partState.title : undefined,
          asRecord(partState?.input),
        ),
        status,
      })
    }
  }

  const hasContent = textOrder.length > 0 || tools.length > 0
  return {
    ...base,
    status: hasContent ? "done" : "idle",
    assistantMessageIDs: assistantIDs,
    textOrder,
    textByPartID,
    tools: tools.slice(-6),
  }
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
      // a stopped run also ends with an error ("Aborted"), which is no news to the one who stopped it
      if (!info.error || state.status === "aborted") return { ...state, assistantMessageIDs }
      return { ...state, assistantMessageIDs, status: "error", error: extractErrorMessage(info.error) }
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
        textSource: {
          ...state.textSource,
          [part.id]: { messageID: part.messageID, ended: asRecord(part.time)?.end !== undefined },
        },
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
      textSource: { ...state.textSource, [partID]: { messageID, ended: false } },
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
      always: Array.isArray(props.always) ? props.always.filter((p): p is string => typeof p === "string") : [],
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
    if (state.status === "aborted") return { ...state, desktopControlActive: false }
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

export type PilotHudPanel = "none" | "briefs" | "pulse" | "memory" | "minis"

export function parsePilotModelRef(model?: string): { providerID: string; modelID: string } | undefined {
  const trimmed = model?.trim()
  if (!trimmed) return undefined
  const slash = trimmed.indexOf("/")
  if (slash <= 0 || slash >= trimmed.length - 1) return undefined
  const providerID = trimmed.slice(0, slash).trim()
  const modelID = trimmed.slice(slash + 1).trim()
  if (!providerID || !modelID) return undefined
  return { providerID, modelID }
}

const LOCAL_MODEL_PREFIXES = ["ollama/", "local/", "lmstudio/", "vllm/"]

export function formatPulseModelBadge(model?: string, costUsd?: number): string | null {
  const trimmed = model?.trim()
  if (trimmed) {
    const lower = trimmed.toLowerCase()
    if (LOCAL_MODEL_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      return "Local / $0"
    }
    return trimmed
  }
  if (costUsd === 0) return "Local / $0"
  return null
}

export function formatPulseBudgetSummary(today: PulseTodayUsage, budget: PulseBudgetPolicy): string {
  const costText =
    budget.dailyBudgetUsd !== null
      ? `$${today.costUsd.toFixed(2)} / $${budget.dailyBudgetUsd.toFixed(2)}`
      : today.costUsd > 0
        ? `$${today.costUsd.toFixed(2)} (Unlimited)`
        : "Unlimited"
  const runText =
    budget.maxRunsPerDay !== null
      ? `${today.runs} / ${budget.maxRunsPerDay} runs`
      : `${today.runs} ${today.runs === 1 ? "run" : "runs"}`
  return `${costText}, ${runText}`
}

export function formatPulseDuration(started: number, ended: number): string {
  if (!started || !ended || ended < started) return ""
  const ms = ended - started
  if (ms < 1000) return "<1s"
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`
}

export function estimatePilotHudHeight(input: {
  hasAttachments: boolean
  windowPickerOpen: boolean
  panelOpen?: PilotHudPanel
  panelExpanded?: boolean
  toolCount: number
  answerLength: number
  permissionCount: number
  hasError: boolean
  showPostActions: boolean
  drawerOpen: "none" | "skill" | "schedule"
  voiceChoiceOpen?: boolean
}): number {
  let height = 132
  if (input.voiceChoiceOpen) height += 32
  if (input.hasAttachments) height += 46
  if (input.windowPickerOpen) height += 148
  if (input.panelOpen && input.panelOpen !== "none") {
    if (input.panelOpen === "pulse") {
      height += input.panelExpanded ? 416 : 336
    } else if (input.panelOpen === "memory") {
      height += input.panelExpanded ? 368 : 296
    } else if (input.panelOpen === "minis") {
      height += 256
    } else {
      height += 236
    }
  }
  if (input.permissionCount > 0) height += 116
  if (input.toolCount > 0) height += Math.min(110, 26 + input.toolCount * 24)
  if (input.answerLength > 0) {
    const lines = Math.min(10, Math.max(2, Math.ceil(input.answerLength / 72)))
    height += 26 + lines * 20
  }
  if (input.hasError) height += 48
  if (input.showPostActions) height += 44
  if (input.drawerOpen === "skill") height += 208
  else if (input.drawerOpen !== "none") height += 164
  return Math.min(600, Math.max(128, height))
}
