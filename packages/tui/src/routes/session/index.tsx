import {
  batch,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  untrack,
  useContext,
} from "solid-js"
import { softWrap } from "../../util/soft-wrap"
import { SIGNED_OUT_PREFIX, usePraex } from "../../component/use-praex"
import { Dynamic } from "solid-js/web"
import path from "node:path"
import { mkdir, writeFile } from "node:fs/promises"
import { useRoute, useRouteData } from "../../context/route"
import { useProject } from "../../context/project"
import { useSync } from "../../context/sync"
import { useEvent } from "../../context/event"
import { HairlineGutter, PromptGutter, SplitBorder } from "../../ui/border"
import { useTuiPaths, useTuiTerminalEnvironment } from "../../context/runtime"
import { Spinner, TIDE_GLYPH } from "../../component/spinner"
import { createSyntaxStyleMemo, generateSubtleSyntax, tint, useTheme } from "../../context/theme"
import { BoxRenderable, ScrollBoxRenderable, addDefaultParsers, TextAttributes, RGBA, type MouseEvent } from "@opentui/core"
import { Prompt, type PromptRef } from "../../component/prompt"
import type {
  AssistantMessage,
  Part,
  Provider,
  ToolPart,
  UserMessage,
  TextPart,
  ReasoningPart,
  SessionStatus,
} from "@opencode-ai/sdk/v2"
import { useLocal } from "../../context/local"
import { Locale } from "../../util/locale"
import { formatSteps, formatTook, subagentProgress, toolInput } from "../../util/status-line"
import { queuedMessageIDs } from "../../util/queue"
import { groupActivity, sameActivity, THOUGHT_MIN_MS, type Activity, type ActivityGroup, activityHint, activityLine } from "../../util/work-groups"
import { stripAnsiCodes } from "../../util/copy-clean"
import {
  INITIAL_SCROLL_FOLLOW_STATE,
  normalizeMouseScrollDirection,
  reduceScrollFollow,
  reuseSegments,
  shouldShowNewOutputPill,
  type ScrollFollowEvent,
  type ScrollMetrics,
} from "../../util/scroll-follow"
import { compactDiffPreview, extractToolDiff, type CompactDiffPreview } from "../../util/compact-diff"
import { receiptLine, runReceipt, visibleReceipt, workCounts } from "../../util/receipt"
import {
  fetchedHost,
  shellRow,
  toolDenied,
  toolStopped,
  toolFailureLine,
  shellPending,
  latestPlanPart,
  memoryRow,
} from "../../util/tool-display"
import { useRenderer, useTerminalDimensions, type JSX } from "@opentui/solid"
import { useSDK } from "../../context/sdk"
import { useEditorContext } from "../../context/editor"
import { openEditor } from "../../editor"
import { useDialog } from "../../ui/dialog"
import { DialogAlert } from "../../ui/dialog-alert"
import { TodoItem } from "../../component/todo-item"
import { DialogMessage } from "./dialog-message"
import type { PromptInfo } from "../../component/prompt/history"
import { DialogConfirm } from "../../ui/dialog-confirm"
import { DialogTimeline } from "./dialog-timeline"
import { DialogForkFromTimeline } from "./dialog-fork-from-timeline"
import { DialogSessionRename } from "../../component/dialog-session-rename"
import { Sidebar } from "./sidebar"
import { SubagentFooter } from "./subagent-footer.tsx"
import { filetype } from "../../util/filetype"
import parsers from "../../parsers-config"
import { errorMessage } from "../../util/error"
import { Toast, useToast } from "../../ui/toast"
import { useKV } from "../../context/kv.tsx"
import stripAnsi from "strip-ansi"
import { usePromptRef } from "../../context/prompt"
import { fillEarlyKeys } from "../../util/early-keys"
import { useEpilogue } from "../../context/epilogue"
import { normalizePath } from "../../util/path"
import { PermissionPrompt } from "./permission"
import { QuestionPrompt } from "./question"
import { DialogExportOptions } from "../../ui/dialog-export-options"
import * as Model from "../../util/model"
import { formatTranscript } from "../../util/transcript"
import { sessionEpilogue } from "../../util/presentation"
import { setPreLayoutSiblingMargin } from "../../util/layout"
import { foldMessage, messageRows } from "../../util/fold-message"
import { useTuiConfig } from "../../config"
import { useClipboard } from "../../context/clipboard"
import {
  nextThinkingMode,
  reasoningSummary,
  thoughtPreview,
  useThinkingMode,
  type ThinkingMode,
} from "../../context/thinking"
import { getScrollAcceleration } from "../../util/scroll"
import { collapseToolOutput } from "../../util/collapse-tool-output"
import { usePluginRuntime } from "../../plugin/runtime"
import { DialogRetryAction } from "../../component/dialog-retry-action"
import { getRevertDiffFiles } from "../../util/revert-diff"
import { OPENCODE_BASE_MODE, useBindings, useCommandShortcut, useOpencodeKeymap } from "../../keymap"
import { PathFormatterProvider, usePathFormatter } from "../../context/path-format"

addDefaultParsers(parsers.parsers)

const GO_UPSELL_FREE_TIER_LAST_SEEN_AT = "go_upsell_last_seen_at"
const GO_UPSELL_FREE_TIER_DONT_SHOW = "go_upsell_dont_show"
const GO_UPSELL_ACCOUNT_RATE_LIMIT_LAST_SEEN_AT = "go_upsell_account_rate_limit_last_seen_at"
const GO_UPSELL_ACCOUNT_RATE_LIMIT_DONT_SHOW = "go_upsell_account_rate_limit_dont_show"
const GO_UPSELL_WINDOW = 86_400_000 // 24 hrs
// Praex never routes users to OpenCode's paid gateways (Zen, Go), so no provider gets that upsell.
const GO_UPSELL_PROVIDERS = new Set<string>()

type RetryAction = Extract<SessionStatus, { type: "retry" }>["action"]

function goUpsellKeys(action: RetryAction) {
  if (!action) return
  if (!GO_UPSELL_PROVIDERS.has(action.provider)) return
  if (action.reason === "free_tier_limit") {
    return {
      lastSeenAt: GO_UPSELL_FREE_TIER_LAST_SEEN_AT,
      dontShow: GO_UPSELL_FREE_TIER_DONT_SHOW,
    }
  }
  if (action.reason === "account_rate_limit") {
    return {
      lastSeenAt: GO_UPSELL_ACCOUNT_RATE_LIMIT_LAST_SEEN_AT,
      dontShow: GO_UPSELL_ACCOUNT_RATE_LIMIT_DONT_SHOW,
    }
  }
}

const sessionBindingCommands = [
  "session.share",
  "session.rename",
  "session.timeline",
  "session.fork",
  "session.compact",
  "session.unshare",
  "session.undo",
  "session.redo",
  "session.sidebar.toggle",
  "session.toggle.conceal",
  "session.toggle.timestamps",
  "session.toggle.thinking",
  "session.toggle.actions",
  "session.toggle.activity",
  "session.toggle.scrollbar",
  "session.toggle.generic_tool_output",
  "session.first",
  "session.last",
  "session.messages_last_user",
  "session.message.next",
  "session.message.previous",
  "messages.copy",
  "session.copy",
  "session.export",
  "session.child.first",
  "session.parent",
  "session.child.next",
  "session.child.previous",
] as const

const sessionGlobalBindingCommands = [
  "session.page.up",
  "session.page.down",
  "session.line.up",
  "session.line.down",
  "session.half.page.up",
  "session.half.page.down",
] as const

const sessionGlobalUnfocusedBindingCommands = ["session.first", "session.last"] as const

const context = createContext<{
  width: number
  sessionID: string
  conceal: () => boolean
  thinkingMode: () => ThinkingMode
  showThinking: () => boolean
  showTimestamps: () => boolean
  showDetails: () => boolean
  showGenericToolOutput: () => boolean
  // Grouped activity lines and merged thinking rows (see util/work-groups): the groups, whether
  // everything is expanded, whether one group is, and the toggle for one group.
  activity: () => Activity
  activityOpen: () => boolean
  groupOpen: (groupID: string) => boolean
  toggleGroup: (groupID: string) => void
  // 18 Dec: the newest plan update of the session; only it shows its checklist (tool-display latestPlanPart)
  lastPlanID: () => string | undefined
  userMessageIDs: () => ReadonlySet<string>
  diffWrapMode: () => "word" | "none"
  providers: () => ReadonlyMap<string, Provider>
  sync: ReturnType<typeof useSync>
  tui: ReturnType<typeof useTuiConfig>
}>()

function use() {
  const ctx = useContext(context)
  if (!ctx) throw new Error("useContext must be used within a Session component")
  return ctx
}

// The server sends the reason as { message } (not signed in, too large, offline…).
function shareErrorMessage(error: unknown, fallback: string) {
  const e = error as { message?: unknown; data?: { message?: unknown } } | undefined
  const message =
    typeof e?.message === "string" ? e.message : typeof e?.data?.message === "string" ? e.data.message : ""
  return message || fallback
}

