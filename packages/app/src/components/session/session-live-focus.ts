import type { AssistantMessage, Message, Part, SessionStatus, Todo } from "@opencode-ai/sdk/v2"

export type LiveFocusActivityKey =
  | "session.header.focus.editing"
  | "session.header.focus.running"
  | "session.header.focus.reading"
  | "session.header.focus.searching"
  | "session.header.focus.web"
  | "session.header.focus.agent"
  | "session.header.focus.planning"
  | "session.header.focus.working"
  | "session.header.focus.thinking"

export type LiveFocusLabel =
  | { kind: "todo"; text: string }
  | { kind: "activity"; key: LiveFocusActivityKey }

export type LiveFocusState = {
  label: LiveFocusLabel
  startedAt?: number
}

export function toolActivityKey(tool: string): LiveFocusActivityKey {
  switch (tool) {
    case "edit":
    case "multiedit":
    case "write":
    case "apply_patch":
      return "session.header.focus.editing"
    case "bash":
      return "session.header.focus.running"
    case "read":
      return "session.header.focus.reading"
    case "glob":
    case "grep":
    case "list":
    case "lsp":
      return "session.header.focus.searching"
    case "webfetch":
    case "websearch":
      return "session.header.focus.web"
    case "task":
      return "session.header.focus.agent"
    case "todowrite":
      return "session.header.focus.planning"
    default:
      return "session.header.focus.working"
  }
}

export function resolveLiveFocus(input: {
  status?: SessionStatus
  todos?: readonly Todo[]
  messages?: readonly Message[]
  partsByMessage: (messageID: string) => readonly Part[] | undefined
}): LiveFocusState | undefined {
  const activeTodo = input.todos?.find((todo) => todo.status === "in_progress" && todo.content.trim().length > 0)
  const busy = input.status?.type === "busy" || Boolean(activeTodo)
  if (!busy) return undefined

  const messages = input.messages ?? []
  let pendingAssistant: AssistantMessage | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]
    if (item?.role === "assistant" && typeof item.time.completed !== "number") {
      pendingAssistant = item
      break
    }
  }

  let startedAt: number | undefined
  if (pendingAssistant) {
    const parent = messages.find((item) => item.id === pendingAssistant.parentID)
    startedAt = parent?.time.created ?? pendingAssistant.time.created
  } else {
    for (let i = messages.length - 1; i >= 0; i--) {
      const item = messages[i]
      if (item?.role === "user") {
        startedAt = item.time.created
        break
      }
    }
  }

  if (activeTodo) {
    return {
      label: { kind: "todo", text: activeTodo.content.trim() },
      startedAt,
    }
  }

  // Scan the active turn's assistant messages (newest first) for an active running/pending tool.
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg) continue
    if (msg.role === "user") {
      if (pendingAssistant && msg.id === pendingAssistant.parentID) break
      if (!pendingAssistant) break
      continue
    }
    const parts = input.partsByMessage(msg.id)
    if (!parts) continue
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j]
      if (part?.type !== "tool") continue
      if (part.state.status === "running" || part.state.status === "pending") {
        return {
          label: { kind: "activity", key: toolActivityKey(part.tool) },
          startedAt,
        }
      }
    }
  }

  return {
    label: { kind: "activity", key: "session.header.focus.thinking" },
    startedAt,
  }
}

export function formatElapsedFocus(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  if (totalMinutes < 60) {
    const seconds = totalSeconds % 60
    return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`
  }
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return `${hours}h ${String(minutes).padStart(2, "0")}m`
}