export function Session() {
  const setEpilogue = useEpilogue()
  const clipboard = useClipboard()
  const writeExport = async (file: string, content: string) => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  const pluginRuntime = usePluginRuntime()
  const route = useRouteData("session")
  const { navigate } = useRoute()
  const sync = useSync()
  const event = useEvent()
  const project = useProject()
  const paths = useTuiPaths()
  const tuiConfig = useTuiConfig()
  const kv = useKV()
  const { theme } = useTheme()
  const promptRef = usePromptRef()
  const session = createMemo(() => sync.session.get(route.sessionID))

  createEffect(() => {
    const title = Locale.truncate(session()?.title ?? "", 50)
    setEpilogue(sessionEpilogue({ title, sessionID: session()?.id }))
  })
  onCleanup(() => setEpilogue())
  const children = createMemo(() => {
    const parentID = session()?.parentID ?? session()?.id
    return sync.data.session
      .filter((x) => x.parentID === parentID || x.id === parentID)
      .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  })
  const messages = createMemo(() => sync.data.message[route.sessionID] ?? [])
  const foregroundTasks = createMemo(() =>
    messages().flatMap((message) =>
      (sync.data.part[message.id] ?? []).filter(
        (part): part is ToolPart =>
          part.type === "tool" &&
          part.tool === "task" &&
          part.state.status === "running" &&
          part.state.metadata?.background !== true,
      ),
    ),
  )
  const userMessageIDs = createMemo(
    () =>
      new Set(
        messages()
          .filter((message) => message.role === "user")
          .map((message) => message.id),
      ),
  )
  const permissions = createMemo(() => {
    if (session()?.parentID) return []
    return children().flatMap((x) => sync.data.permission[x.id] ?? [])
  })
  const questions = createMemo(() => {
    if (session()?.parentID) return []
    return children().flatMap((x) => sync.data.question[x.id] ?? [])
  })
  const visible = createMemo(() => !session()?.parentID && permissions().length === 0 && questions().length === 0)
  const disabled = createMemo(() => permissions().length > 0 || questions().length > 0)

  const pending = createMemo(() => {
    const completed = messages().findLast((x) => x.role === "assistant" && x.time.completed)?.id
    return messages().findLast((x) => x.role === "assistant" && !x.time.completed && (!completed || x.id > completed))
      ?.id
  })

  const lastAssistant = createMemo(() => {
    return messages().findLast((x) => x.role === "assistant")
  })

  const dimensions = useTerminalDimensions()
  const [sidebar, setSidebar] = kv.signal<"auto" | "hide">("sidebar", "hide")
  const [sidebarOpen, setSidebarOpen] = createSignal(false)
  const [conceal, setConceal] = createSignal(true)
  const thinking = useThinkingMode()
  const thinkingMode = thinking.mode
  const showThinking = createMemo(() => true)
  const [timestamps, setTimestamps] = kv.signal<"hide" | "show">("timestamps", "hide")
  const [showDetails, setShowDetails] = kv.signal("tool_details_visibility", true)
  const [showAssistantMetadata, _setShowAssistantMetadata] = kv.signal("assistant_metadata_visibility", true)
  const [showScrollbar, setShowScrollbar] = kv.signal("scrollbar_visible", false)
  const [diffWrapMode] = kv.signal<"word" | "none">("diff_wrap_mode", "word")
  const [_animationsEnabled, _setAnimationsEnabled] = kv.signal("animations_enabled", true)
  const [showGenericToolOutput, setShowGenericToolOutput] = kv.signal("generic_tool_output_visibility", false)
  // One key expands every activity line into its full rows and folds them again; a click does
  // the same for one line and holds until the key is pressed.
  const [activityOpen, setActivityOpen] = createSignal(false)
  const [openGroups, setOpenGroups] = createSignal<Record<string, boolean>>({})
  const activity = createMemo(
    () => {
      // Calls after an undo point are not on screen, so they are not counted either.
      const cut = session()?.revert?.messageID
      return groupActivity(cut ? messages().filter((message) => message.id < cut) : messages(), sync.data.part)
    },
    undefined,
    { equals: sameActivity },
  )

  const wide = createMemo(() => dimensions().width > 120)
  const sidebarVisible = createMemo(() => {
    if (session()?.parentID) return false
    if (sidebarOpen()) return true
    if (sidebar() === "auto" && wide()) return true
    return false
  })
  const showTimestamps = createMemo(() => timestamps() === "show")
  const contentWidth = createMemo(() => dimensions().width - (sidebarVisible() ? 42 : 0) - 4)
  const providers = createMemo(() => Model.index(sync.data.provider))

  const scrollAcceleration = createMemo(() => getScrollAcceleration(tuiConfig))
  const toast = useToast()
  const sdk = useSDK()
  const editor = useEditorContext()

  createEffect(() => {
    const sessionID = route.sessionID
    void (async () => {
      const previousWorkspace = untrack(() => project.workspace.current())
      const result = await sdk.client.session.get({ sessionID }, { throwOnError: true })
      if (!result.data) {
        toast.show({
          message: `Session not found: ${sessionID}`,
          variant: "error",
          duration: 5000,
        })
        navigate({ type: "home" })
        return
      }

      if (result.data.workspaceID !== previousWorkspace) {
        project.workspace.set(result.data.workspaceID)

        // Sync all the data for this workspace. Note that this
        // workspace may not exist anymore which is why this is not
        // fatal. If it doesn't we still want to show the session
        // (which will be non-interactive)
        try {
          await sync.bootstrap({ fatal: false })
        } catch {}
      }
      editor.reconnect(result.data.directory)
      await sync.session.sync(sessionID)
      if (route.sessionID === sessionID && scroll) {
        dispatchScrollFollow({ type: "reset" })
        scroll.scrollBy(100_000)
      }
    })().catch((error) => {
      if (route.sessionID !== sessionID) return
      toast.show({
        message: errorMessage(error),
        variant: "error",
        duration: 5000,
      })
      navigate({ type: "home" })
    })
  })

  const [scrollFollow, setScrollFollow] = createSignal(INITIAL_SCROLL_FOLLOW_STATE)
  const isStreaming = createMemo(() => Boolean(pending()) || sync.data.session_status[route.sessionID]?.type === "busy")
  const showNewOutputPill = createMemo(() => shouldShowNewOutputPill(scrollFollow(), isStreaming()))

  function dispatchScrollFollow(next: ScrollFollowEvent) {
    setScrollFollow((prev) => reduceScrollFollow(prev, next))
  }

  function readScrollMetrics(): ScrollMetrics | undefined {
    if (!scroll || scroll.isDestroyed) return undefined
    return {
      scrollTop: scroll.scrollTop,
      scrollHeight: scroll.scrollHeight,
      viewportHeight: scroll.viewport.height,
    }
  }

  function pauseScrollFollow() {
    dispatchScrollFollow({ type: "userScrollUp", metrics: readScrollMetrics() })
  }

  function syncScrollAfterDown() {
    const metrics = readScrollMetrics()
    if (!metrics) return
    dispatchScrollFollow({ type: "userScrollDown", metrics })
  }

  function jumpToBottom() {
    dispatchScrollFollow({ type: "jumpToBottom" })
    if (!scroll || scroll.isDestroyed) return
    scroll.scrollTo(scroll.scrollHeight)
  }

  createEffect(() => {
    // Re-check overflow after resize or content-shrinking toggles so paused auto-follow clears
    // whenever the transcript fits within the viewport again.
    dimensions()
    messages().length
    revert()?.messageID
    showDetails()
    showThinking()
    permissions().length
    questions().length
    if (scrollFollow().following) return
    const syncViewport = () => {
      const metrics = readScrollMetrics()
      if (metrics) dispatchScrollFollow({ type: "viewportChange", metrics })
    }
    queueMicrotask(syncViewport)
    const timer = setTimeout(syncViewport, 16)
    onCleanup(() => clearTimeout(timer))
  })

  let lastSwitch: string | undefined = undefined
  event.on("message.part.delta", (evt) => {
    if (evt.properties.sessionID !== route.sessionID) return
    if (!scrollFollow().following) {
      dispatchScrollFollow({ type: "streamOutput" })
    }
  })
  event.on("message.part.updated", (evt) => {
    const part = evt.properties.part
    if (part.sessionID !== route.sessionID) return
    if (!scrollFollow().following && isStreaming()) {
      dispatchScrollFollow({ type: "streamOutput" })
    }
    if (part.type !== "tool") return
    if (part.state.status !== "completed") return
    if (part.id === lastSwitch) return

    if (part.tool === "plan_exit") {
      local.agent.set("build")
      lastSwitch = part.id
    } else if (part.tool === "plan_enter") {
      local.agent.set("plan")
      lastSwitch = part.id
    }
  })

  let seeded = false
  let scroll: ScrollBoxRenderable
  let prompt: PromptRef | undefined
  const [boundPrompt, setBoundPrompt] = createSignal<PromptRef | undefined>()
  const promptHasText = createMemo(() => (boundPrompt()?.current.input.length ?? 0) > 0)
  const bind = (r: PromptRef | undefined) => {
    prompt = r
    setBoundPrompt(r)
    promptRef.set(r)
    if (seeded || !r) return
    if (!route.prompt) return fillEarlyKeys(renderer, r)
    seeded = true
    r.set(route.prompt)
  }
  const keymap = useOpencodeKeymap()
  const dialog = useDialog()
  const renderer = useRenderer()

  event.on("session.status", (evt) => {
    if (evt.properties.sessionID !== route.sessionID) return
    if (evt.properties.status.type !== "retry") return
    if (!evt.properties.status.action) return
    if (dialog.stack.length > 0) return

    const keys = goUpsellKeys(evt.properties.status.action)
    if (!keys) return

    const seen = kv.get(keys.lastSeenAt)
    if (typeof seen === "number" && Date.now() - seen < GO_UPSELL_WINDOW) return

    if (kv.get(keys.dontShow)) return

    void DialogRetryAction.show(dialog, evt.properties.status.action).then((dontShowAgain) => {
      if (dontShowAgain) kv.set(keys.dontShow, true)
      kv.set(keys.lastSeenAt, Date.now())
    })
  })

  // Helper: Find next visible message boundary in direction
  const findNextVisibleMessage = (direction: "next" | "prev"): string | null => {
    const children = scroll.getChildren()
    const messagesList = messages()
    const scrollTop = scroll.y

    // Get visible messages sorted by position, filtering for valid non-synthetic, non-ignored content
    const visibleMessages = children
      .filter((c) => {
        if (!c.id) return false
        const message = messagesList.find((m) => m.id === c.id)
        if (!message) return false

        // Check if message has valid non-synthetic, non-ignored text parts
        const parts = sync.data.part[message.id]
        if (!parts || !Array.isArray(parts)) return false

        return parts.some((part) => part && part.type === "text" && !part.synthetic && !part.ignored)
      })
      .sort((a, b) => a.y - b.y)

    if (visibleMessages.length === 0) return null

    if (direction === "next") {
      // Find first message below current position
      return visibleMessages.find((c) => c.y > scrollTop + 10)?.id ?? null
    }
    // Find last message above current position
    return [...visibleMessages].reverse().find((c) => c.y < scrollTop - 10)?.id ?? null
  }

  // Helper: Scroll to message in direction or fallback to page scroll
  const scrollToMessage = (direction: "next" | "prev", dialog: ReturnType<typeof useDialog>) => {
    const targetID = findNextVisibleMessage(direction)

    if (!targetID) {
      if (direction === "prev") pauseScrollFollow()
      scroll.scrollBy(direction === "next" ? scroll.height : -scroll.height)
      if (direction === "next") syncScrollAfterDown()
      dialog.clear()
      return
    }

    const child = scroll.getChildren().find((c) => c.id === targetID)
    if (child) {
      const delta = child.y - scroll.y - 1
      if (delta < 0) pauseScrollFollow()
      scroll.scrollBy(delta)
      if (delta >= 0) syncScrollAfterDown()
    }
    dialog.clear()
  }

  function toBottom() {
    dispatchScrollFollow({ type: "jumpToBottom" })
    setTimeout(() => {
      if (!scroll || scroll.isDestroyed) return
      scroll.scrollTo(scroll.scrollHeight)
    }, 50)
  }

  const local = useLocal()

  function enterChild(sessionID: string) {
    navigate({
      type: "session",
      sessionID,
    })
    const status = sync.data.session_status[sessionID]
    if (status?.type === "retry") void DialogAlert.show(dialog, "Retry Error", status.message)
  }

  function moveFirstChild() {
    if (children().length === 1) return
    const next = children().find((x) => !!x.parentID)
    if (next) enterChild(next.id)
  }

  function moveChild(direction: number) {
    if (children().length === 1) return

    const sessions = children().filter((x) => !!x.parentID)
    let next = sessions.findIndex((x) => x.id === session()?.id) - direction

    if (next >= sessions.length) next = 0
    if (next < 0) next = sessions.length - 1
    if (sessions[next]) enterChild(sessions[next].id)
  }

  function childSessionHandler(func: () => void) {
    return () => {
      if (!session()?.parentID || dialog.stack.length > 0) return
      func()
    }
  }

  const sessionCommandList = createMemo(() => [
    {
      title: session()?.share?.url ? "Update share link" : "Share session",
      value: "session.share",
      suggested: route.type === "session",
      category: "Session",
      enabled: sync.data.config.share !== "disabled",
      slash: {
        name: "share",
      },
      // Praex Share: a read-only snapshot on praex.ai. Running it again refreshes the same link.
      run: async () => {
        if (!kv.get("share_consent", false)) {
          const ok = await DialogConfirm.show(
            dialog,
            "Share this session?",
            "Praex uploads a read-only copy of this conversation. Anyone with the link can read it. Tool output and file contents are left out. /unshare deletes it.",
          )
          if (ok !== true) return
          kv.set("share_consent", true)
        }
        dialog.clear()
        const updating = !!session()?.share?.url
        toast.show({
          message: updating ? "Updating the share link…" : "Creating a share link…",
          variant: "info",
          duration: 2000,
        })
        const res = await sdk.client.session
          .share({ sessionID: route.sessionID })
          .catch((error: unknown) => ({ data: undefined, error }))
        const url = res.data?.share?.url
        if (!url) {
          toast.show({
            message: shareErrorMessage(res.error, "Couldn't share this session."),
            variant: "error",
            duration: 6000,
          })
          return
        }
        const copied = clipboard.write
          ? await clipboard.write(url).then(
              () => true,
              () => false,
            )
          : false
        toast.show({
          message: `${updating ? "Share link updated" : "Shared"}${copied ? " and copied" : ""}: ${url}`,
          variant: "success",
          duration: 8000,
        })
      },
    },
    {
      title: "Rename session",
      value: "session.rename",
      category: "Session",
      slash: {
        name: "rename",
      },
      run: () => {
        dialog.replace(() => <DialogSessionRename session={route.sessionID} />)
      },
    },
    {
      title: "Jump to message",
      value: "session.timeline",
      category: "Session",
      slash: {
        name: "timeline",
      },
      run: () => {
        dialog.replace(() => (
          <DialogTimeline
            onMove={(messageID) => {
              const child = scroll.getChildren().find((child) => {
                return child.id === messageID
              })
              if (child) {
                const delta = child.y - scroll.y - 1
                if (delta < 0) pauseScrollFollow()
                scroll.scrollBy(delta)
                if (delta >= 0) syncScrollAfterDown()
              }
            }}
            sessionID={route.sessionID}
            setPrompt={(promptInfo) => prompt?.set(promptInfo)}
          />
        ))
      },
    },
    {
      title: "Fork session",
      value: "session.fork",
      category: "Session",
      slash: {
        name: "fork",
      },
      run: () => {
        dialog.replace(() => (
          <DialogForkFromTimeline
            onMove={(messageID) => {
              if (!messageID) return
              const child = scroll.getChildren().find((child) => {
                return child.id === messageID
              })
              if (child) {
                const delta = child.y - scroll.y - 1
                if (delta < 0) pauseScrollFollow()
                scroll.scrollBy(delta)
                if (delta >= 0) syncScrollAfterDown()
              }
            }}
            sessionID={route.sessionID}
          />
        ))
      },
    },
    {
      title: "Compact session",
      value: "session.compact",
      category: "Session",
      slash: {
        name: "compact",
        aliases: ["summarize"],
      },
      run: () => {
        const selectedModel = local.model.current()
        if (!selectedModel) {
          toast.show({
            variant: "warning",
            message: "Connect a provider to summarize this session",
            duration: 3000,
          })
          return
        }
        void sdk.client.session.summarize({
          sessionID: route.sessionID,
          modelID: selectedModel.modelID,
          providerID: selectedModel.providerID,
        })
        dialog.clear()
      },
    },
    {
      title: "Unshare session",
      value: "session.unshare",
      category: "Session",
      enabled: !!session()?.share?.url,
      slash: {
        name: "unshare",
      },
      run: async () => {
        dialog.clear()
        const res = await sdk.client.session
          .unshare({ sessionID: route.sessionID })
          .catch((error: unknown) => ({ data: undefined, error }))
        if (res.error) {
          toast.show({
            message: shareErrorMessage(res.error, "Couldn't remove the share link."),
            variant: "error",
            duration: 6000,
          })
          return
        }
        toast.show({ message: "Share link deleted. The page is gone.", variant: "success" })
      },
    },
    {
      title: "Undo previous message",
      value: "session.undo",
      category: "Session",
      slash: {
        name: "undo",
      },
      run: async () => {
        const status = sync.data.session_status?.[route.sessionID]
        if (status?.type !== "idle") await sdk.client.session.abort({ sessionID: route.sessionID }).catch(() => {})
        const revert = session()?.revert?.messageID
        const message = messages().findLast((x) => (!revert || x.id < revert) && x.role === "user")
        if (!message) return
        void sdk.client.session
          .revert({
            sessionID: route.sessionID,
            messageID: message.id,
          })
          .then(() => {
            toBottom()
          })
        const parts = sync.data.part[message.id]
        prompt?.set(
          parts.reduce(
            (agg, part) => {
              if (part.type === "text") {
                if (!part.synthetic) agg.input += part.text
              }
              if (part.type === "file") agg.parts.push(part)
              return agg
            },
            { input: "", parts: [] as PromptInfo["parts"] },
          ),
        )
        dialog.clear()
      },
    },
    {
      title: "Redo",
      value: "session.redo",
      category: "Session",
      enabled: !!session()?.revert?.messageID,
      slash: {
        name: "redo",
      },
      run: () => {
        dialog.clear()
        const messageID = session()?.revert?.messageID
        if (!messageID) return
        const message = messages().find((x) => x.role === "user" && x.id > messageID)
        if (!message) {
          void sdk.client.session.unrevert({
            sessionID: route.sessionID,
          })
          prompt?.set({ input: "", parts: [] })
          return
        }
        void sdk.client.session.revert({
          sessionID: route.sessionID,
          messageID: message.id,
        })
      },
    },
    {
      title: sidebarVisible() ? "Hide sidebar" : "Show sidebar",
      value: "session.sidebar.toggle",
      category: "Session",
      run: () => {
        batch(() => {
          const isVisible = sidebarVisible()
          setSidebar(() => (isVisible ? "hide" : "auto"))
          setSidebarOpen(!isVisible)
        })
        dialog.clear()
      },
    },
    {
      title: conceal() ? "Disable code concealment" : "Enable code concealment",
      value: "session.toggle.conceal",
      category: "Session",
      run: () => {
        setConceal((prev) => !prev)
        dialog.clear()
      },
    },
    {
      title: showTimestamps() ? "Hide timestamps" : "Show timestamps",
      value: "session.toggle.timestamps",
      category: "Session",
      slash: {
        name: "timestamps",
        aliases: ["toggle-timestamps"],
      },
      run: () => {
        setTimestamps((prev) => (prev === "show" ? "hide" : "show"))
        dialog.clear()
      },
    },
    {
      title: (() => {
        const next = nextThinkingMode(thinkingMode())
        if (next === "hide") return "Collapse thinking"
        return "Expand thinking"
      })(),
      value: "session.toggle.thinking",
      category: "Session",
      slash: {
        name: "thinking",
        aliases: ["toggle-thinking"],
      },
      run: () => {
        thinking.set(nextThinkingMode(thinkingMode()))
        dialog.clear()
      },
    },
    {
      title: showDetails() ? "Hide tool details" : "Show tool details",
      value: "session.toggle.actions",
      category: "Session",
      run: () => {
        setShowDetails((prev) => !prev)
        dialog.clear()
      },
    },
    {
      title: activityOpen() ? "Fold activity lines" : "Expand activity lines",
      value: "session.toggle.activity",
      category: "Session",
      run: () => {
        batch(() => {
          setActivityOpen((prev) => !prev)
          setOpenGroups({})
        })
        dialog.clear()
      },
    },
    {
      title: "Toggle session scrollbar",
      value: "session.toggle.scrollbar",
      category: "Session",
      run: () => {
        setShowScrollbar((prev) => !prev)
        dialog.clear()
      },
    },
    {
      title: showGenericToolOutput() ? "Hide generic tool output" : "Show generic tool output",
      value: "session.toggle.generic_tool_output",
      category: "Session",
      run: () => {
        setShowGenericToolOutput((prev) => !prev)
        dialog.clear()
      },
    },
    {
      title: "Page up",
      value: "session.page.up",
      category: "Session",
      hidden: true,
      run: () => {
        pauseScrollFollow()
        scroll.scrollBy(-scroll.height / 2)
        dialog.clear()
      },
    },
    {
      title: "Page down",
      value: "session.page.down",
      category: "Session",
      hidden: true,
      run: () => {
        scroll.scrollBy(scroll.height / 2)
        syncScrollAfterDown()
        dialog.clear()
      },
    },
    {
      title: "Line up",
      value: "session.line.up",
      category: "Session",
      hidden: true,
      run: () => {
        pauseScrollFollow()
        scroll.scrollBy(-1)
        dialog.clear()
      },
    },
    {
      title: "Line down",
      value: "session.line.down",
      category: "Session",
      hidden: true,
      run: () => {
        scroll.scrollBy(1)
        syncScrollAfterDown()
        dialog.clear()
      },
    },
    {
      title: "Half page up",
      value: "session.half.page.up",
      category: "Session",
      hidden: true,
      run: () => {
        pauseScrollFollow()
        scroll.scrollBy(-scroll.height / 4)
        dialog.clear()
      },
    },
    {
      title: "Half page down",
      value: "session.half.page.down",
      category: "Session",
      hidden: true,
      run: () => {
        scroll.scrollBy(scroll.height / 4)
        syncScrollAfterDown()
        dialog.clear()
      },
    },
    {
      title: "First message",
      value: "session.first",
      category: "Session",
      hidden: true,
      run: () => {
        pauseScrollFollow()
        scroll.scrollTo(0)
        dialog.clear()
      },
    },
    {
      title: "Last message",
      value: "session.last",
      category: "Session",
      hidden: true,
      run: () => {
        jumpToBottom()
        dialog.clear()
      },
    },
    {
      title: "Jump to last user message",
      value: "session.messages_last_user",
      category: "Session",
      hidden: true,
      run: () => {
        const messages = sync.data.message[route.sessionID]
        if (!messages || !messages.length) return

        // Find the most recent user message with non-ignored, non-synthetic text parts
        for (let i = messages.length - 1; i >= 0; i--) {
          const message = messages[i]
          if (!message || message.role !== "user") continue

          const parts = sync.data.part[message.id]
          if (!parts || !Array.isArray(parts)) continue

          const hasValidTextPart = parts.some(
            (part) => part && part.type === "text" && !part.synthetic && !part.ignored,
          )

          if (hasValidTextPart) {
            const child = scroll.getChildren().find((child) => {
              return child.id === message.id
            })
            if (child) {
              const delta = child.y - scroll.y - 1
              if (delta < 0) pauseScrollFollow()
              scroll.scrollBy(delta)
              if (delta >= 0) syncScrollAfterDown()
            }
            break
          }
        }
      },
    },
    {
      title: "Next message",
      value: "session.message.next",
      category: "Session",
      hidden: true,
      run: () => scrollToMessage("next", dialog),
    },
    {
      title: "Previous message",
      value: "session.message.previous",
      category: "Session",
      hidden: true,
      run: () => scrollToMessage("prev", dialog),
    },
    {
      title: "Copy last assistant message",
      value: "messages.copy",
      category: "Session",
      run: () => {
        const revertID = session()?.revert?.messageID
        const lastAssistantMessage = messages().findLast(
          (msg) => msg.role === "assistant" && (!revertID || msg.id < revertID),
        )
        if (!lastAssistantMessage) {
          toast.show({ message: "No assistant messages found", variant: "error" })
          dialog.clear()
          return
        }

        const parts = sync.data.part[lastAssistantMessage.id] ?? []
        const textParts = parts.filter(
          (part): part is TextPart => part.type === "text" && !part.synthetic && !part.ignored,
        )
        if (textParts.length === 0) {
          toast.show({ message: "No text parts found in last assistant message", variant: "error" })
          dialog.clear()
          return
        }

        const text = stripAnsiCodes(textParts.map((part) => part.text).join("\n")).trim()
        if (!text) {
          toast.show({
            message: "No text content found in last assistant message",
            variant: "error",
          })
          dialog.clear()
          return
        }

        clipboard
          .write?.(text)
          .then(() => toast.show({ message: "Message copied to clipboard", variant: "success" }))
          .catch(() => toast.show({ message: "Failed to copy to clipboard", variant: "error" }))
        dialog.clear()
      },
    },
    {
      title: "Copy session transcript",
      value: "session.copy",
      category: "Session",
      slash: {
        name: "copy",
      },
      run: async () => {
        try {
          const sessionData = session()
          if (!sessionData) return
          const sessionMessages = messages()
          const transcript = formatTranscript(
            sessionData,
            sessionMessages.map((msg) => ({ info: msg, parts: sync.data.part[msg.id] ?? [] })),
            {
              thinking: showThinking(),
              toolDetails: showDetails(),
              assistantMetadata: showAssistantMetadata(),
              providers: sync.data.provider,
            },
          )
          await clipboard.write?.(transcript)
          toast.show({ message: "Session transcript copied to clipboard", variant: "success" })
        } catch {
          toast.show({ message: "Failed to copy session transcript", variant: "error" })
        }
        dialog.clear()
      },
    },
    {
      title: "Export session transcript",
      value: "session.export",
      category: "Session",
      slash: {
        name: "export",
      },
      run: async () => {
        try {
          const sessionData = session()
          if (!sessionData) return
          const sessionMessages = messages()

          const defaultFilename = `session-${sessionData.id.slice(0, 8)}.md`

          const options = await DialogExportOptions.show(
            dialog,
            defaultFilename,
            showThinking(),
            showDetails(),
            showAssistantMetadata(),
            false,
          )

          if (options === null) return

          const transcript = formatTranscript(
            sessionData,
            sessionMessages.map((msg) => ({ info: msg, parts: sync.data.part[msg.id] ?? [] })),
            {
              thinking: options.thinking,
              toolDetails: options.toolDetails,
              assistantMetadata: options.assistantMetadata,
              providers: sync.data.provider,
            },
          )

          if (options.openWithoutSaving) {
            // Just open in editor without saving
            await openEditor({
              renderer,
              value: transcript,
              cwd:
                (project.instance.path().worktree === "/" ? undefined : project.instance.path().worktree) ||
                project.instance.directory() ||
                paths.cwd,
            })
          } else {
            const exportDir = paths.cwd
            const filename = options.filename.trim()
            const filepath = path.join(exportDir, filename)

            await writeExport(filepath, transcript)

            // Open with EDITOR if available
            const result = await openEditor({
              renderer,
              value: transcript,
              cwd:
                (project.instance.path().worktree === "/" ? undefined : project.instance.path().worktree) ||
                project.instance.directory() ||
                paths.cwd,
            })
            if (result !== undefined) {
              await writeExport(filepath, result)
            }

            toast.show({ message: `Session exported to ${filename}`, variant: "success" })
          }
        } catch {
          toast.show({ message: "Failed to export session", variant: "error" })
        }
        dialog.clear()
      },
    },
    {
      title: "Background subagents",
      value: "session.background",
      category: "Session",
      hidden: true,
      enabled: foregroundTasks().length > 0,
      run: async () => {
        dialog.clear()
        const count = foregroundTasks().length
        const res = await sdk.client.experimental.session
          .background({ sessionID: route.sessionID, workspace: project.workspace.current() })
          .catch(() => undefined)
        if (!res?.data) {
          toast.show({ message: "Nothing to move to the background right now.", variant: "info", duration: 2500 })
          return
        }
        toast.show({
          message: `${count === 1 ? "Task" : `${count} tasks`} moved to the background. Keep chatting: the result arrives here when it is done.`,
          variant: "info",
          duration: 4000,
        })
      },
    },
    {
      title: "Go to child session",
      value: "session.child.first",
      category: "Session",
      hidden: true,
      run: () => {
        dialog.clear()
        moveFirstChild()
      },
    },
    {
      title: "Go to parent session",
      value: "session.parent",
      category: "Session",
      hidden: true,
      enabled: !!session()?.parentID,
      run: childSessionHandler(() => {
        const parentID = session()?.parentID
        if (parentID) {
          navigate({
            type: "session",
            sessionID: parentID,
          })
        }
        dialog.clear()
      }),
    },
    {
      title: "Next child session",
      value: "session.child.next",
      category: "Session",
      hidden: true,
      enabled: !!session()?.parentID,
      run: childSessionHandler(() => {
        dialog.clear()
        moveChild(1)
      }),
    },
    {
      title: "Previous child session",
      value: "session.child.previous",
      category: "Session",
      hidden: true,
      enabled: !!session()?.parentID,
      run: childSessionHandler(() => {
        dialog.clear()
        moveChild(-1)
      }),
    },
  ])

  const sessionCommands = createMemo(() =>
    sessionCommandList().map((command) => ({
      namespace: "palette",
      name: command.value,
      desc: "description" in command ? command.description : undefined,
      slashName: "slash" in command ? command.slash?.name : undefined,
      slashAliases: "slash" in command ? command.slash?.aliases : undefined,
      ...command,
    })),
  )

  useBindings(() => ({
    commands: sessionCommands(),
  }))

  useBindings(() => ({
    bindings: tuiConfig.keybinds.gather("session.global", sessionGlobalBindingCommands),
  }))

  useBindings(() => ({
    enabled: () => renderer.currentFocusedEditor === null,
    bindings: tuiConfig.keybinds.gather("session.global.unfocused", sessionGlobalUnfocusedBindingCommands),
  }))

  useBindings(() => ({
    enabled: () => dialog.stack.length === 0 && !scrollFollow().following && !promptHasText(),
    priority: 1,
    bindings: tuiConfig.keybinds.get("session.last"),
  }))

  useBindings(() => ({
    mode: OPENCODE_BASE_MODE,
    bindings: tuiConfig.keybinds.gather("session", sessionBindingCommands),
  }))

  useBindings(() => ({
    mode: OPENCODE_BASE_MODE,
    enabled: foregroundTasks().length > 0,
    priority: 1,
    bindings: tuiConfig.keybinds.get("session.background"),
  }))

  const revertInfo = createMemo(() => session()?.revert)
  const revertMessageID = createMemo(() => revertInfo()?.messageID)

  const revertDiffFiles = createMemo(() => getRevertDiffFiles(revertInfo()?.diff ?? ""))

  const revertRevertedMessages = createMemo(() => {
    const messageID = revertMessageID()
    if (!messageID) return []
    return messages().filter((x) => x.id >= messageID && x.role === "user")
  })

  const revert = createMemo(() => {
    const info = revertInfo()
    if (!info) return
    if (!info.messageID) return
    return {
      messageID: info.messageID,
      reverted: revertRevertedMessages(),
      diff: info.diff,
      diffFiles: revertDiffFiles(),
    }
  })

  // snap to bottom when session changes
  createEffect(on(() => route.sessionID, toBottom))

  // 18 Dec: the newest plan update, looked for from the end so a long session costs a few parts, not all.
  const lastPlanID = createMemo(() => {
    const list = messages()
    for (let i = list.length - 1; i >= 0; i--) {
      const hit = latestPlanPart(sync.data.part[list[i]!.id] ?? [])
      if (hit) return hit
    }
    return undefined
  })

  return (
    <PathFormatterProvider path={session()?.directory}>
      <context.Provider
        value={{
          get width() {
            return contentWidth()
          },
          sessionID: route.sessionID,
          conceal,
          thinkingMode,
          showThinking,
          showTimestamps,
          showDetails,
          showGenericToolOutput,
          activity,
          activityOpen,
          groupOpen: (groupID: string) => openGroups()[groupID] ?? activityOpen(),
          toggleGroup: (groupID: string) =>
            setOpenGroups((open) => ({ ...open, [groupID]: !(open[groupID] ?? activityOpen()) })),
          lastPlanID,
          userMessageIDs,
          diffWrapMode,
          providers,
          sync,
          tui: tuiConfig,
        }}
      >
        <box flexDirection="row" flexGrow={1} minHeight={0}>
          <box flexGrow={1} minHeight={0} paddingBottom={1} paddingLeft={2} paddingRight={2} gap={1}>
            <Show when={session()}>
              <scrollbox
                ref={(r) => (scroll = r)}
                viewportOptions={{
                  paddingRight: showScrollbar() ? 1 : 0,
                }}
                verticalScrollbarOptions={{
                  paddingLeft: 1,
                  visible: showScrollbar(),
                  trackOptions: {
                    backgroundColor: theme.backgroundElement,
                    foregroundColor: theme.border,
                  },
                }}
                stickyScroll={scrollFollow().following}
                stickyStart="bottom"
                flexGrow={1}
                scrollAcceleration={scrollAcceleration()}
                onMouseScroll={(evt) => {
                  const dir = normalizeMouseScrollDirection(evt.scroll?.direction, Boolean(evt.modifiers?.shift))
                  if (dir === "up") {
                    pauseScrollFollow()
                  } else if (dir === "down") {
                    queueMicrotask(syncScrollAfterDown)
                  }
                }}
              >
                <box height={1} />
                <For each={messages()}>
                  {(message, index) => (
                    <Switch>
                      <Match when={message.id === revert()?.messageID}>
                        {(function () {
                          const redoShortcut = useCommandShortcut("session.redo")
                          const [hover, setHover] = createSignal(false)
                          const dialog = useDialog()

                          const handleUnrevert = async () => {
                            const confirmed = await DialogConfirm.show(
                              dialog,
                              "Confirm Redo",
                              "Are you sure you want to restore the reverted messages?",
                            )
                            if (confirmed) {
                              keymap.dispatchCommand("session.redo")
                            }
                          }

                          return (
                            <box
                              onMouseOver={() => setHover(true)}
                              onMouseOut={() => setHover(false)}
                              onMouseUp={handleUnrevert}
                              marginTop={1}
                              flexShrink={0}
                              border={["left"]}
                              customBorderChars={SplitBorder.customBorderChars}
                              borderColor={theme.backgroundPanel}
                            >
                              <box
                                paddingTop={1}
                                paddingBottom={1}
                                paddingLeft={2}
                                backgroundColor={hover() ? theme.backgroundElement : theme.backgroundPanel}
                              >
                                <text fg={theme.textMuted}>{revert()!.reverted.length} message reverted</text>
                                <text fg={theme.textMuted}>
                                  <span style={{ fg: theme.text }}>{redoShortcut()}</span> or /redo to restore
                                </text>
                                <Show when={revert()!.diffFiles?.length}>
                                  <box marginTop={1}>
                                    <For each={revert()!.diffFiles}>
                                      {(file) => (
                                        <text fg={theme.text}>
                                          {file.filename}
                                          <Show when={file.additions > 0}>
                                            <span style={{ fg: theme.diffAdded }}> +{file.additions}</span>
                                          </Show>
                                          <Show when={file.deletions > 0}>
                                            <span style={{ fg: theme.diffRemoved }}> -{file.deletions}</span>
                                          </Show>
                                        </text>
                                      )}
                                    </For>
                                  </box>
                                </Show>
                              </box>
                            </box>
                          )
                        })()}
                      </Match>
                      <Match when={revert()?.messageID && message.id >= revert()!.messageID}>
                        <></>
                      </Match>
                      <Match when={message.role === "user"}>
                        <UserMessage
                          index={index()}
                          onMouseUp={() => {
                            if (renderer.getSelection()?.getSelectedText()) return
                            dialog.replace(() => (
                              <DialogMessage
                                messageID={message.id}
                                sessionID={route.sessionID}
                                setPrompt={(promptInfo) => prompt?.set(promptInfo)}
                              />
                            ))
                          }}
                          message={message as UserMessage}
                          parts={sync.data.part[message.id] ?? []}
                          pending={pending()}
                        />
                      </Match>
                      <Match when={message.role === "assistant" && (message as AssistantMessage).summary === true}>
                        <CompactionNotice
                          message={message as AssistantMessage}
                          parts={sync.data.part[message.id] ?? []}
                        />
                      </Match>
                      <Match when={message.role === "assistant"}>
                        <AssistantMessage
                          last={lastAssistant()?.id === message.id}
                          message={message as AssistantMessage}
                          parts={sync.data.part[message.id] ?? []}
                        />
                      </Match>
                    </Switch>
                  )}
                </For>
              </scrollbox>
              <box flexShrink={0}>
                <Show when={showNewOutputPill()}>
                  <box flexDirection="row" justifyContent="center" marginBottom={1} flexShrink={0}>
                    <box
                      paddingLeft={2}
                      paddingRight={2}
                      backgroundColor={theme.backgroundElement}
                      border={["left", "right"]}
                      borderColor={theme.primary}
                      customBorderChars={SplitBorder.customBorderChars}
                      onMouseUp={jumpToBottom}
                    >
                      <text fg={theme.text}>
                        <span style={{ fg: theme.primary }}>↓</span> New output below
                        <Show when={!promptHasText()}>
                          <span style={{ fg: theme.textMuted }}> · End to jump</span>
                        </Show>
                      </text>
                    </box>
                  </box>
                </Show>
                <Show when={permissions().length > 0}>
                  <PermissionPrompt
                    request={permissions()[0]}
                    directory={sync.session.get(permissions()[0].sessionID)?.directory}
                  />
                </Show>
                <Show when={permissions().length === 0 && questions().length > 0}>
                  <QuestionPrompt
                    request={questions()[0]}
                    directory={sync.session.get(questions()[0].sessionID)?.directory}
                  />
                </Show>
                <Show when={session()?.parentID}>
                  <SubagentFooter />
                </Show>
                <Show when={visible()}>
                  <pluginRuntime.Slot
                    name="session_prompt"
                    mode="replace"
                    session_id={route.sessionID}
                    visible={visible()}
                    disabled={disabled()}
                    on_submit={toBottom}
                    ref={bind}
                  >
                    <Prompt
                      visible={visible()}
                      ref={bind}
                      disabled={disabled()}
                      onSubmit={() => {
                        toBottom()
                      }}
                      sessionID={route.sessionID}
                      right={<pluginRuntime.Slot name="session_prompt_right" session_id={route.sessionID} />}
                    />
                  </pluginRuntime.Slot>
                </Show>
              </box>
            </Show>
            <Toast />
          </box>
          <Show when={sidebarVisible()}>
            <Switch>
              <Match when={wide()}>
                <Sidebar sessionID={route.sessionID} />
              </Match>
              <Match when={!wide()}>
                <box
                  position="absolute"
                  top={0}
                  left={0}
                  right={0}
                  bottom={0}
                  alignItems="flex-end"
                  backgroundColor={RGBA.fromInts(0, 0, 0, 70)}
                >
                  <Sidebar sessionID={route.sessionID} />
                </box>
              </Match>
            </Switch>
          </Show>
        </box>
      </context.Provider>
    </PathFormatterProvider>
  )
}

const MIME_BADGE: Record<string, string> = {
  "text/plain": "txt",
  "image/png": "img",
  "image/jpeg": "img",
  "image/gif": "img",
  "image/webp": "img",
  "application/pdf": "pdf",
  "application/x-directory": "dir",
}

// The user's text on a faint tint with a slim accent bar. A short message hugs its text. A longer one gets its width as a
// number: with a width still to be found, the renderer measures a text no taller than the window (@opentui/core 0.3.4), so
// a paste longer than the screen counted as one screen and the rows after it were squeezed onto each other.
export function UserBubble(props: {
  text: string
  /** cells the text may take */
  width: number
  open: boolean
  shortcut: string
  color: RGBA
  background: RGBA
  textColor: RGBA
  mutedColor: RGBA
  onToggle?: () => void
  onMouseOver?: () => void
  onMouseOut?: () => void
  onMouseUp?: () => void
  children?: JSX.Element
}) {
  const fold = createMemo(() => foldMessage(props.text, props.width))
  const folded = createMemo(() => fold().hidden > 0 && !props.open)
  const full = createMemo(() => props.text.replace(/^(?:[ \t]*\n)+/, "").trimEnd())
  const label = createMemo(() => {
    const key = props.shortcut ? ` · ${props.shortcut} to ${props.open ? "fold" : "expand"}` : ""
    return props.open ? `▾ ${messageRows(full(), props.width)} lines${key}` : `… ${fold().hidden} more ${fold().hidden === 1 ? "line" : "lines"}${key}`
  })
  const width = createMemo(() => {
    const shown = folded() ? `${fold().head}\n${label()}\n${fold().tail}` : full()
    if (messageRows(shown, props.width) <= 3) return undefined
    const longest = Math.max(...shown.split("\n").map((line) => Bun.stringWidth(line)), MIN_BUBBLE_WIDTH)
    return Math.min(longest, props.width) + 3
  })
  const toggle = (evt: MouseEvent) => {
    evt.stopPropagation()
    props.onToggle?.()
  }

  return (
    <box
      onMouseOver={props.onMouseOver}
      onMouseOut={props.onMouseOut}
      onMouseUp={props.onMouseUp}
      flexShrink={0}
      alignSelf="flex-start"
      width={width()}
      marginLeft={1}
      border={["left"]}
      customBorderChars={PromptGutter}
      borderColor={props.color}
      backgroundColor={props.background}
      paddingLeft={1}
      paddingRight={1}
    >
      <text fg={props.textColor}>{folded() ? fold().head : full()}</text>
      <Show when={fold().hidden > 0}>
        <text fg={props.mutedColor} wrapMode="none" onMouseUp={toggle}>
          {label()}
        </text>
      </Show>
      <Show when={folded() && fold().tail}>
        <text fg={props.textColor}>{fold().tail}</text>
      </Show>
      {props.children}
    </box>
  )
}

function UserMessage(props: {
  message: UserMessage
  parts: Part[]
  onMouseUp: () => void
  index: number
  pending?: string
}) {
  const ctx = use()
  const local = useLocal()
  const text = createMemo(() => {
    const texts = props.parts
      .map((x) => {
        if (x.type === "text" && !x.synthetic) {
          return x.text
        }
        return null
      })
      .filter(Boolean)
    return texts.join("\n\n")
  })
  const files = createMemo(() => props.parts.flatMap((x) => (x.type === "file" ? [x] : [])))
  // A background task's result arrives as a hidden message that starts a new turn; one quiet
  // line says where the reply below it came from.
  const backgroundResult = createMemo(() =>
    text()
      ? undefined
      : props.parts.map((x) => (x.type === "text" ? backgroundTaskResult(x.text) : undefined)).find(Boolean),
  )
  const { theme } = useTheme()
  const [hover, setHover] = createSignal(false)
  const queued = createMemo(() => props.pending && props.message.id > props.pending)
  // Only the newest queued message comes back with ↑; the hint sits on that one.
  const newestQueued = createMemo(() => {
    if (!queued()) return false
    const queuedIDs = queuedMessageIDs(ctx.sync.data.message[props.message.sessionID] ?? [], ctx.sync.data.part)
    return queuedIDs.at(-1) === props.message.id
  })
  const historyShortcut = useCommandShortcut("prompt.history.previous")
  const color = createMemo(() => local.agent.color(props.message.agent))
  const metadataVisible = createMemo(() => queued() || ctx.showTimestamps())
  const renderer = useRenderer()
  const foldShortcut = useCommandShortcut("session.toggle.activity")
  const [open, setOpen] = createSignal<boolean>()

  return (
    <>
      <Show when={backgroundResult()}>
        {(result) => (
          <box id={props.message.id} marginTop={props.index === 0 ? 0 : 1} paddingLeft={3}>
            <text fg={theme.textMuted} wrapMode="none">
              <span style={{ fg: result().failed ? theme.error : tint(theme.textMuted, theme.success, 0.55) }}>
                {result().failed ? "✕" : "✓"}
              </span>{" "}
              Background task {result().failed ? "failed" : "finished"} · {result().description}
            </text>
          </box>
        )}
      </Show>
      <Show when={text()}>
        <box id={props.message.id} marginTop={props.index === 0 ? 0 : 1} flexShrink={0}>
          {/* A slim accent bar in the agent colour on a faint tint that hugs the text, instead of
              a full-width slab. The text lands on the reply's column, so a turn reads as one block. */}
          <UserBubble
            text={text()}
            width={Math.max(20, ctx.width - 4)}
            open={open() ?? ctx.activityOpen()}
            shortcut={foldShortcut()}
            color={color()}
            background={tint(theme.backgroundPanel, color(), hover() ? 0.16 : 0.08)}
            textColor={theme.text}
            mutedColor={theme.textMuted}
            onToggle={() => {
              if (renderer.getSelection()?.getSelectedText()) return
              setOpen(!(open() ?? ctx.activityOpen()))
            }}
            onMouseOver={() => setHover(true)}
            onMouseOut={() => setHover(false)}
            onMouseUp={props.onMouseUp}
          >
            <Show when={files().length}>
              <box flexDirection="row" paddingBottom={metadataVisible() ? 1 : 0} paddingTop={1} gap={1} flexWrap="wrap">
                <For each={files()}>
                  {(file) => {
                    const bg = createMemo(() => {
                      if (file.mime.startsWith("image/")) return theme.accent
                      if (file.mime === "application/pdf") return theme.primary
                      return theme.secondary
                    })
                    return (
                      <text fg={theme.text}>
                        <span style={{ bg: bg(), fg: theme.background }}> {MIME_BADGE[file.mime] ?? file.mime} </span>
                        <span style={{ bg: theme.backgroundElement, fg: theme.textMuted }}> {file.filename} </span>
                      </text>
                    )
                  }}
                </For>
              </box>
            </Show>
            <Show
              when={queued()}
              fallback={
                <Show when={ctx.showTimestamps()}>
                  <text fg={theme.textMuted}>
                    <span style={{ fg: theme.textMuted }}>
                      {Locale.todayTimeOrDateTime(props.message.time.created)}
                    </span>
                  </text>
                </Show>
              }
            >
              <text fg={theme.textMuted}>
                <span style={{ fg: color() }}>◦</span> queued
                <Show when={newestQueued()}>
                  {" · "}
                  {!historyShortcut() || historyShortcut() === "up" ? "↑" : historyShortcut()} to edit
                </Show>
              </text>
            </Show>
          </UserBubble>
        </box>
      </Show>
    </>
  )
}

// The task tool reports a background task's end as a synthetic message
// (<summary>Background task completed: description</summary>).
export function backgroundTaskResult(text: string) {
  const match = /<summary>Background task (completed|failed): ([^<]*)<\/summary>/.exec(text)
  if (!match) return
  return { failed: match[1] === "failed", description: match[2]!.trim() }
}

// A compaction renders as one quiet line, the way Claude Code shows it. The summary the
// model wrote is for the model; the user can click the line to read it, never inline.
export function compactionLabel(message: Pick<AssistantMessage, "error" | "finish" | "time">) {
  if (message.error?.name === "MessageAbortedError")
    return { state: "aborted" as const, text: "Compaction interrupted" }
  if (message.error) return { state: "failed" as const, text: "Could not compact the conversation" }
  if (message.finish || message.time.completed) return { state: "done" as const, text: "Conversation compacted" }
  return { state: "running" as const, text: "Compacting conversation" }
}

function CompactionNotice(props: { message: AssistantMessage; parts: Part[] }) {
  const { theme } = useTheme()
  const ctx = use()
  const [open, setOpen] = createSignal(false)
  const syntax = createSyntaxStyleMemo(() => generateSubtleSyntax(theme))
  const label = createMemo(() => compactionLabel(props.message))
  const summary = createMemo(() =>
    props.parts.flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text.trim()] : [])).join("\n\n"),
  )
  const toggleable = createMemo(() => label().state === "done" && !!summary())

  return (
    <box id={props.message.id} paddingLeft={3} marginTop={1} flexDirection="column" flexShrink={0}>
      <Switch>
        <Match when={label().state === "running"}>
          <Spinner>{label().text}</Spinner>
        </Match>
        <Match when={true}>
          <box onMouseUp={() => toggleable() && setOpen((prev) => !prev)}>
            <text fg={theme.textMuted} wrapMode="none">
              <span style={{ fg: label().state === "failed" ? theme.error : theme.textMuted }}>
                {label().state === "done" ? "✓ " : label().state === "failed" ? "✗ " : "· "}
              </span>
              {label().text}
              <Show when={toggleable()}>
                <span>{open() ? " · click to hide summary" : " · click to view summary"}</span>
              </Show>
            </text>
          </box>
        </Match>
      </Switch>
      <Show when={label().state === "failed" && props.message.error?.data.message}>
        <text fg={theme.textMuted} paddingLeft={2}>
          {String(props.message.error?.data.message)}
        </text>
      </Show>
      <Show when={open() && toggleable()}>
        <box paddingLeft={2} marginTop={1}>
          <code
            filetype="markdown"
            drawUnstyledText={false}
            streaming={false}
            syntaxStyle={syntax()}
            content={summary()}
            conceal={ctx.conceal()}
            fg={theme.textMuted}
          />
        </box>
      </Show>
    </box>
  )
}

function AssistantMessage(props: { message: AssistantMessage; parts: Part[]; last: boolean }) {
  const ctx = use()
  const { theme } = useTheme()
  const praex = usePraex()
  const local = useLocal()
  const sync = useSync()
  const messages = createMemo(() => sync.data.message[props.message.sessionID] ?? [])
  const model = createMemo(() => Model.name(ctx.providers(), props.message.providerID, props.message.modelID))

  // 10-24 (audit C09): a step answered by one of the loop's hidden nudges (a user message made only of synthetic
  // text) did not end the turn, so it gets no "Done" line and does not restart the clock.
  const continuedByLoop = (id: string) => {
    const list = messages()
    const next = list.slice(list.findIndex((x) => x.id === id) + 1).find((x) => x.role === "user")
    const parts = next ? (sync.data.part[next.id] ?? []) : []
    return parts.length > 0 && parts.every((p) => p.type === "text" && p.synthetic)
  }

  const final = createMemo(() => {
    return (
      props.message.finish &&
      !["tool-calls", "unknown"].includes(props.message.finish) &&
      !continuedByLoop(props.message.id)
    )
  })

  // The turn's first step: the first assistant message after the previous finished turn. A
  // message sent mid-turn changes the steps' parent, so the parent alone would restart the clock.
  // 10-22: an interrupted or failed turn ends a turn too. It has an error and no finish, so the
  // next turn used to count from the interrupted one ("Done in 22m 37s" for an 11 s reply).
  const firstStep = createMemo(() => {
    const previous = messages().findLast(
      (x) =>
        x.role === "assistant" &&
        x.id < props.message.id &&
        !!x.time.completed &&
        (!!x.error || (!!x.finish && !["tool-calls", "unknown"].includes(x.finish) && !continuedByLoop(x.id))),
    )?.id
    return messages().find((x) => x.role === "assistant" && x.id > (previous ?? "") && x.id <= props.message.id)
  })

  const duration = createMemo(() => {
    if (!final()) return 0
    if (!props.message.time.completed) return 0
    // Measured from the turn's first step, minus time spent waiting on human approval/questions,
    // so an 85-second approval pause on a 2-second task reports 2s instead of 1m 27s.
    const user = messages().find((x) => x.role === "user" && x.id === props.message.parentID)
    const start = firstStep()?.time.created ?? user?.time?.created
    if (!start) return 0
    const end = props.message.time.completed
    const waited = sync.waitMsBetween(props.message.sessionID, start, end)
    return Math.max(0, end - start - waited)
  })

  const sessionStatus = createMemo(() => sync.data.session_status?.[props.message.sessionID]?.type ?? "idle")
  // Background subagents this session started that are still working after the turn ended.
  const backgroundAgents = createMemo(
    () =>
      sync.data.session.filter(
        (item) =>
          item.parentID === props.message.sessionID && (sync.data.session_status?.[item.id]?.type ?? "idle") !== "idle",
      ).length,
  )
  // "✓ Done in 14s · Velox II". While the turn runs, the working line above the input says it,
  // so nothing renders here until the turn ends, is interrupted, or stops on an error.
  const summary = createMemo(() => {
    const aborted = props.message.error?.name === "MessageAbortedError"
    const failed = !!props.message.error && !aborted
    const stopped = props.last && !final() && sessionStatus() === "idle"
    if (!final() && !aborted && !failed && !stopped) return
    const name = model().split(" · ")[0]
    const agent =
      props.message.mode && props.message.mode !== "build" ? `${Locale.titlecase(props.message.mode)} · ` : ""
    const activeModel = local.model.current()
    const sameModel =
      activeModel &&
      activeModel.providerID === props.message.providerID &&
      activeModel.modelID === props.message.modelID
    const modelSuffix = sameModel ? "" : ` · ${name}`
    const took = (() => {
      const end = props.message.time.completed ?? (aborted || failed ? Date.now() : undefined)
      const start = firstStep()?.time.created ?? props.message.time.created
      if (!end || !start) return
      const waited = sync.waitMsBetween(props.message.sessionID, start, end)
      return formatTook(Math.max(0, end - start - waited))
    })()
    if (aborted)
      return {
        glyph: "◼",
        color: theme.textMuted,
        text: `${agent}Interrupted${took ? ` after ${took}` : ""}${modelSuffix}`,
      }
    if (failed)
      return { glyph: "✕", color: theme.error, text: `${agent}Stopped${took ? ` after ${took}` : ""}${modelSuffix}` }
    if (stopped && !final()) return { glyph: "◼", color: theme.textMuted, text: `${agent}Stopped${modelSuffix}` }
    // 10-22: a reply that hit the output limit stops mid-sentence; it is not done.
    if (props.message.finish === "length")
      return { glyph: "◼", color: theme.textMuted, text: `${agent}Cut off at the length limit${modelSuffix}` }
    // 10-27 (Tide design, founder's pick): a quick clean finish shows nothing, the reply's ∿ already marks it. A long
    // turn gets "✓ 1m 12s" (plus model only when it differs from the active composer model).
    if (duration() < DONE_LINE_MIN_MS) return
    return { glyph: "✓", color: theme.accent, text: `${agent}${formatTook(duration())}${modelSuffix}` }
  })

  // The subagent keys are offered while a task in this step works; a finished task row is
  // still clickable and ctrl+x down still opens it, without a hint line under every turn.
  const taskActive = createMemo(() =>
    props.parts.some(
      (x) =>
        x.type === "tool" &&
        x.tool === "task" &&
        (x.state.status === "running" ||
          x.state.status === "pending" ||
          (x.state.metadata?.background === true &&
            typeof x.state.metadata?.sessionId === "string" &&
            (sync.data.session_status?.[x.state.metadata.sessionId]?.type ?? "idle") !== "idle")),
    ),
  )
  const childShortcut = useCommandShortcut("session.child.first")
  const backgroundShortcut = useCommandShortcut("session.background")
  const historyShortcut = useCommandShortcut("prompt.history.previous")

  // A turn that finished cleanly with no text and no tool calls (in any step of the turn)
  // would otherwise render as a blank block, e.g. a hosted model returning one empty token.
  const empty = createMemo(() => {
    if (!final() || props.message.error) return false
    const steps = messages().filter((x) => x.role === "assistant" && x.parentID === props.message.parentID)
    return steps.every((step) =>
      (step.id === props.message.id ? props.parts : (sync.data.part[step.id] ?? [])).every(
        (part) => part.type !== "tool" && !(part.type === "text" && part.text.trim()),
      ),
    )
  })

  // The run receipt (util/receipt) under the closing reply of a finished turn: suppress redundant
  // Changed/Ran lines when inline tool rows already rendered above, keeping caveats (Could not run
  // / Installed) or the full receipt when inline tool details are hidden.
  const turnParts = createMemo(() => {
    if (!final() || props.message.error) return
    const list = messages()
    const first = firstStep()?.id ?? props.message.id
    const from = list.findLast((x) => x.role === "user" && x.id < first)?.id ?? first
    const turn = list.filter((x) => x.id >= from && x.id <= props.message.id)
    const parts = (role: string) => turn.flatMap((x) => (x.role === role ? (sync.data.part[x.id] ?? []) : []))
    return { assistant: parts("assistant"), user: parts("user") }
  })
  const receipt = createMemo(() => {
    const parts = turnParts()
    if (!parts) return []
    const asked = parts.user.flatMap((part) => (part.type === "text" && !part.synthetic ? part.text : []))
    return visibleReceipt(runReceipt(parts.assistant, asked.join("\n")), ctx.showDetails())
  })
  // 15 Dec design: "∿ worked 12s · read 1 · edited 1 · ran 1" under a finished turn that used tools,
  // the same counts as the desktop's "Worked for" line. It carries the time, so the "✓ 1m 12s" line
  // is not repeated under it.
  const work = createMemo(() => {
    const parts = turnParts()
    if (!parts) return
    return receiptLine(duration(), workCounts(parts.assistant))
  })
  const closing = createMemo(() => {
    const line = summary()
    if (line?.glyph === "✓" && work() && !(props.last && backgroundAgents() > 0)) return
    return line
  })

  return (
    <>
      <For each={props.parts}>
        {(part, index) => {
          const component = createMemo(() => PART_MAPPING[part.type as keyof typeof PART_MAPPING])
          return (
            <Show when={component()}>
              <Dynamic
                last={index() === props.parts.length - 1}
                component={component()}
                part={part as any}
                message={props.message}
              />
            </Show>
          )
        }}
      </For>
      <Show when={taskActive()}>
        <box paddingTop={1} paddingLeft={3}>
          <text fg={theme.text}>
            {childShortcut()}
            <span style={{ fg: theme.textMuted }}> view subagents</span>
            <Show
              when={props.parts.some(
                (x) =>
                  x.type === "tool" &&
                  x.tool === "task" &&
                  x.state.status === "running" &&
                  x.state.metadata?.background !== true,
              )}
            >
              <span style={{ fg: theme.textMuted }}> · </span>
              {backgroundShortcut()}
              <span style={{ fg: theme.textMuted }}> send to background</span>
            </Show>
          </text>
        </box>
      </Show>
      <Show when={empty()}>
        <box paddingLeft={3} marginTop={1}>
          <text fg={theme.textMuted}>
            {historyShortcut()
              ? `No reply. Press ${historyShortcut()} then enter to retry.`
              : "No reply. Send your message again to retry."}
          </text>
        </box>
      </Show>
      <Show when={work() || receipt().length > 0}>
        <box id={`assistant-receipt-${props.message.id}`} paddingLeft={3} marginTop={1}>
          <Show when={work()}>
            {(line) => (
              <text fg={theme.textMuted} wrapMode="none">
                <span style={{ fg: theme.primary }}>{TIDE_GLYPH}</span> {line()}
              </text>
            )}
          </Show>
          <For each={receipt()}>
            {(line) => (
              <text fg={theme.textMuted}>
                {line.label}: <span style={{ fg: theme.text }}>{line.text}</span>
              </text>
            )}
          </For>
        </box>
      </Show>
      <Show when={props.message.error && props.message.error.name !== "MessageAbortedError"}>
        <box
          id={`assistant-error-${props.message.id}`}
          marginLeft={3}
          marginTop={1}
          border={["left"]}
          paddingLeft={1}
          customBorderChars={HairlineGutter}
          borderColor={tint(theme.borderSubtle, theme.error, 0.7)}
        >
          <text fg={theme.textMuted}>
            {/* 10-22: the signed-out text leaves the how to the client; here it is /login */}
            {String(props.message.error?.data.message ?? "").startsWith(SIGNED_OUT_PREFIX)
              ? `Not signed in to Praex. Type /login to use ${praex.freeName()} for free, or pick another model with /models.`
              : props.message.error?.data.message}
          </text>
        </box>
      </Show>
      <Show when={closing()}>
        {(line) => (
          <box id={`assistant-summary-${props.message.id}`} paddingLeft={3}>
            <text marginTop={1} wrapMode="none">
              <span style={{ fg: line().color }}>{line().glyph} </span>
              <span style={{ fg: theme.textMuted }}>{line().text}</span>
              <Show when={props.last && backgroundAgents() > 0}>
                <span style={{ fg: theme.textMuted }}>
                  {" "}
                  · {backgroundAgents()} background {backgroundAgents() === 1 ? "agent" : "agents"} still running
                </span>
              </Show>
            </text>
          </box>
        )}
      </Show>
    </>
  )
}

const PART_MAPPING = {
  text: TextPart,
  tool: ToolPart,
  reasoning: ReasoningPart,
}

const INLINE_TOOL_ICON_WIDTH = 2
const MIN_BUBBLE_WIDTH = 40

function ReasoningPart(props: { last: boolean; part: ReasoningPart; message: AssistantMessage }) {
  const { theme } = useTheme()
  const ctx = use()
  // Collapsed by default in hide mode: a single line throughout, so the
  // layout never shifts. Click to open the full markdown block, click to close.
  const [expanded, setExpanded] = createSignal(false)

  // OpenRouter encrypts some reasoning blocks; drop the placeholder.
  const clean = (text: string) => text.replace("[REDACTED]", "").trim()
  const content = createMemo(() => clean(props.part.text))
  // Reasoning is finalized when the server sets `time.end` (see processor.ts).
  // Flips independently of the parent message completing.
  const isDone = createMemo(() => props.part.time.end !== undefined)
  const inMinimal = createMemo(() => ctx.thinkingMode() === "hide")
  // Collapsed thoughts of one stretch of work are one row (util/work-groups): the first thought
  // carries the summed time and the rest fold into it. A row under two seconds is not shown.
  // Expanding the activity lines brings every thought back in its place.
  const thought = createMemo(
    () => (inMinimal() && !ctx.activityOpen() ? ctx.activity().thoughts.get(props.part.id) : undefined),
    undefined,
    { equals: (a, b) => a?.key === b?.key },
  )
  const folded = createMemo(() => {
    const row = thought()
    return !!row && (row.id !== props.part.id || row.ms < THOUGHT_MIN_MS)
  })
  const duration = createMemo(() => {
    const row = thought()
    if (row) return row.ms
    const end = props.part.time.end
    return end === undefined ? 0 : Math.max(0, end - props.part.time.start)
  })
  const summary = createMemo(() => {
    const texts = (thought()?.parts ?? []).map((part) => clean(part.text)).filter(Boolean)
    return texts.length > 1 ? { title: null, body: texts.join("\n\n") } : reasoningSummary(content())
  })
  const syntax = createSyntaxStyleMemo(() => generateSubtleSyntax(theme))
  // 18 Dec: while the model thinks, the collapsed row shows the thought it last finished (thinking.ts
  // thoughtPreview) on one line. Until there is one, the row is not drawn: the working line under the
  // transcript already says the model is at work, and a bare "Thinking" above it said the same word twice.
  const preview = createMemo(() =>
    isDone() || !inMinimal() ? undefined : (summary().title ?? thoughtPreview(content(), ctx.width - 10)),
  )
  const waiting = createMemo(() => !isDone() && inMinimal() && !preview())

  const toggle = () => {
    if (!inMinimal()) return
    setExpanded((prev) => !prev)
  }

  return (
    <Show when={content() && !folded() && !waiting()}>
      <box
        id={`text-${props.part.messageID}-${props.part.id}`}
        paddingLeft={3}
        marginTop={1}
        flexDirection="column"
        flexShrink={0}
      >
        <box onMouseUp={toggle}>
          <ReasoningHeader
            toggleable={inMinimal()}
            open={!inMinimal() || expanded()}
            done={isDone()}
            title={summary().title}
            preview={preview()}
            duration={isDone() ? thoughtFor(duration()) : undefined}
          />
        </box>
        <Show when={(!inMinimal() || expanded()) && summary().body}>
          <box paddingLeft={inMinimal() ? 2 : 0} marginTop={1}>
            <code
              filetype="markdown"
              drawUnstyledText={false}
              streaming={true}
              syntaxStyle={syntax()}
              content={summary().body}
              conceal={ctx.conceal()}
              fg={theme.textMuted}
            />
          </box>
        </Show>
      </box>
    </Show>
  )
}

// "Thought for 4s" / "Thought for 1m 12s": whole seconds like Claude and ChatGPT, never "109ms"
// (a stand-in streams its thinking in a burst after Vertex's queue, so ms read as nonsense).
export function thoughtFor(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

function ReasoningHeader(props: {
  toggleable: boolean
  open: boolean
  done: boolean
  title: string | null
  /** the thought last finished, shown instead of the word "Thinking" while the row is collapsed and live */
  preview?: string
  duration?: string
}) {
  const { theme } = useTheme()
  const fg = () =>
    props.open
      ? RGBA.fromValues(theme.textMuted.r, theme.textMuted.g, theme.textMuted.b, theme.thinkingOpacity)
      : theme.textMuted

  return (
    <Switch>
      <Match when={!props.done}>
        <box flexDirection="row">
          <Spinner color={fg()}>{props.preview ?? (props.title ? "Thinking: " + props.title : "Thinking")}</Spinner>
        </box>
      </Match>
      <Match when={true}>
        <text fg={fg()} wrapMode="none">
          <Show when={props.toggleable}>
            <span>{props.open ? "▾ " : "▸ "}</span>
          </Show>
          <span>{props.duration ? `Thought for ${props.duration}` : "Thought"}</span>
          <Show when={props.title}>
            <span>{" · " + props.title}</span>
          </Show>
        </text>
      </Match>
    </Switch>
  )
}

// Split assistant markdown into prose and fenced-code segments so code renders inside a
// panel (language label, panel background, left rule) instead of as bare highlighted lines
// that are hard to tell from the prose around them. An unterminated fence while streaming
// is treated as code so the panel appears as soon as the fence opens.
type TextSegment = { type: "markdown"; text: string } | { type: "code"; lang: string; text: string }
export function splitFences(input: string): TextSegment[] {
  const out: TextSegment[] = []
  const lines = input.split("\n")
  let buf: string[] = []
  let code: { lang: string; fence: string; lines: string[] } | undefined
  const flush = () => {
    const text = buf.join("\n").trim()
    if (text) out.push({ type: "markdown", text })
    buf = []
  }
  for (const line of lines) {
    const open = /^\s*(`{3,}|~{3,})\s*([\w+.#-]*)\s*$/.exec(line)
    if (!code && open) {
      flush()
      code = { lang: open[2] ?? "", fence: open[1]!, lines: [] }
      continue
    }
    if (code) {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line)
      if (close && close[1]![0] === code.fence[0] && close[1]!.length >= code.fence.length) {
        out.push({ type: "code", lang: code.lang, text: code.lines.join("\n") })
        code = undefined
        continue
      }
      code.lines.push(line)
      continue
    }
    buf.push(line)
  }
  if (code) out.push({ type: "code", lang: code.lang, text: code.lines.join("\n") })
  else flush()
  return out
}

// A turn that ran at least this long says how long it took ("✓ 1m 12s") when it has no receipt line.
export const DONE_LINE_MIN_MS = 20_000

function TextPart(props: { last: boolean; part: TextPart; message: AssistantMessage }) {
  const ctx = use()
  const { theme, syntax } = useTheme()
  const segments = createMemo<TextSegment[]>((prev) => reuseSegments(prev, splitFences(props.part.text.trim())), [], {
    equals: (a, b) => a === b,
  })
  // 10-22: lines are wrapped at spaces before the renderer, whose word wrap also breaks after "(" ("sum(" | "xs)")
  const [room, setRoom] = createSignal(0)
  return (
    <Show when={props.part.text.trim()}>
      {/* 15 Dec design: the reply starts on the same column as the user's text and the tool rows, with no
          mark before it; the tide moves to the closing receipt, and the working line shows a reply streaming. */}
      <box
        id={`text-${props.part.messageID}-${props.part.id}`}
        paddingLeft={3}
        marginTop={1}
        flexShrink={0}
        flexDirection="row"
      >
        <box
          flexGrow={1}
          flexShrink={1}
          flexDirection="column"
          gap={1}
          onSizeChange={function () {
            setRoom(this.width)
          }}
        >
          {/* 10-27: <Index>, not <For>. splitFences returns new objects on every streamed delta, and <For> keys by
            object, so each delta unmounted the <markdown> and mounted a fresh one that draws blank for a frame: the
            reply text blinked on and off while streaming (founder: "flashing pixels"). <Index> keeps the renderable
            at each position and only updates its content. */}
          <Index each={segments()}>
            {(segment) => (
              <Switch>
                <Match when={segment().type === "markdown"}>
                  <markdown
                    syntaxStyle={syntax()}
                    streaming={true}
                    internalBlockMode="top-level"
                    content={softWrap(segment().text, room())}
                    tableOptions={{ style: "grid" }}
                    conceal={ctx.conceal()}
                    fg={theme.markdownText}
                    bg={theme.background}
                  />
                </Match>
                <Match when={segment().type === "code"}>
                  <box
                    flexDirection="column"
                    backgroundColor={theme.backgroundPanel}
                    border={["left"]}
                    borderColor={theme.border}
                    customBorderChars={SplitBorder.customBorderChars}
                    paddingLeft={1}
                    paddingRight={1}
                    flexShrink={0}
                  >
                    <Show when={(segment() as Extract<TextSegment, { type: "code" }>).lang}>
                      <text fg={theme.textMuted}>{(segment() as Extract<TextSegment, { type: "code" }>).lang}</text>
                    </Show>
                    <code
                      conceal={false}
                      fg={theme.text}
                      filetype={(segment() as Extract<TextSegment, { type: "code" }>).lang || undefined}
                      syntaxStyle={syntax()}
                      content={(segment() as Extract<TextSegment, { type: "code" }>).text}
                    />
                  </box>
                </Match>
              </Switch>
            )}
          </Index>
        </box>
      </box>
    </Show>
  )
}

// Pending messages moved to individual tool pending functions

function ToolPart(props: { last: boolean; part: ToolPart; message: AssistantMessage }) {
  const ctx = use()
  const display = createMemo(() => toolDisplay(props.part.tool))

  // Hide tool if showDetails is false and tool completed successfully
  const shouldHide = createMemo(() => {
    if (ctx.showDetails()) return false
    if (props.part.state.status !== "completed") return false
    return true
  })

  // Finished calls that follow each other fold into one line by kind (util/work-groups). The
  // first call of the group carries the line; the rows show again while the group is open.
  const group = createMemo(
    () => (ctx.showDetails() ? ctx.activity().groups.get(props.part.id) : undefined),
    undefined,
    { equals: (a, b) => a?.key === b?.key },
  )
  const head = createMemo(() => (group()?.id === props.part.id ? group() : undefined))
  const folded = createMemo(() => !!group() && !ctx.groupOpen(group()!.id))

  // While the model is still writing the call, its arguments stream in as raw JSON: rows show
  // the description, path or command as soon as it arrives instead of a placeholder.
  const input = createMemo(() => toolInput(props.part))
  const toolprops = {
    get metadata() {
      return props.part.state.status === "pending" ? {} : (props.part.state.metadata ?? {})
    },
    get input() {
      return input()
    },
    get output() {
      return props.part.state.status === "completed" ? props.part.state.output : undefined
    },
    get tool() {
      return props.part.tool
    },
    get part() {
      return props.part
    },
  }

  return (
    <>
      <Show when={head()}>{(line) => <ActivityLine group={line()} part={props.part} />}</Show>
      <Show when={!shouldHide() && !folded()}>
        <Switch>
          <Match when={display() === "bash"}>
            <Shell {...toolprops} />
          </Match>
          <Match when={display() === "glob"}>
            <Glob {...toolprops} />
          </Match>
          <Match when={display() === "read"}>
            <Read {...toolprops} />
          </Match>
          <Match when={display() === "grep"}>
            <Grep {...toolprops} />
          </Match>
          <Match when={display() === "webfetch"}>
            <WebFetch {...toolprops} />
          </Match>
          <Match when={display() === "websearch"}>
            <WebSearch {...toolprops} />
          </Match>
          <Match when={display() === "write"}>
            <Write {...toolprops} />
          </Match>
          <Match when={display() === "edit"}>
            <Edit {...toolprops} />
          </Match>
          <Match when={display() === "task"}>
            <Task {...toolprops} />
          </Match>
          <Match when={display() === "apply_patch"}>
            <ApplyPatch {...toolprops} />
          </Match>
          <Match when={display() === "todowrite"}>
            <TodoWrite {...toolprops} />
          </Match>
          <Match when={display() === "question"}>
            <Question {...toolprops} />
          </Match>
          <Match when={display() === "skill"}>
            <Skill {...toolprops} />
          </Match>
          <Match when={display() === "memory"}>
            <MemoryToolRow {...toolprops} />
          </Match>
          <Match when={display() === "invalid"}>
            <Invalid {...toolprops} />
          </Match>
          <Match when={true}>
            <GenericTool {...toolprops} />
          </Match>
        </Switch>
      </Show>
    </>
  )
}

// "read calc.py, test_calc.py": a group of finished calls on one line, in plain words with no
// glyph (15 Dec design). A click opens this group's rows, the key opens every group. A failed call
// is named in the line and its "Failed: …" line stays under it while the group is folded.
function ActivityLine(props: { group: ActivityGroup; part: ToolPart }) {
  const ctx = use()
  const { theme } = useTheme()
  const renderer = useRenderer()
  const shortcut = useCommandShortcut("session.toggle.activity")
  const open = createMemo(() => ctx.groupOpen(props.group.id))

  // Compact inline diff preview directly beneath a finished single-file edit/apply_patch row
  // while folded, so edits stay verifiable in the transcript after approval; its counts also
  // follow the file name ("edited calc.py  +3").
  const diffPreview = createMemo(() => {
    if (open()) return undefined
    if (props.group.kind !== "edit") return undefined
    if (props.group.items.length !== 1 || props.group.more > 0 || props.group.failures.length > 0) return undefined

    let memberParts: ToolPart[]
    if (props.group.members.length === 1) {
      memberParts = [props.part]
    } else {
      const ids = new Set(props.group.members)
      const byId = new Map<string, ToolPart>()
      for (const message of ctx.sync.data.message[ctx.sessionID] ?? []) {
        for (const p of ctx.sync.data.part[message.id] ?? []) {
          if (p.type === "tool" && ids.has(p.id)) byId.set(p.id, p)
        }
      }
      memberParts = props.group.members.flatMap((id) => {
        const hit = byId.get(id)
        return hit ? [hit] : []
      })
    }

    if (memberParts.length === 0) return undefined
    const diffs: string[] = []
    for (const part of memberParts) {
      const diff = extractToolDiff(part)
      if (!diff) return undefined
      diffs.push(diff)
    }
    return compactDiffPreview(diffs, 8)
  })

  // The key is named once, on the last line (unless the truncated diff preview already names it).
  const hint = createMemo(() => {
    if (!shortcut() || ctx.activity().last !== props.group.id) return ""
    if (diffPreview()?.truncated) return ""
    // 18 Dec: only when it fits; a line two cells too long wrapped and left "to expand" on its own row
    return activityHint(
      activityLine(props.group.phrases),
      ` · ${shortcut()} to ${open() ? "fold" : "expand"}`,
      ctx.width - 8,
    )
  })
  const maxPreviewChars = createMemo(() => Math.max(24, ctx.width - 10))

  return (
    <>
      <InlineToolRow
        id={`tool-inline-group-${props.group.id}`}
        icon=""
        color={theme.textMuted}
        complete={true}
        pending=""
        separateAfter={(id) => id !== undefined && ctx.userMessageIDs().has(id)}
        onMouseUp={() => {
          if (renderer.getSelection()?.getSelectedText()) return
          ctx.toggleGroup(props.group.id)
        }}
      >
        <Index each={props.group.phrases}>
          {(phrase, at) => (
            <>
              {at > 0 ? " · " : ""}
              {phrase().verb}{" "}
              <Index each={phrase().items}>
                {(item, index) => (
                  <>
                    {index > 0 ? phrase().separator : ""}
                    <span style={{ fg: item().failed ? theme.error : theme.textMuted }}>
                      {item().failed ? `${item().label}: failed` : item().label}
                    </span>
                  </>
                )}
              </Index>
              {phrase().more ? ` and ${phrase().more} more` : ""}
            </>
          )}
        </Index>
        <Show when={diffPreview()}>
          {(preview) => (
            <>
              {"  "}
              <Show when={preview().added > 0}>
                <span style={{ fg: theme.diffAdded }}>+{preview().added}</span>
              </Show>
              <Show when={preview().added > 0 && preview().removed > 0}> </Show>
              <Show when={preview().removed > 0}>
                <span style={{ fg: theme.diffRemoved }}>-{preview().removed}</span>
              </Show>
            </>
          )}
        </Show>
        {hint()}
      </InlineToolRow>
      <Show when={diffPreview()}>
        {(preview) => (
          <InlineDiffPreview
            id={`tool-inline-group-diff-${props.group.id}`}
            preview={preview()}
            shortcut={shortcut()}
            maxChars={maxPreviewChars()}
            addedColor={theme.diffAdded}
            removedColor={theme.diffRemoved}
            mutedColor={theme.textMuted}
            borderColor={theme.borderSubtle}
            onMouseUp={() => {
              if (renderer.getSelection()?.getSelectedText()) return
              ctx.toggleGroup(props.group.id)
            }}
          />
        )}
      </Show>
      <Show when={!open() && props.group.failures.length > 0}>
        <box id={`tool-inline-group-failures-${props.group.id}`} paddingLeft={3}>
          <Index each={props.group.failures}>{(line) => <text fg={theme.error}>{line()}</text>}</Index>
        </box>
      </Show>
    </>
  )
}

// The coloured +/- lines of a finished single-file edit, hanging off a hairline under its row, with
// "... N more lines · ctrl+o for full diff" when the preview is cut. Colours come in as props so the
// row can be rendered on its own (the snapshot tests do).
export function InlineDiffPreview(props: {
  id?: string
  preview: CompactDiffPreview
  shortcut: string
  maxChars: number
  addedColor: RGBA
  removedColor: RGBA
  mutedColor: RGBA
  borderColor: RGBA
  onMouseUp?: () => void
}) {
  return (
    <box
      id={props.id}
      marginLeft={3}
      border={["left"]}
      customBorderChars={HairlineGutter}
      borderColor={props.borderColor}
      paddingLeft={1}
      flexDirection="column"
      onMouseUp={props.onMouseUp}
    >
      <For each={props.preview.lines}>
        {(line) => (
          <text fg={line.kind === "add" ? props.addedColor : props.removedColor} wrapMode="none">
            {line.kind === "add" ? "+ " : "- "}
            {Locale.truncate(line.text, props.maxChars)}
          </text>
        )}
      </For>
      <Show when={props.preview.truncated > 0}>
        <text fg={props.mutedColor} wrapMode="none">
          ... {props.preview.truncated} more {props.preview.truncated === 1 ? "line" : "lines"} ·{" "}
          {props.shortcut || "ctrl+o"} for full diff
        </text>
      </Show>
    </box>
  )
}

type ToolProps = {
  input: Record<string, unknown>
  metadata: Record<string, unknown>
  tool: string
  output?: string
  part: ToolPart
}
// The model asked for a tool that does not exist, or with arguments that could not be read. The harness has
// already told the model; the screen says it in plain words instead of the raw `invalid [tool=…, error=…]` row.
function MemoryToolRow(props: ToolProps) {
  const action = createMemo(() => stringValue(props.input.action) || stringValue(props.metadata.action) || "recall")
  const titleText = createMemo(() => stringValue(props.input.title) || stringValue(props.metadata.title))
  const slug = createMemo(() => stringValue(props.input.slug) || stringValue(props.metadata.slug))
  const label = createMemo(() =>
    memoryRow(action(), titleText() || slug(), {
      done: props.part.state.status === "completed",
      overwritten: props.metadata.overwritten === true,
    }),
  )
  return (
    <InlineTool icon="" pending="Updating memory" complete={true} part={props.part}>
      {label()}
    </InlineTool>
  )
}

function Invalid(props: ToolProps) {
  const name = createMemo(() => stringValue(props.input.tool) || "a tool")
  return (
    <InlineTool
      icon=""
      pending="Calling a tool"
      complete={true}
      part={props.part}
      error={stringValue(props.input.error) || "The call could not be read."}
    >
      call to {name()} could not be run
    </InlineTool>
  )
}

function GenericTool(props: ToolProps) {
  const { theme } = useTheme()
  const ctx = use()
  const output = createMemo(() => props.output?.trim() ?? "")
  const [expanded, setExpanded] = createSignal(false)
  const maxLines = 10
  const maxChars = createMemo(() => maxLines * Math.max(20, ctx.width - 6))
  const collapsed = createMemo(() => collapseToolOutput(output(), maxLines, maxChars()))
  // Folded by default, same contract as Shell — see the comment there.
  const lineCount = createMemo(() => (output() ? output().split("\n").length : 0))
  const trivial = createMemo(() => lineCount() === 1 && output().length <= Math.max(20, ctx.width - 8))
  const foldable = createMemo(() => lineCount() > 0 && !trivial())
  const limited = createMemo(() => {
    if (!expanded()) return output()
    return collapsed().overflow ? collapsed().output : output()
  })
  const summary = createMemo(() => {
    const n = lineCount()
    const label = n === 1 ? "1 line" : `${n} lines`
    if (!expanded()) return `▸ ${label}`
    return collapsed().overflow ? `▾ ${label} · showing first ${maxLines}` : `▾ ${label}`
  })

  return (
    <Show
      when={props.output && ctx.showGenericToolOutput()}
      fallback={
        <InlineTool icon="" pending="Writing a command" complete={true} part={props.part}>
          {props.tool} {input(props.input)}
        </InlineTool>
      }
    >
      <BlockTool
        title={`${props.tool} ${input(props.input)}`}
        part={props.part}
        onClick={foldable() ? () => setExpanded((prev) => !prev) : undefined}
      >
        <box>
          <Show when={trivial() || expanded()}>
            <text fg={theme.text}>{limited()}</text>
          </Show>
          <Show when={foldable()}>
            <text fg={theme.textMuted}>{summary()}</text>
          </Show>
        </box>
      </BlockTool>
    </Show>
  )
}

function InlineTool(props: {
  icon: string
  iconColor?: RGBA
  color?: RGBA
  complete: unknown
  pending: string
  failure?: string
  spinner?: boolean
  subagent?: boolean
  children: JSX.Element
  part: ToolPart
  /** a failure the part itself does not carry (the `invalid` tool finishes as completed) */
  error?: string
  onClick?: () => void
}) {
  const { theme } = useTheme()
  const ctx = use()
  const sync = useSync()
  const renderer = useRenderer()
  const [hover, setHover] = createSignal(false)
  const [errorExpanded, setErrorExpanded] = createSignal(false)

  const permission = createMemo(() => {
    const callID = sync.data.permission[ctx.sessionID]?.at(0)?.tool?.callID
    if (!callID) return false
    return callID === props.part.callID
  })

  const error = createMemo(
    () => props.error ?? (props.part.state.status === "error" ? props.part.state.error : undefined),
  )

  const denied = createMemo(() =>
    toolDenied(error(), props.part.state.status === "error" ? props.part.state.metadata : undefined),
  )

  // 26 Dec: a call the user stopped (esc) is not a failure: it stays muted and says "stopped".
  const stopped = createMemo(
    () => props.part.state.status === "error" && toolStopped(props.part.state.error, props.part.state.metadata),
  )
  const failed = createMemo(() => Boolean(error() && !denied() && !stopped()))
  const clickable = createMemo(() => Boolean(props.onClick || failed()))
  // Only what is working right now is at full strength: a finished row steps back to muted.
  const active = createMemo(() => props.part.state.status === "running" || props.part.state.status === "pending")
  const fg = createMemo(() => {
    if (props.color) return props.color
    if (permission()) return theme.primary
    if (failed()) return theme.error
    if (hover() && props.onClick) return theme.text
    if (active()) return theme.text
    return theme.textMuted
  })

  return (
    <InlineToolRow
      id={`tool-inline-${props.subagent ? "subagent-" : ""}${props.part.messageID}-${props.part.id}`}
      icon={props.icon}
      iconColor={props.iconColor}
      color={fg()}
      errorColor={theme.error}
      failed={failed()}
      denied={Boolean(denied())}
      stopped={stopped()}
      error={error()}
      errorBrief={toolFailureLine(error())}
      errorExpanded={errorExpanded()}
      complete={props.complete}
      pending={props.pending}
      failure={props.failure}
      spinner={props.spinner ?? (props.part.state.status === "running" && !permission())}
      subagent={props.subagent}
      separateAfter={(id) => id !== undefined && ctx.userMessageIDs().has(id)}
      onMouseOver={() => clickable() && setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={() => {
        if (renderer.getSelection()?.getSelectedText()) return
        if (failed()) {
          setErrorExpanded((value) => !value)
          return
        }
        props.onClick?.()
      }}
    >
      {props.children}
    </InlineToolRow>
  )
}

export function InlineToolRow(props: {
  id?: string
  icon: string
  iconColor?: RGBA
  color?: RGBA
  errorColor?: RGBA
  failed?: boolean
  denied?: boolean
  /** the user stopped the call; it may not have its input yet, so it can be neither complete nor failed */
  stopped?: boolean
  error?: string
  /** one plain line shown under a failed row while the full error is closed */
  errorBrief?: string
  errorExpanded?: boolean
  complete: unknown
  pending: string
  failure?: string
  spinner?: boolean
  subagent?: boolean
  children: JSX.Element
  separateAfter?: (id: string | undefined) => boolean
  onMouseOver?: () => void
  onMouseOut?: () => void
  onMouseUp?: () => void
}) {
  return (
    <box
      id={props.id}
      paddingLeft={3}
      onMouseOver={props.onMouseOver}
      onMouseOut={props.onMouseOut}
      onMouseUp={props.onMouseUp}
      ref={(el: BoxRenderable) => {
        setPreLayoutSiblingMargin(el, (previous) => {
          const previousInline = previous?.id.startsWith("tool-inline-") ?? false
          const previousSubagent = previous?.id.startsWith("tool-inline-subagent-") ?? false
          return previous?.id.startsWith("text-") ||
            previous?.id.startsWith("tool-block-") ||
            previous?.id.startsWith("assistant-error-") ||
            previous?.id.startsWith("assistant-summary-") ||
            (previousInline && previousSubagent !== Boolean(props.subagent)) ||
            props.separateAfter?.(previous?.id)
            ? 1
            : 0
        })
      }}
    >
      <Switch>
        <Match when={props.spinner}>
          <Spinner color={props.color} children={props.children} />
        </Match>
        <Match when={true}>
          <Show
            fallback={
              // The model is still writing this call: the tide, then what it is about to do.
              <Spinner color={props.color}>{props.pending}</Spinner>
            }
            when={props.complete || props.failed || props.stopped}
          >
            <box flexDirection="row">
              {/* 15 Dec design: plain-word rows carry no glyph and start on the reply's column. */}
              <Show when={props.icon}>
                <text
                  width={INLINE_TOOL_ICON_WIDTH}
                  fg={props.failed ? props.errorColor : (props.iconColor ?? props.color)}
                  attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
                >
                  {props.icon}
                </text>
              </Show>
              <text
                flexGrow={1}
                fg={props.failed ? props.errorColor : props.color}
                attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
              >
                {props.stopped && !props.complete
                  ? props.pending
                  : props.failed && !props.complete
                    ? (props.failure ?? props.children)
                    : props.children}
                {props.stopped ? ": stopped" : ""}
              </text>
            </box>
          </Show>
        </Match>
      </Switch>
      {/* A failed call always says so under its row; a click opens the full error. */}
      <Show when={props.failed && (props.errorExpanded || props.errorBrief)}>
        <box paddingLeft={props.icon ? INLINE_TOOL_ICON_WIDTH : 0}>
          <text fg={props.errorColor}>{props.errorExpanded ? props.error : props.errorBrief}</text>
        </box>
      </Show>
    </box>
  )
}

function BlockTool(props: {
  title: string
  children: JSX.Element
  onClick?: () => void
  part?: ToolPart
  spinner?: boolean
}) {
  const { theme } = useTheme()
  const renderer = useRenderer()
  const [hover, setHover] = createSignal(false)
  const error = createMemo(() => (props.part?.state.status === "error" ? props.part.state.error : undefined))
  // Header on the inline-tool column, body hanging off a hairline right under the header's
  // glyph. No panel slab: the gutter alone groups the output with the call that made it.
  return (
    <box
      id={props.part ? `tool-block-${props.part.messageID}-${props.part.id}` : undefined}
      marginTop={1}
      flexShrink={0}
      onMouseOver={() => props.onClick && setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={() => {
        if (renderer.getSelection()?.getSelectedText()) return
        props.onClick?.()
      }}
    >
      <box paddingLeft={3}>
        <Show when={props.spinner} fallback={<text fg={hover() ? theme.text : theme.textMuted}>{props.title}</text>}>
          <Spinner color={theme.text}>{props.title}</Spinner>
        </Show>
      </box>
      <box
        marginLeft={3}
        border={["left"]}
        customBorderChars={HairlineGutter}
        borderColor={hover() ? theme.border : theme.borderSubtle}
        paddingLeft={1}
        gap={1}
      >
        {props.children}
        <Show when={error()}>
          <text fg={theme.error}>{error()}</text>
        </Show>
      </box>
    </box>
  )
}

function Shell(props: ToolProps) {
  const { theme } = useTheme()
  const pathFormatter = usePathFormatter()
  const ctx = use()
  const isRunning = createMemo(() => props.part.state.status === "running")
  const output = createMemo(() => stripAnsi(stringValue(props.metadata.output)?.trim() ?? ""))
  const [expanded, setExpanded] = createSignal(false)
  const maxLines = 10
  const maxChars = createMemo(() => maxLines * Math.max(20, ctx.width - 6))
  const collapsed = createMemo(() => collapseToolOutput(output(), maxLines, maxChars()))

  // Shell output is FOLDED BY DEFAULT (a session of df/free/uptime calls used to render every
  // byte inline and buried the actual conversation). Trivial one-liners that already fit the
  // width stay visible — folding "OK" behind a click is friction, not polish. Everything else
  // shows a compact "N lines" affordance and opens on click, closes on the next one.
  const lineCount = createMemo(() => (output() ? output().split("\n").length : 0))
  const trivial = createMemo(() => lineCount() === 1 && output().length <= Math.max(20, ctx.width - 8))
  const foldable = createMemo(() => lineCount() > 0 && !trivial())
  const limited = createMemo(() => {
    if (!expanded()) return output()
    return collapsed().overflow ? collapsed().output : output()
  })
  const summary = createMemo(() => {
    const n = lineCount()
    const label = n === 1 ? "1 line" : `${n} lines`
    if (!expanded()) return `▸ ${label}`
    return collapsed().overflow ? `▾ ${label} · showing first ${maxLines}` : `▾ ${label}`
  })

  const workdirDisplay = createMemo(() => {
    const workdir = stringValue(props.input.workdir)
    if (!workdir || workdir === ".") return undefined
    return pathFormatter.format(workdir)
  })

  // "ran pytest -q" (15 Dec design); a command too long for the title is shown whole in the body.
  const row = createMemo(() => shellRow(stringValue(props.input.command), workdirDisplay()))

  return (
    <Switch>
      <Match when={stringValue(props.metadata.output) !== undefined}>
        <BlockTool
          title={row().title}
          part={props.part}
          spinner={isRunning()}
          onClick={foldable() ? () => setExpanded((prev) => !prev) : undefined}
        >
          <box>
            <Show when={row().repeat}>
              <text fg={theme.text}>{stringValue(props.input.command)}</text>
            </Show>
            <Show when={output() && (trivial() || expanded())}>
              <text fg={theme.textMuted}>{limited()}</text>
            </Show>
            <Show when={foldable()}>
              <text fg={theme.textMuted}>{summary()}</text>
            </Show>
          </box>
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool icon="" pending="Writing a command" complete={stringValue(props.input.command)} part={props.part}>
          {shellPending(stringValue(props.input.command), ctx.width - 8)}
        </InlineTool>
      </Match>
    </Switch>
  )
}

function Write(props: ToolProps) {
  const { theme, syntax } = useTheme()
  const pathFormatter = usePathFormatter()
  const code = createMemo(() => {
    return stringValue(props.input.content) ?? ""
  })

  return (
    <Switch>
      <Match when={props.metadata.diagnostics !== undefined}>
        <BlockTool title={"wrote " + pathFormatter.format(stringValue(props.input.filePath))} part={props.part}>
          <line_number fg={theme.textMuted} minWidth={3} paddingRight={1}>
            <code
              conceal={false}
              fg={theme.text}
              filetype={filetype(stringValue(props.input.filePath))}
              syntaxStyle={syntax()}
              content={code()}
            />
          </line_number>
          <Diagnostics diagnostics={props.metadata.diagnostics} filePath={stringValue(props.input.filePath) ?? ""} />
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool icon="" pending="Preparing a file" complete={stringValue(props.input.filePath)} part={props.part}>
          write {pathFormatter.format(stringValue(props.input.filePath))}
        </InlineTool>
      </Match>
    </Switch>
  )
}

function Glob(props: ToolProps) {
  const pathFormatter = usePathFormatter()
  return (
    <InlineTool icon="" pending="Finding files" complete={stringValue(props.input.pattern)} part={props.part}>
      searched "{stringValue(props.input.pattern)}"{" "}
      <Show when={stringValue(props.input.path)}>in {pathFormatter.format(stringValue(props.input.path))} </Show>
      <Show when={numberValue(props.metadata.count)}>
        ({numberValue(props.metadata.count)} {numberValue(props.metadata.count) === 1 ? "match" : "matches"})
      </Show>
    </InlineTool>
  )
}

function Read(props: ToolProps) {
  const { theme } = useTheme()
  const pathFormatter = usePathFormatter()
  const isRunning = createMemo(() => props.part.state.status === "running")
  const loaded = createMemo(() => {
    if (props.part.state.status !== "completed") return []
    if (props.part.state.time.compacted) return []
    const value = props.metadata.loaded
    if (!value || !Array.isArray(value)) return []
    return value.filter((p): p is string => typeof p === "string")
  })
  return (
    <>
      <InlineTool
        icon=""
        pending="Reading a file"
        complete={stringValue(props.input.filePath)}
        spinner={isRunning()}
        part={props.part}
      >
        read {pathFormatter.format(stringValue(props.input.filePath))} {input(props.input, ["filePath"])}
      </InlineTool>
      <For each={loaded()}>
        {(filepath, index) => (
          <box id={`tool-inline-loaded-${props.part.messageID}-${props.part.id}-${index()}`} paddingLeft={3}>
            <text paddingLeft={3} fg={theme.textMuted}>
              ↳ loaded {pathFormatter.format(filepath)}
            </text>
          </box>
        )}
      </For>
    </>
  )
}

function Grep(props: ToolProps) {
  const pathFormatter = usePathFormatter()
  return (
    <InlineTool icon="" pending="Searching the code" complete={stringValue(props.input.pattern)} part={props.part}>
      searched "{stringValue(props.input.pattern)}"{" "}
      <Show when={stringValue(props.input.path)}>in {pathFormatter.format(stringValue(props.input.path))} </Show>
      <Show when={numberValue(props.metadata.matches)}>
        ({numberValue(props.metadata.matches)} {numberValue(props.metadata.matches) === 1 ? "match" : "matches"})
      </Show>
    </InlineTool>
  )
}

function WebFetch(props: ToolProps) {
  return (
    <InlineTool icon="" pending="Fetching a page" complete={stringValue(props.input.url)} part={props.part}>
      fetched {fetchedHost(stringValue(props.input.url))}
    </InlineTool>
  )
}

function WebSearch(props: ToolProps) {
  return (
    <InlineTool icon="" pending="Searching the web" complete={stringValue(props.input.query)} part={props.part}>
      searched the web for "{stringValue(props.input.query)}"{" "}
      <Show when={numberValue(props.metadata.numResults)}>({numberValue(props.metadata.numResults)} results)</Show>
    </InlineTool>
  )
}

function Task(props: ToolProps) {
  const { theme } = useTheme()
  const { navigate } = useRoute()
  const sync = useSync()
  const dialog = useDialog()

  const sessionID = createMemo(() => stringValue(props.metadata.sessionId))
  // The child session's messages normally arrive live with the parent's events. When the row
  // is shown for a session that ran earlier (or the id only becomes known once the call
  // starts running), load them once so the row can count the steps.
  createEffect(
    on(sessionID, (id) => {
      if (id && !sync.data.message[id]?.length) void sync.session.sync(id)
    }),
  )
  const messages = createMemo(() => sync.data.message[sessionID() ?? ""] ?? [])
  const progress = createMemo(() => subagentProgress(messages().flatMap((message) => sync.data.part[message.id] ?? [])))

  const status = createMemo(() => sync.data.session_status[sessionID() ?? ""])
  const background = createMemo(() => props.metadata.background === true)
  const writing = createMemo(() => props.part.state.status === "pending")
  const isRunning = createMemo(() => {
    const value = status()
    return props.part.state.status === "running" || (background() && value !== undefined && value.type !== "idle")
  })
  const retry = createMemo(() => {
    const value = status()
    if (value?.type !== "retry") return
    return value
  })

  const duration = createMemo(() => {
    const first = messages().find((x) => x.role === "user")?.time.created
    const assistant = messages().findLast((x) => x.role === "assistant")?.time.completed
    if (!first || !assistant) return 0
    const sid = sessionID()
    const waited = sid ? sync.waitMsBetween(sid, first, assistant) : 0
    return Math.max(0, assistant - first - waited)
  })

  const title = createMemo(() =>
    formatSubagentTitle(
      subagentLabel(stringValue(props.input.subagent_type)),
      stringValue(props.input.description) ?? "",
      background(),
    ),
  )

  // One line under the title that says where the subagent is: writing its brief, its newest
  // action and step count while it works, then how much it did and how long it took.
  const detail = createMemo(() => {
    const retrying = retry()
    if (isRunning() && retrying) return formatSubagentRetry(retrying.attempt, Locale.truncate(retrying.message, 80))
    if (writing()) return "Writing the brief"
    if (isRunning()) {
      const { steps, action } = progress()
      if (background() && props.part.state.status !== "running")
        return ["Running in the background", steps > 0 ? formatSteps(steps) : undefined].filter(Boolean).join(" · ")
      if (steps === 0 && !action) return "Starting"
      return [action, steps > 0 ? formatSteps(steps) : undefined].filter(Boolean).join(" · ")
    }
    if (props.part.state.status === "completed")
      return formatCompletedSubagentDetail(progress().steps, formatTook(duration()))
    return undefined
  })

  return (
    <InlineTool
      icon={props.part.state.status === "completed" ? "✓" : "│"}
      iconColor={props.part.state.status === "completed" ? tint(theme.textMuted, theme.success, 0.55) : undefined}
      subagent={true}
      color={retry() ? theme.error : undefined}
      spinner={isRunning() || writing()}
      complete={true}
      pending="Delegating to a subagent"
      failure={`${title()} · failed`}
      part={props.part}
      onClick={() => {
        if (sessionID()) {
          navigate({ type: "session", sessionID: sessionID()! })
        }
        const status = retry()
        if (status) void DialogAlert.show(dialog, "Retry error", status.message)
      }}
    >
      {title()}
      <Show when={detail()}>
        {"\n"}
        <span style={{ fg: retry() ? theme.error : theme.textMuted }}>↳ {detail()}</span>
      </Show>
    </InlineTool>
  )
}

// The subagent's name only when it tells the user something: the general-purpose agent is
// an implementation detail, so its tasks read as "Task".
export function subagentLabel(agent: string | undefined) {
  if (!agent || agent === "general") return "Task"
  return Locale.titlecase(agent)
}

export function formatSubagentTitle(agent: string, description: string, background: boolean) {
  const base = description ? `${agent} · ${description}` : agent
  return background ? `${base} (background)` : base
}

export function formatSubagentRetry(attempt: number, message: string) {
  return `Retrying (attempt ${attempt}) · ${message}`
}

export function formatCompletedSubagentDetail(steps: number, duration: string) {
  if (steps === 0) return duration
  return `${formatSteps(steps)} · ${duration}`
}

function Edit(props: ToolProps) {
  const ctx = use()
  const { theme, syntax } = useTheme()
  const pathFormatter = usePathFormatter()

  const view = createMemo(() => {
    const diffStyle = ctx.tui.diff_style
    if (diffStyle === "stacked") return "unified"
    // Default to "auto" behavior
    return ctx.width > 120 ? "split" : "unified"
  })

  const ft = createMemo(() => filetype(stringValue(props.input.filePath)))

  const diffContent = createMemo(() => stringValue(props.metadata.diff) ?? "")

  return (
    <Switch>
      <Match when={stringValue(props.metadata.diff) !== undefined}>
        <BlockTool title={"edited " + pathFormatter.format(stringValue(props.input.filePath))} part={props.part}>
          <box paddingLeft={1}>
            <diff
              diff={diffContent()}
              view={view()}
              filetype={ft()}
              syntaxStyle={syntax()}
              showLineNumbers={true}
              width="100%"
              wrapMode={ctx.diffWrapMode()}
              fg={theme.text}
              addedBg={theme.diffAddedBg}
              removedBg={theme.diffRemovedBg}
              contextBg={theme.diffContextBg}
              addedSignColor={theme.diffHighlightAdded}
              removedSignColor={theme.diffHighlightRemoved}
              lineNumberFg={theme.diffLineNumber}
              lineNumberBg={theme.diffContextBg}
              addedLineNumberBg={theme.diffAddedLineNumberBg}
              removedLineNumberBg={theme.diffRemovedLineNumberBg}
            />
          </box>
          <Diagnostics diagnostics={props.metadata.diagnostics} filePath={stringValue(props.input.filePath) ?? ""} />
        </BlockTool>
      </Match>
      <Match when={true}>
        {/* An inline row stands for a change not made yet (being written, waiting on approval, or turned down). */}
        <InlineTool icon="" pending="Preparing an edit" complete={stringValue(props.input.filePath)} part={props.part}>
          edit {pathFormatter.format(stringValue(props.input.filePath))} {input({ replaceAll: props.input.replaceAll })}
        </InlineTool>
      </Match>
    </Switch>
  )
}

function ApplyPatch(props: ToolProps) {
  const ctx = use()
  const { theme, syntax } = useTheme()
  const pathFormatter = usePathFormatter()

  const files = createMemo(() => parseApplyPatchFiles(props.metadata.files))

  const view = createMemo(() => {
    const diffStyle = ctx.tui.diff_style
    if (diffStyle === "stacked") return "unified"
    return ctx.width > 120 ? "split" : "unified"
  })

  function Diff(p: { diff: string; filePath: string }) {
    return (
      <box paddingLeft={1}>
        <diff
          diff={p.diff}
          view={view()}
          filetype={filetype(p.filePath)}
          syntaxStyle={syntax()}
          showLineNumbers={true}
          width="100%"
          wrapMode={ctx.diffWrapMode()}
          fg={theme.text}
          addedBg={theme.diffAddedBg}
          removedBg={theme.diffRemovedBg}
          contextBg={theme.diffContextBg}
          addedSignColor={theme.diffHighlightAdded}
          removedSignColor={theme.diffHighlightRemoved}
          lineNumberFg={theme.diffLineNumber}
          lineNumberBg={theme.diffContextBg}
          addedLineNumberBg={theme.diffAddedLineNumberBg}
          removedLineNumberBg={theme.diffRemovedLineNumberBg}
        />
      </box>
    )
  }

  function title(file: { type: string; relativePath: string; filePath: string; deletions: number }) {
    if (file.type === "delete") return "deleted " + file.relativePath
    if (file.type === "add") return "created " + file.relativePath
    if (file.type === "move") return "moved " + pathFormatter.format(file.filePath) + " → " + file.relativePath
    return "patched " + file.relativePath
  }

  return (
    <Switch>
      <Match when={files().length > 0}>
        <For each={files()}>
          {(file) => (
            <BlockTool title={title(file)} part={props.part}>
              <Show
                when={file.type !== "delete"}
                fallback={
                  <text fg={theme.diffRemoved}>
                    -{file.deletions} line{file.deletions !== 1 ? "s" : ""}
                  </text>
                }
              >
                <Diff diff={file.patch} filePath={file.filePath} />
                <Diagnostics diagnostics={props.metadata.diagnostics} filePath={file.movePath ?? file.filePath} />
              </Show>
            </BlockTool>
          )}
        </For>
      </Match>
      <Match when={true}>
        <InlineTool icon="" pending="Preparing a patch" failure="Patch failed" complete={false} part={props.part}>
          patch
        </InlineTool>
      </Match>
    </Switch>
  )
}

function TodoWrite(props: ToolProps) {
  const ctx = use()
  const todos = createMemo(() => parseTodos(props.input.todos))
  // 18 Dec: only the newest plan shows its checklist; an earlier one is one line unless activity is expanded.
  const shown = createMemo(() => ctx.lastPlanID() === props.part.id || ctx.activityOpen())
  return (
    <Switch>
      <Match when={parseTodos(props.metadata.todos).length && !shown()}>
        <InlineTool icon="" pending="Updating the plan" complete={true} part={props.part}>
          updated the plan
        </InlineTool>
      </Match>
      <Match when={parseTodos(props.metadata.todos).length}>
        <BlockTool title="updated the plan" part={props.part}>
          <box>
            <For each={todos()}>{(todo) => <TodoItem status={todo.status} content={todo.content} />}</For>
          </box>
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool icon="" pending="Updating the plan" failure="Todo update failed" complete={false} part={props.part}>
          updating the plan
        </InlineTool>
      </Match>
    </Switch>
  )
}

function Question(props: ToolProps) {
  const { theme } = useTheme()
  const questions = createMemo(() => parseQuestions(props.input.questions))
  const answers = createMemo(() => parseQuestionAnswers(props.metadata.answers))
  const count = createMemo(() => questions().length)

  function format(answer?: ReadonlyArray<string>) {
    if (!answer?.length) return "(no answer)"
    return answer.join(", ")
  }

  return (
    <Switch>
      <Match when={answers()}>
        <BlockTool title="asked you" part={props.part}>
          <box gap={1}>
            <For each={questions()}>
              {(q, i) => (
                <box flexDirection="column">
                  <text fg={theme.textMuted}>{q.question}</text>
                  <text fg={theme.text}>{format(answers()?.[i()])}</text>
                </box>
              )}
            </For>
          </box>
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool icon="" pending="Asking a question" complete={count()} part={props.part}>
          asked {count()} question{count() !== 1 ? "s" : ""}
        </InlineTool>
      </Match>
    </Switch>
  )
}

function Skill(props: ToolProps) {
  return (
    <InlineTool icon="" pending="Loading a skill" complete={stringValue(props.input.name)} part={props.part}>
      loaded skill "{stringValue(props.input.name)}"
    </InlineTool>
  )
}

function Diagnostics(props: { diagnostics: unknown; filePath: string }) {
  const { theme } = useTheme()
  const terminalEnvironment = useTuiTerminalEnvironment()
  const errors = createMemo(() => {
    const normalized = normalizePath(
      typeof props.filePath === "string" ? props.filePath : "",
      terminalEnvironment.platform,
    )
    return parseDiagnostics(props.diagnostics, normalized)
  })

  return (
    <Show when={errors().length}>
      <box>
        <For each={errors()}>
          {(diagnostic) => (
            <text fg={theme.error}>
              Error [{diagnostic.range.start.line + 1}:{diagnostic.range.start.character + 1}] {diagnostic.message}
            </text>
          )}
        </For>
      </box>
    </Show>
  )
}

function input(input: Record<string, unknown>, omit?: string[]): string {
  const primitives = Object.entries(input).filter(([key, value]) => {
    if (omit?.includes(key)) return false
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
  })
  if (primitives.length === 0) return ""
  return `[${primitives.map(([key, value]) => `${key}=${value}`).join(", ")}]`
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

const toolDisplays = new Set([
  "bash",
  "glob",
  "read",
  "grep",
  "webfetch",
  "websearch",
  "write",
  "edit",
  "task",
  "apply_patch",
  "todowrite",
  "question",
  "skill",
  // 15 Dec: without this entry memory calls fell through to the raw generic row ("→ memory [action=remember, ...]")
  "memory",
  "invalid",
])

export function toolDisplay(tool: string) {
  return toolDisplays.has(tool) ? tool : "generic"
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return
  return value as Record<string, unknown>
}

export function parseApplyPatchFiles(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const file = recordValue(item)
    if (!file) return []
    const type = stringValue(file.type)
    const relativePath = stringValue(file.relativePath)
    const filePath = stringValue(file.filePath)
    const patch = stringValue(file.patch)
    const deletions = numberValue(file.deletions)
    if (!type || !relativePath || !filePath || patch === undefined || deletions === undefined) return []
    return [{ type, relativePath, filePath, patch, deletions, movePath: stringValue(file.movePath) }]
  })
}

export function parseTodos(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const todo = recordValue(item)
    const status = stringValue(todo?.status)
    const content = stringValue(todo?.content)
    return status && content ? [{ status, content }] : []
  })
}

export function parseQuestions(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const question = stringValue(recordValue(item)?.question)
    return question ? [{ question }] : []
  })
}

export function parseQuestionAnswers(value: unknown) {
  if (!Array.isArray(value)) return
  return value.map((answer) =>
    Array.isArray(answer) ? answer.filter((item): item is string => typeof item === "string") : [],
  )
}

export function parseDiagnostics(value: unknown, filePath: string) {
  const diagnostics = recordValue(value)?.[filePath]
  if (!Array.isArray(diagnostics)) return []
  return diagnostics
    .flatMap((item) => {
      const diagnostic = recordValue(item)
      const start = recordValue(recordValue(diagnostic?.range)?.start)
      const line = numberValue(start?.line)
      const character = numberValue(start?.character)
      const message = stringValue(diagnostic?.message)
      if (diagnostic?.severity !== 1 || line === undefined || character === undefined || !message) return []
      return [{ range: { start: { line, character } }, message }]
    })
    .slice(0, 3)
}
