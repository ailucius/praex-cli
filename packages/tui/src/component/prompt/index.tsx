import {
  BoxRenderable,
  RGBA,
  TextareaRenderable,
  MouseEvent,
  PasteEvent,
  decodePasteBytes,
  type KeyEvent,
  type Renderable,
} from "@opentui/core"
import { usePraex } from "../use-praex"
import { usePraexAccount } from "../../context/praex-account"
import { LOW_ALLOWANCE, leftText } from "../../util/praex-account"
import type { CommandContext } from "@opentui/keymap"
import { createEffect, createMemo, onMount, createSignal, onCleanup, on, For, Show, Switch, Match } from "solid-js"
import "opentui-spinner/solid"
import path from "path"
import { fileURLToPath } from "url"
import { useLocal } from "../../context/local"
import { Flag } from "@opencode-ai/core/flag/flag"
import { tint, useTheme } from "../../context/theme"
import { EmptyBorder, SplitBorder } from "../../ui/border"
import { useTuiPaths, useTuiTerminalEnvironment } from "../../context/runtime"
import { useClipboard } from "../../context/clipboard"
import { Spinner } from "../spinner"
import { useSDK } from "../../context/sdk"
import { useRoute } from "../../context/route"
import { useProject } from "../../context/project"
import { useSync } from "../../context/sync"
import { useEvent } from "../../context/event"
import { editorSelectionKey, useEditorContext, type EditorSelection } from "../../context/editor"
import { normalizePromptContent, openEditor } from "../../editor"
import { useExit } from "../../context/exit"
import { promptOffsetWidth } from "../../prompt/display"
import { createStore, produce, unwrap } from "solid-js/store"
import { usePromptHistory, type PromptInfo } from "../../prompt/history"
import { computePromptTraits } from "../../prompt/traits"
import { expandPastedTextPlaceholders, expandTrackedPastedText } from "../../prompt/part"
import { usePromptStash } from "../../prompt/stash"
import { DialogStash } from "../dialog-stash"
import { DialogHelp } from "../../ui/dialog-help"
import { type AutocompleteRef, Autocomplete } from "./autocomplete"
import { useRenderer, useTerminalDimensions, type JSX } from "@opentui/solid"
import type { AssistantMessage, FilePart, UserMessage } from "@opencode-ai/sdk/v2"
import { Locale } from "../../util/locale"
import { contextUsage } from "../../util/context-usage"
import { modeLabel } from "../../util/mode-cycle"
import { errorMessage } from "../../util/error"
import { useDialog } from "../../ui/dialog"
import { DialogProvider as DialogProviderConnect } from "../dialog-provider"
import { useToast } from "../../ui/toast"
import { useKV } from "../../context/kv"
import { createFadeIn } from "../../util/signal"
import { DialogSkill } from "../dialog-skill"
import { DialogWorkspaceUnavailable } from "../dialog-workspace-unavailable"
import { useArgs } from "../../context/args"
import {
  OPENCODE_BASE_MODE,
  useBindings,
  useCommandShortcut,
  useCommandSlashes,
  useLeaderActive,
  useOpencodeKeymap,
} from "../../keymap"
import { useTuiConfig } from "../../config"
import { isDefaultTitle } from "../../util/session"
import { installedUpdate } from "../../context/status-items"
import { FooterItems, useRegisteredFooterItems, WorkingLine, type FooterItem } from "./status"
import { sessionsNeedingYou } from "../../util/session-board"
import { usePromptWorkspace } from "./workspace"
import { usePromptMove } from "./move"
import { readLocalAttachment } from "./local-attachment"
import { joinPrompts, promptFromMessageParts, queuedMessageIDs } from "../../util/queue"

export type PromptProps = {
  sessionID?: string
  visible?: boolean
  disabled?: boolean
  onSubmit?: () => void
  ref?: (ref: PromptRef | undefined) => void
  hint?: JSX.Element
  right?: JSX.Element
  showPlaceholder?: boolean
  /** the screen's header already shows the status line (model, folder, approval mode) */
  statusInHeader?: boolean
  placeholders?: {
    normal?: string[]
    shell?: string[]
  }
}

function pastedFilepath(value: string, platform: string) {
  const raw = value.replace(/^['"]+|['"]+$/g, "")
  if (raw.startsWith("file://")) {
    try {
      return fileURLToPath(raw)
    } catch {}
  }
  if (platform === "win32") return raw
  return raw.replace(/\\(.)/g, "$1")
}

export type PromptRef = {
  focused: boolean
  current: PromptInfo
  set(prompt: PromptInfo): void
  reset(): void
  blur(): void
  focus(): void
  submit(): void
}

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

const DRAFT_RETENTION_MIN_CHARS = 20

function randomIndex(count: number) {
  if (count <= 0) return 0
  return Math.floor(Math.random() * count)
}

// Footer and working-line copy uses the short spelling people type: "esc", not "escape".
function shortKey(value: string) {
  return value.replace(/\bescape\b/g, "esc")
}

function fadeColor(color: RGBA, alpha: number) {
  return RGBA.fromValues(color.r, color.g, color.b, color.a * alpha)
}

function hasEditorRangeSelection(selection: EditorSelection["ranges"][number]) {
  return (
    selection.selection.start.line !== selection.selection.end.line ||
    selection.selection.start.character !== selection.selection.end.character
  )
}

function getEditorRangeLabel(selection: EditorSelection["ranges"][number]) {
  if (!hasEditorRangeSelection(selection)) return
  if (selection.selection.start.line === selection.selection.end.line) return `#${selection.selection.start.line}`
  return `#${selection.selection.start.line}-${selection.selection.end.line}`
}

function formatEditorContext(selection: EditorSelection) {
  const selected = selection.ranges.filter(hasEditorRangeSelection)
  if (selected.length === 0)
    return `<system-reminder>Note: The user opened the file "${selection.filePath}". This may or may not be relevant to the current task.</system-reminder>\n`

  const ranges = selected.map((range, index) => {
    const prefix = selected.length > 1 ? `Selection ${index + 1}: ` : ""
    return `Note: The user selected ${prefix}${getEditorRangeLabel(range)} from "${selection.filePath}". \`\`\`${range.text}\`\`\`\n\n`
  })

  return `<system-reminder>${ranges.join("\n")} This may or may not be relevant to the current task.</system-reminder>\n`
}

let stashed: { prompt: PromptInfo; cursor: number; mode?: "normal" | "shell" } | undefined

export function Prompt(props: PromptProps) {
  let input: TextareaRenderable
  let anchor: BoxRenderable
  const [inputTarget, setInputTarget] = createSignal<TextareaRenderable | undefined>()

  const leader = useLeaderActive()
  const local = useLocal()
  const args = useArgs()
  const paths = useTuiPaths()
  const terminalEnvironment = useTuiTerminalEnvironment()
  const clipboard = useClipboard()
  const sdk = useSDK()
  const editor = useEditorContext()
  const route = useRoute()
  const project = useProject()
  const sync = useSync()
  const tuiConfig = useTuiConfig()
  const dialog = useDialog()
  const toast = useToast()
  const status = createMemo(() => sync.data.session_status?.[props.sessionID ?? ""] ?? { type: "idle" })
  // Messages sent during this turn that no step has read yet; ↑ in an empty composer pulls the
  // newest one back to edit, and interrupting the turn pulls them all back.
  const queued = createMemo(() =>
    props.sessionID && status().type !== "idle"
      ? queuedMessageIDs(sync.data.message[props.sessionID] ?? [], sync.data.part)
      : [],
  )
  const history = usePromptHistory()
  const stash = usePromptStash()
  const keymap = useOpencodeKeymap()
  const commandSlashes = useCommandSlashes()
  const agentShortcut = useCommandShortcut("agent.cycle")
  const paletteShortcut = useCommandShortcut("command.palette.show")
  const modeShortcut = useCommandShortcut("permission.mode.cycle")
  const variantShortcut = useCommandShortcut("variant.cycle")
  const interruptShortcut = useCommandShortcut("session.interrupt")
  const historyShortcut = useCommandShortcut("prompt.history.previous")
  const sessionListShortcut = useCommandShortcut("session.list")
  const historyKey = () => {
    const key = shortKey(historyShortcut())
    return !key || key === "up" ? "↑" : key
  }
  const renderer = useRenderer()
  const exit = useExit()
  const dimensions = useTerminalDimensions()
  const { theme, syntax } = useTheme()
  const kv = useKV()
  const animationsEnabled = createMemo(() => kv.get("animations_enabled", true))
  const list = createMemo(() => props.placeholders?.normal ?? [])
  const shell = createMemo(() => props.placeholders?.shell ?? [])
  const fileContextEnabled = createMemo(() => kv.get("file_context_enabled", true))
  const [dismissedEditorSelectionKey, setDismissedEditorSelectionKey] = createSignal<string>()
  const editorContext = createMemo(() => {
    const selection = fileContextEnabled() ? editor.selection() : undefined
    if (!selection) return
    return editorSelectionKey(selection) === dismissedEditorSelectionKey() ? undefined : selection
  })
  const editorPath = createMemo(() => editorContext()?.filePath)
  const editorSelectionLabel = createMemo(() => {
    const ranges = editorContext()?.ranges
    if (!ranges) return
    const first = ranges.find(hasEditorRangeSelection) ?? ranges[0]
    if (!first) return
    return [getEditorRangeLabel(first), ranges.length > 1 ? `+${ranges.length - 1}` : undefined]
      .filter(Boolean)
      .join(" ")
  })
  const editorFileLabel = createMemo(() => {
    const value = editorPath()
    if (!value) return
    const filename = path.basename(value)
    const file = /^index\.[^./]+$/.test(filename)
      ? [path.basename(path.dirname(value)), filename].filter(Boolean).join("/")
      : filename
    return `${file.split(path.sep).join("/")}${editorSelectionLabel() ?? ""}`
  })
  const editorFileLabelDisplay = createMemo(() => {
    const file = editorFileLabel()
    if (!file) return
    return Locale.truncateMiddle(file, Math.max(12, Math.min(48, Math.floor(dimensions().width / 3))))
  })
  const editorContextLabelState = createMemo(() => editor.labelState())
  const [auto, setAuto] = createSignal<AutocompleteRef>()
  const workspace = usePromptWorkspace(props.sessionID)
  const move = usePromptMove({ projectID: project.project, sessionID: () => props.sessionID })
  const [cursorVersion, setCursorVersion] = createSignal(0)
  // The hosted lineup's display names already carry the tier ("Velox II · free"), so the
  // provider name would only repeat "Praex" after it; other providers keep their label.
  const praex = usePraex()
  const praexAccount = usePraexAccount()
  const currentProviderLabel = createMemo(() =>
    local.model.current()?.providerID === "praex-cloud" ? "" : local.model.parsed().provider,
  )
  const hasRightContent = createMemo(() => Boolean(props.right))

  function promptModelWarning() {
    toast.show({
      variant: "warning",
      message: "Connect a provider to send prompts",
      duration: 3000,
    })
    if (sync.data.provider.length === 0) {
      dialog.replace(() => <DialogProviderConnect />)
    }
  }

  function dismissEditorContext() {
    setDismissedEditorSelectionKey(editorSelectionKey(editorContext()))
    editor.clearSelection()
  }
  const fileStyleId = syntax().getStyleId("extmark.file")!
  const agentStyleId = syntax().getStyleId("extmark.agent")!
  const pasteStyleId = syntax().getStyleId("extmark.paste")!
  let promptPartTypeId = 0
  const event = useEvent()

  event.on("tui.prompt.append", (evt, { workspace }) => {
    if (workspace !== project.workspace.current()) return
    if (!input || input.isDestroyed) return
    input.insertText(evt.properties.text)
    setTimeout(() => {
      // setTimeout is a workaround and needs to be addressed properly
      if (!input || input.isDestroyed) return
      input.getLayoutNode().markDirty()
      input.gotoBufferEnd()
      renderer.requestRender()
    }, 0)
  })

  createEffect(() => {
    if (!input || input.isDestroyed) return
    if (props.disabled) input.cursorColor = theme.backgroundElement
    if (!props.disabled) input.cursorColor = theme.primary
  })

  const lastUserMessage = createMemo(() => {
    if (!props.sessionID) return undefined
    const messages = sync.data.message[props.sessionID]
    if (!messages) return undefined
    return messages.findLast((m): m is UserMessage => m.role === "user")
  })

  const usage = createMemo(() => {
    if (!props.sessionID) return
    const session = sync.session.get(props.sessionID)
    const msg = sync.data.message[props.sessionID] ?? []
    const last = msg.findLast((item): item is AssistantMessage => item.role === "assistant" && item.tokens.output > 0)
    if (!last) return

    const model = sync.data.provider.find((item) => item.id === last.providerID)?.models[last.modelID]
    const usage = contextUsage(
      msg.filter((item): item is AssistantMessage => item.role === "assistant"),
      model?.limit.context,
    )
    if (!usage) return
    const cost = session?.cost ?? 0
    return {
      context: usage.label,
      pct: usage.pct,
      cost: cost > 0 ? money.format(cost) : undefined,
    }
  })

  const [store, setStore] = createStore<{
    prompt: PromptInfo
    mode: "normal" | "shell"
    extmarkToPartIndex: Map<number, number>
    interrupt: number
    placeholder: number
  }>({
    placeholder: randomIndex(list().length),
    prompt: {
      input: "",
      parts: [],
    },
    mode: "normal",
    extmarkToPartIndex: new Map(),
    interrupt: 0,
  })

  // Footer facts, each shown only while true: permission mode, running subagents, queued
  // prompts, MCP trouble, items other features register, and the context meter.
  const registeredItems = useRegisteredFooterItems()
  const footerItems = createMemo<FooterItem[]>(() => {
    const items: FooterItem[] = []
    const wide = dimensions().width >= 110
    // Manual, auto or plan, read from the approval mode and the active agent, so it is true however
    // either was changed. Amber only while tools run without asking; plan mode reads in the text colour.
    const mode = local.mode.current()
    const approval = local.permission.current()
    const key = shortKey(modeShortcut())
    if (!props.statusInHeader)
      items.push({
        id: "mode",
        label: `${modeLabel(mode, approval)}${wide && key ? ` (${key})` : ""}`,
        color: approval === "auto" ? theme.warning : mode === "plan" ? theme.text : undefined,
      })
    const sessionID = props.sessionID
    if (sessionID) {
      const statuses = sync.data.session_status ?? {}
      const running = sync.data.session.filter(
        (item) => item.parentID === sessionID && (statuses[item.id]?.type ?? "idle") !== "idle",
      )
      // Tasks sent to the background (ctrl+b) carry background: true on their task part.
      const background = new Set(
        (sync.data.message[sessionID] ?? []).flatMap((message) =>
          (sync.data.part[message.id] ?? []).flatMap((part) =>
            part.type === "tool" &&
            part.tool === "task" &&
            part.state.status !== "pending" &&
            part.state.metadata?.background === true &&
            typeof part.state.metadata?.sessionId === "string"
              ? [part.state.metadata.sessionId]
              : [],
          ),
        ),
      )
      const behind = running.filter((item) => background.has(item.id)).length
      const agents = running.length - behind
      const plural = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`
      if (agents > 0) items.push({ id: "agents", label: `${plural(agents)} running` })
      if (behind > 0) items.push({ id: "background", label: `${plural(behind)} running in background` })
      if (queued().length > 0) items.push({ id: "queued", label: `${queued().length} queued`, color: theme.text })
    }
    const mcp = Object.values(sync.data.mcp)
    const failed = mcp.filter((item) => item.status === "failed").length
    if (failed > 0) items.push({ id: "mcp", label: `${failed} MCP failed · /status`, color: theme.error })
    // 5 Dec (session board): other sessions waiting on a permission or an answer, and the key that lists them.
    const waiting = sessionsNeedingYou(
      { sessions: sync.data.session, status: {}, permission: sync.data.permission, question: sync.data.question },
      props.sessionID,
    ).length
    if (waiting > 0) {
      const listKey = shortKey(sessionListShortcut())
      items.push({
        id: "needs-you",
        label: `${waiting} ${waiting === 1 ? "session needs" : "sessions need"} you${listKey ? ` (${listKey})` : " (/sessions)"}`,
        color: theme.primary,
      })
    }
    items.push(...registeredItems())
    // 10-22: a quiet note when today's hosted allowance runs low (the model in use is a Praex one)
    const left = praexAccount.account()?.left
    if (local.model.current()?.providerID === "praex-cloud" && left !== undefined && left < LOW_ALLOWANCE)
      items.push({ id: "allowance", label: leftText(left), color: left <= 0 ? theme.warning : undefined })
    const meter = usage()
    if (meter) {
      const high = meter.pct !== undefined && meter.pct >= 70
      items.push({
        id: "context",
        label: [meter.context + (high ? ` (${meter.pct}%)` : ""), meter.cost].filter(Boolean).join(" · "),
        color: high ? theme.warning : undefined,
      })
    }
    return items
  })

  // Contextual keys on the right of the footer: what you can do from here, nothing more.
  const footerHints = createMemo(() => {
    if (store.mode === "shell") return [{ key: "esc", label: "to exit shell mode" }]
    if (status().type !== "idle") {
      if (store.prompt.input.trim()) return [{ key: "enter", label: "to queue" }]
      if (queued().length > 0) return [{ key: historyKey(), label: "to edit queued" }]
      return []
    }
    return [
      { key: shortKey(agentShortcut()), label: "agents" },
      { key: shortKey(paletteShortcut()), label: "commands" },
      { key: "?", label: "help" },
    ].filter((item) => item.key)
  })

  const working = createMemo(() => (props.sessionID && status().type !== "idle" ? props.sessionID : undefined))

  // The update notice shares a row with the working line; on narrow terminals it waits
  // until the turn ends rather than crowding the line out.
  const showUpdate = createMemo(() => (working() && dimensions().width < 120 ? undefined : installedUpdate()))

  const sessionTitle = createMemo(() => {
    if (!props.sessionID) return
    const raw = sync.session.get(props.sessionID)?.title
    if (!raw || isDefaultTitle(raw)) return
    // Generated titles sometimes arrive wrapped in markdown emphasis or quotes.
    const title = raw.replace(/^[\s*_`"'#]+|[\s*_`"']+$/g, "")
    if (!title) return
    return ` ${Locale.truncate(title, Math.max(16, Math.floor(dimensions().width / 3)))} `
  })

  createEffect(
    on(
      () => props.sessionID,
      () => {
        setStore("placeholder", randomIndex(list().length))
      },
      { defer: true },
    ),
  )

  // Initialize agent/model/variant from last user message when session changes
  let syncedSessionID: string | undefined
  createEffect(() => {
    const sessionID = props.sessionID
    const msg = lastUserMessage()

    if (sessionID !== syncedSessionID) {
      if (!sessionID || !msg) return

      syncedSessionID = sessionID

      // Only set agent if it's a primary agent (not a subagent)
      const isPrimaryAgent = local.agent.list().some((x) => x.name === msg.agent)
      if (msg.agent && isPrimaryAgent) {
        // Keep command line --agent if specified.
        if (!args.agent) local.agent.set(msg.agent)
        if (msg.model) {
          local.model.set(msg.model)
          local.model.variant.set(msg.model.variant)
        }
      }
    }
  })

  const promptCommands = createMemo(() =>
    [
      {
        title: "Clear prompt",
        name: "prompt.clear",
        category: "Prompt",
        hidden: true,
        run: () => {
          clearPrompt()
          dialog.clear()
        },
      },
      {
        title: "Submit prompt",
        name: "prompt.submit",
        category: "Prompt",
        hidden: true,
        run: async () => {
          if (!input.focused) return
          const handled = await submit()
          if (!handled) return

          dialog.clear()
        },
      },
      {
        title: "Remove editor context",
        name: "prompt.editor_context.clear",
        category: "Prompt",
        enabled: Boolean(editorContext()),
        run: () => {
          dismissEditorContext()
          dialog.clear()
        },
      },
      {
        title: "Paste",
        name: "prompt.paste",
        category: "Prompt",
        hidden: true,
        run: async (ctx: CommandContext<Renderable, KeyEvent>) => {
          ctx.event.preventDefault()
          ctx.event.stopPropagation()
          const content = await clipboard.read?.()
          if (content?.mime.startsWith("image/")) {
            await pasteAttachment({
              filename: "clipboard",
              mime: content.mime,
              content: content.data,
            })
            return
          }
          if (content?.mime === "text/plain") {
            await pasteInputText(content.data)
          }
        },
      },
      {
        title: "Interrupt session",
        name: "session.interrupt",
        category: "Session",
        hidden: true,
        enabled: status().type !== "idle",
        run: () => {
          if (auto()?.visible) return
          if (!input.focused) return
          // TODO: this should be its own command
          if (store.mode === "shell") {
            setStore("mode", "normal")
            return
          }
          if (!props.sessionID) return

          // Single Esc aborts immediately when the session is actively working (matches Pi & Claude Code).
          const busy = status().type !== "idle"
          if (busy || store.interrupt >= 1) {
            const sessionID = props.sessionID
            setStore("interrupt", 0)
            // Queued messages come back to the composer first, so interrupting never sends them
            // later by surprise or drops them.
            void pullQueued(queued()).then((pulled) => {
              void sdk.client.session.abort({ sessionID })
              if (pulled === 0) return
              toast.show({
                message:
                  pulled === 1
                    ? "Interrupted. Your queued message is back in the prompt to edit or send."
                    : `Interrupted. Your ${pulled} queued messages are back in the prompt to edit or send.`,
                variant: "info",
                duration: 4000,
              })
            })
            dialog.clear()
            return
          }

          setStore("interrupt", store.interrupt + 1)
          setTimeout(() => {
            setStore("interrupt", 0)
          }, 5000)
          dialog.clear()
        },
      },
      {
        title: "Open editor",
        category: "Session",
        name: "prompt.editor",
        slashName: "editor",
        run: async () => {
          dialog.clear()

          // replace summarized text parts with the actual text
          const text = store.prompt.parts
            .filter((p) => p.type === "text")
            .reduce((acc, p) => {
              if (!p.source) return acc
              return acc.replace(p.source.text.value, p.text)
            }, store.prompt.input)

          const nonTextParts = store.prompt.parts.filter((p) => p.type !== "text")

          const value = text
          const content = await openEditor({
            renderer,
            value,
            cwd:
              (project.instance.path().worktree === "/" ? undefined : project.instance.path().worktree) ||
              project.instance.directory() ||
              paths.cwd,
          })
          if (!content) return
          const normalized = normalizePromptContent(content)

          input.setText(normalized)

          // Update positions for nonTextParts based on their location in new content
          // Filter out parts whose virtual text was deleted
          // this handles a case where the user edits the text in the editor
          // such that the virtual text moves around or is deleted
          const updatedNonTextParts = nonTextParts
            .map((part) => {
              let virtualText = ""
              if (part.type === "file" && part.source?.text) {
                virtualText = part.source.text.value
              } else if (part.type === "agent" && part.source) {
                virtualText = part.source.value
              }

              if (!virtualText) return part

              const newStart = normalized.indexOf(virtualText)
              // if the virtual text is deleted, remove the part
              if (newStart === -1) return null

              const newEnd = newStart + virtualText.length

              if (part.type === "file" && part.source?.text) {
                return {
                  ...part,
                  source: {
                    ...part.source,
                    text: {
                      ...part.source.text,
                      start: newStart,
                      end: newEnd,
                    },
                  },
                }
              }

              if (part.type === "agent" && part.source) {
                return {
                  ...part,
                  source: {
                    ...part.source,
                    start: newStart,
                    end: newEnd,
                  },
                }
              }

              return part
            })
            .filter((part) => part !== null)

          setStore("prompt", {
            input: normalized,
            // keep only the non-text parts because the text parts were
            // already expanded inline
            parts: updatedNonTextParts,
          })
          restoreExtmarksFromParts(updatedNonTextParts)
          input.cursorOffset = Bun.stringWidth(normalized)
        },
      },
      {
        title: "Skills",
        name: "prompt.skills",
        category: "Prompt",
        slashName: "skills",
        run: () => {
          dialog.replace(() => (
            <DialogSkill
              onSelect={(skill) => {
                input.setText(`/${skill} `)
                setStore("prompt", {
                  input: `/${skill} `,
                  parts: [],
                })
                input.gotoBufferEnd()
              }}
            />
          ))
        },
      },
      {
        title: "Warp",
        desc: "Change the workspace for the session",
        name: "workspace.set",
        category: "Session",
        enabled: Flag.OPENCODE_EXPERIMENTAL_WORKSPACES,
        slashName: "warp",
        run: () => {
          workspace.open()
        },
      },
      {
        title: "Move session",
        desc: "Move this session to another folder",
        name: "session.move",
        category: "Session",
        slashName: "move",
        run: () => {
          move.open()
        },
      },
    ].map((entry) => ({
      namespace: "palette",
      ...entry,
    })),
  )

  useBindings(() => ({
    commands: promptCommands(),
  }))

  useBindings(() => ({
    mode: OPENCODE_BASE_MODE,
    bindings: tuiConfig.keybinds.gather("prompt.palette", [
      "prompt.submit",
      "prompt.editor",
      "prompt.editor_context.clear",
      "prompt.stash",
      "prompt.stash.pop",
      "prompt.stash.list",
      "session.interrupt",
      "workspace.set",
      "session.move",
    ]),
  }))

  const ref: PromptRef = {
    get focused() {
      return input.focused
    },
    get current() {
      return store.prompt
    },
    focus() {
      input.focus()
    },
    blur() {
      input.blur()
    },
    set(prompt) {
      input.setText(prompt.input)
      setStore("prompt", prompt)
      restoreExtmarksFromParts(prompt.parts)
      input.gotoBufferEnd()
    },
    reset() {
      input.clear()
      input.extmarks.clear()
      setStore("prompt", {
        input: "",
        parts: [],
      })
      setStore("extmarkToPartIndex", new Map())
    },
    submit() {
      void submit()
    },
  }

  onMount(() => {
    const saved = stashed
    stashed = undefined
    if (store.prompt.input) return
    if (saved && saved.prompt.input) {
      input.setText(saved.prompt.input)
      setStore("prompt", saved.prompt)
      setStore("mode", saved.mode ?? "normal")
      restoreExtmarksFromParts(saved.prompt.parts)
      input.cursorOffset = saved.cursor
    }
  })

  onCleanup(() => {
    if (store.prompt.input) {
      stashed = { prompt: unwrap(store.prompt), cursor: input.cursorOffset, mode: store.mode }
    }
    setInputTarget(undefined)
    props.ref?.(undefined)
  })

  createEffect(() => {
    if (!input || input.isDestroyed) return
    if (props.visible === false || dialog.stack.length > 0) {
      if (input.focused) input.blur()
      return
    }

    // Slot/plugin updates can remount the background prompt while a dialog is open.
    // Keep focus with the dialog and let the prompt reclaim it after the dialog closes.
    if (!input.focused) input.focus()
  })

  createEffect(() => {
    if (!input || input.isDestroyed) return
    input.traits = {
      ...input.traits,
      ...computePromptTraits({
        mode: store.mode,
        autocompleteVisible: !!auto()?.visible,
      }),
    }
  })

  function restoreExtmarksFromParts(parts: PromptInfo["parts"]) {
    input.extmarks.clear()
    setStore("extmarkToPartIndex", new Map())

    parts.forEach((part, partIndex) => {
      let start = 0
      let end = 0
      let virtualText = ""
      let styleId: number | undefined

      if (part.type === "file" && part.source?.text) {
        start = part.source.text.start
        end = part.source.text.end
        virtualText = part.source.text.value
        styleId = fileStyleId
      } else if (part.type === "agent" && part.source) {
        start = part.source.start
        end = part.source.end
        virtualText = part.source.value
        styleId = agentStyleId
      } else if (part.type === "text" && part.source?.text) {
        start = part.source.text.start
        end = part.source.text.end
        virtualText = part.source.text.value
        styleId = pasteStyleId
      }

      if (virtualText) {
        const extmarkId = input.extmarks.create({
          start,
          end,
          virtual: true,
          styleId,
          typeId: promptPartTypeId,
        })
        setStore("extmarkToPartIndex", (map: Map<number, number>) => {
          const newMap = new Map(map)
          newMap.set(extmarkId, partIndex)
          return newMap
        })
      }
    })
  }

  function syncExtmarksWithPromptParts() {
    const allExtmarks = input.extmarks.getAllForTypeId(promptPartTypeId)
    setStore(
      produce((draft) => {
        const newMap = new Map<number, number>()
        const newParts: typeof draft.prompt.parts = []

        for (const extmark of allExtmarks) {
          const partIndex = draft.extmarkToPartIndex.get(extmark.id)
          if (partIndex !== undefined) {
            const part = draft.prompt.parts[partIndex]
            if (part) {
              if (part.type === "agent" && part.source) {
                part.source.start = extmark.start
                part.source.end = extmark.end
              } else if (part.type === "file" && part.source?.text) {
                part.source.text.start = extmark.start
                part.source.text.end = extmark.end
              } else if (part.type === "text" && part.source?.text) {
                part.source.text.start = extmark.start
                part.source.text.end = extmark.end
              }
              newMap.set(extmark.id, newParts.length)
              newParts.push(part)
            }
          }
        }

        draft.extmarkToPartIndex = newMap
        draft.prompt.parts = newParts
      }),
    )
  }

  const stashCommands = createMemo(() =>
    [
      {
        title: store.prompt.input ? "Stash prompt" : "Restore stashed prompt",
        name: "prompt.stash",
        category: "Prompt",
        enabled: Boolean(store.prompt.input) || stash.list().length > 0,
        run: () => {
          if (props.disabled || !input || input.isDestroyed) return
          const liveText = input.plainText
          if (liveText !== store.prompt.input) {
            setStore("prompt", "input", liveText)
            syncExtmarksWithPromptParts()
          }
          if (liveText) {
            stash.push({
              input: liveText,
              parts: store.prompt.parts,
              mode: store.mode,
            })
            input.extmarks.clear()
            input.clear()
            setStore("prompt", { input: "", parts: [] })
            setStore("mode", "normal")
            setStore("extmarkToPartIndex", new Map())
            dialog.clear()
            toast.show({
              variant: "info",
              message: "Prompt stashed · ctrl+s to restore",
              duration: 2500,
            })
            return
          }
          const entry = stash.pop()
          if (entry) {
            input.setText(entry.input)
            setStore("prompt", { input: entry.input, parts: entry.parts })
            setStore("mode", entry.mode ?? "normal")
            restoreExtmarksFromParts(entry.parts)
            input.gotoBufferEnd()
            dialog.clear()
            toast.show({
              variant: "info",
              message: "Prompt restored",
              duration: 2500,
            })
          }
        },
      },
      {
        title: "Stash pop",
        name: "prompt.stash.pop",
        category: "Prompt",
        enabled: stash.list().length > 0,
        run: () => {
          const entry = stash.pop()
          if (entry) {
            input.setText(entry.input)
            setStore("prompt", { input: entry.input, parts: entry.parts })
            setStore("mode", entry.mode ?? "normal")
            restoreExtmarksFromParts(entry.parts)
            input.gotoBufferEnd()
          }
          dialog.clear()
        },
      },
      {
        title: "Stash list",
        name: "prompt.stash.list",
        category: "Prompt",
        enabled: stash.list().length > 0,
        run: () => {
          dialog.replace(() => (
            <DialogStash
              onSelect={(entry) => {
                input.setText(entry.input)
                setStore("prompt", { input: entry.input, parts: entry.parts })
                setStore("mode", entry.mode ?? "normal")
                restoreExtmarksFromParts(entry.parts)
                input.gotoBufferEnd()
              }}
            />
          ))
        },
      },
    ].map((entry) => ({
      namespace: "palette",
      ...entry,
    })),
  )

  useBindings(() => ({
    commands: stashCommands(),
  }))

  useBindings(() => {
    return {
      target: inputTarget,
      enabled: inputTarget() !== undefined && !props.disabled,
      bindings: tuiConfig.keybinds.get("prompt.paste"),
    }
  })

  useBindings(() => {
    return {
      target: inputTarget,
      enabled: inputTarget() !== undefined && !props.disabled && store.prompt.input !== "",
      bindings: tuiConfig.keybinds.get("prompt.clear"),
    }
  })

  useBindings(() => {
    return {
      target: inputTarget,
      enabled: (() => {
        cursorVersion()
        return (
          inputTarget() !== undefined &&
          !props.disabled &&
          store.mode === "normal" &&
          !auto()?.visible &&
          input?.visualCursor.offset === 0
        )
      })(),
      bindings: [
        {
          key: "!",
          desc: "Shell mode",
          group: "Prompt",
          cmd: () => {
            setStore("placeholder", randomIndex(shell().length))
            setStore("mode", "shell")
          },
        },
      ],
    }
  })

  // `?` in an empty composer opens /help; with text in it, `?` is typed as usual.
  useBindings(() => {
    return {
      target: inputTarget,
      enabled:
        inputTarget() !== undefined &&
        !props.disabled &&
        dialog.stack.length === 0 &&
        store.mode === "normal" &&
        !auto()?.visible &&
        store.prompt.input === "",
      bindings: [
        {
          key: "?",
          desc: "Help and shortcuts",
          group: "Prompt",
          // Keys that arrive in one burst (fast typing, a slow connection) reach this binding before
          // `enabled` has seen the text typed just before, so the live text is checked again here.
          cmd: () => {
            if (input && !input.isDestroyed && input.plainText !== "") return input.insertText("?")
            dialog.replace(() => <DialogHelp />)
          },
        },
      ],
    }
  })

  useBindings(() => {
    return {
      target: inputTarget,
      enabled: inputTarget() !== undefined && store.mode === "shell",
      bindings: [{ key: "escape", desc: "Exit shell mode", group: "Prompt", cmd: () => setStore("mode", "normal") }],
    }
  })

  useBindings(() => {
    return {
      target: inputTarget,
      enabled: (() => {
        cursorVersion()
        return inputTarget() !== undefined && store.mode === "shell" && input?.visualCursor.offset === 0
      })(),
      bindings: [{ key: "backspace", desc: "Exit shell mode", group: "Prompt", cmd: () => setStore("mode", "normal") }],
    }
  })

  useBindings(() => {
    return {
      target: inputTarget,
      enabled: (() => {
        cursorVersion()
        return inputTarget() !== undefined && !props.disabled && !auto()?.visible && input !== undefined
      })(),
      commands: [
        {
          name: "prompt.history.previous",
          title: "Previous prompt history",
          category: "Prompt",
          run() {
            if (!input.plainText && queued().length > 0) {
              void pullQueued(queued().slice(-1))
              return
            }
            if (input.cursorOffset !== 0) {
              if (input.scrollY + input.visualCursor.visualRow === 0) input.cursorOffset = 0
              return false
            }

            const item = history.move(-1, input.plainText)
            if (!item) return false
            input.setText(item.input)
            setStore("prompt", item)
            setStore("mode", item.mode ?? "normal")
            restoreExtmarksFromParts(item.parts)
            input.cursorOffset = 0
          },
        },
      ],
      bindings: tuiConfig.keybinds.get("prompt.history.previous"),
    }
  })

  useBindings(() => {
    return {
      target: inputTarget,
      enabled: (() => {
        cursorVersion()
        return inputTarget() !== undefined && !props.disabled && !auto()?.visible && input !== undefined
      })(),
      commands: [
        {
          name: "prompt.history.next",
          title: "Next prompt history",
          category: "Prompt",
          run() {
            if (input.cursorOffset !== input.plainText.length) {
              if (
                input.scrollY + input.visualCursor.visualRow ===
                Math.max(0, input.editorView.getTotalVirtualLineCount() - 1)
              )
                input.cursorOffset = input.plainText.length
              return false
            }

            const item = history.move(1, input.plainText)
            if (!item) return false
            input.setText(item.input)
            setStore("prompt", item)
            setStore("mode", item.mode ?? "normal")
            restoreExtmarksFromParts(item.parts)
            input.cursorOffset = input.plainText.length
          },
        },
      ],
      bindings: tuiConfig.keybinds.get("prompt.history.next"),
    }
  })

  // Takes queued messages back from the server and puts their text and attachments in the
  // composer, ahead of anything already typed. A message the turn read in the meantime stays
  // sent. Returns how many came back.
  async function pullQueued(ids: readonly string[]) {
    const sessionID = props.sessionID
    if (!sessionID || ids.length === 0) return 0
    const pulled: PromptInfo[] = []
    for (const messageID of ids) {
      const prompt = promptFromMessageParts(sync.data.part[messageID] ?? [])
      const res = await sdk.client.session.deleteMessage({ sessionID, messageID }).catch(() => undefined)
      if (!res || res.error) continue
      pulled.push(prompt)
    }
    if (pulled.length === 0) {
      toast.show({ message: "Too late to edit: the turn already read that message.", variant: "info", duration: 3000 })
      return 0
    }
    if (!input || input.isDestroyed) return pulled.length
    const draft = store.prompt.input.trim() ? [unwrap(store.prompt)] : []
    ref.set(joinPrompts([...pulled, ...draft]))
    return pulled.length
  }

  let submitting = false
  async function submit() {
    // Prevent overlapping invocations (e.g. a double-pressed Enter, or the
    // input's native onSubmit racing another dispatch). Without this guard,
    // a second call slips past the empty-input check before the first call
    // clears `store.prompt.input`, then awaits its own `session.create` and
    // ultimately reads the now-empty store — sending a phantom empty prompt
    // to a freshly created session.
    if (submitting) return false
    submitting = true
    try {
      return await submitInner()
    } finally {
      submitting = false
    }
  }

  async function submitInner() {
    workspace.clearNotice()

    // IME: double-defer may fire before onContentChange flushes the last
    // composed character (e.g. Korean hangul) to the store, so read
    // plainText directly and sync before any downstream reads.
    if (input && !input.isDestroyed && input.plainText !== store.prompt.input) {
      setStore("prompt", "input", input.plainText)
      syncExtmarksWithPromptParts()
    }
    if (props.disabled) return false
    if (workspace.creating() || move.creating()) return false
    // Fast burst typing (e.g. `/help` + Enter arriving in one packet) can reach submitInner()
    // before autocomplete opens or flushes its filter. Match exact TUI slash commands directly.
    const rawTrimmed = store.prompt.input.trim()
    if (rawTrimmed.startsWith("/") && !/\s/.test(rawTrimmed)) {
      const cmdLower = rawTrimmed.slice(1).toLowerCase()
      const slashMatch = commandSlashes().find((entry) => {
        const name = entry.display.trim().toLowerCase()
        if (name === "/" + cmdLower) return true
        return Boolean(entry.aliases?.some((a) => a.replace(/^\//, "").toLowerCase() === cmdLower))
      })
      if (slashMatch) {
        ref.reset()
        slashMatch.onSelect?.()
        return true
      }
    }
    if (auto()?.visible) return false
    if (!store.prompt.input) return false
    const agent = local.agent.current()
    if (!agent) return false
    const trimmed = store.prompt.input.trim()
    if (trimmed === "exit" || trimmed === "quit" || trimmed === ":q") {
      void exit()
      return true
    }
    const selectedModel = local.model.current()
    if (!selectedModel) {
      void promptModelWarning()
      return false
    }

    const workspaceSession = props.sessionID ? sync.session.get(props.sessionID) : undefined
    const workspaceID = workspaceSession?.workspaceID
    const workspaceStatus = workspaceID ? (project.workspace.status(workspaceID) ?? "error") : undefined
    if (props.sessionID && workspaceID && workspaceStatus !== "connected") {
      dialog.replace(() => (
        <DialogWorkspaceUnavailable
          onRestore={() => {
            workspace.open()
            return false
          }}
        />
      ))
      return false
    }

    const variant = local.model.variant.current()
    let sessionID = props.sessionID
    let finishMoveProgress = false
    if (sessionID == null) {
      const selectedWorkspace = workspace.selection()
      const workspaceID = selectedWorkspace?.type === "existing" ? selectedWorkspace.workspaceID : undefined

      const directory = await move.getDirectory(store.prompt.input)
      if (move.pending() && !directory) return false
      finishMoveProgress = Boolean(move.progress())

      const res = await sdk.client.session.create({
        directory,
        workspace: workspaceID,
        agent: agent.name,
        model: {
          providerID: selectedModel.providerID,
          id: selectedModel.modelID,
          variant,
        },
      })

      if (res.error) {
        if (finishMoveProgress) move.finishSubmit()
        console.log("Creating a session failed:", res.error)

        toast.show({
          message: "Creating a session failed. Open console for more details.",
          variant: "error",
        })

        return true
      }

      sessionID = res.data.id
    }

    // 10-22: the permission mode must be on the session before its message runs (see local.permission.ensure).
    // Fail closed: if it cannot be set, nothing is sent rather than running unasked in manual mode.
    if (!(await local.permission.ensure(sessionID))) {
      if (finishMoveProgress) move.finishSubmit()
      toast.show({ message: "Couldn't turn on approvals for this session. Try again.", variant: "error" })
      return true
    }

    const inputText = expandTrackedPastedText(
      store.prompt.input,
      input.extmarks.getAllForTypeId(promptPartTypeId).flatMap((extmark) => {
        const partIndex = store.extmarkToPartIndex.get(extmark.id)
        const part = partIndex === undefined ? undefined : store.prompt.parts[partIndex]
        if (part?.type !== "text") return []
        return [{ start: extmark.start, end: extmark.end, text: part.text }]
      }),
    )

    // Filter out text parts (pasted content) since they're now expanded inline
    const nonTextParts = store.prompt.parts.filter((part) => part.type !== "text")

    // Capture mode before it gets reset
    const currentMode = store.mode
    const editorSelection = editorContext()
    const editorParts =
      editorSelection && editor.labelState() === "pending"
        ? [
            {
              type: "text" as const,
              text: formatEditorContext(editorSelection),
              synthetic: true,
              metadata: {
                kind: "editor_context",
                source: editorSelection.source ?? "editor",
                filePath: editorSelection.filePath,
                ranges: editorSelection.ranges,
              },
            },
          ]
        : []

    if (store.mode === "shell") {
      move.startSubmit()
      void sdk.client.session.shell({
        sessionID,
        agent: agent.name,
        model: {
          providerID: selectedModel.providerID,
          modelID: selectedModel.modelID,
        },
        command: inputText,
      })
      setStore("mode", "normal")
    } else if (
      inputText.startsWith("/") &&
      sync.data.command.some((x) => x.name === inputText.split("\n")[0].split(" ")[0].slice(1))
    ) {
      move.startSubmit()
      // Parse command from first line, preserve multi-line content in arguments
      const firstLineEnd = inputText.indexOf("\n")
      const firstLine = firstLineEnd === -1 ? inputText : inputText.slice(0, firstLineEnd)
      const [command, ...firstLineArgs] = firstLine.split(" ")
      const restOfInput = firstLineEnd === -1 ? "" : inputText.slice(firstLineEnd + 1)
      const args = firstLineArgs.join(" ") + (restOfInput ? "\n" + restOfInput : "")

      void sdk.client.session.command({
        sessionID,
        command: command.slice(1),
        arguments: args,
        agent: agent.name,
        model: `${selectedModel.providerID}/${selectedModel.modelID}`,
        variant,
        parts: nonTextParts.filter((x) => x.type === "file"),
      })
    } else {
      move.startSubmit()
      sdk.client.session
        .prompt(
          {
            sessionID,
            ...selectedModel,
            agent: agent.name,
            model: selectedModel,
            variant,
            parts: [
              ...editorParts,
              {
                type: "text",
                text: inputText,
              },
              ...nonTextParts,
            ],
          },
          { throwOnError: true },
        )
        .catch((error) => {
          toast.show({
            title: "Failed to send prompt",
            message: errorMessage(error),
            variant: "error",
          })
        })
      if (editorParts.length > 0) editor.markSelectionSent()
    }
    history.append({
      ...store.prompt,
      mode: currentMode,
    })
    input.extmarks.clear()
    setStore("prompt", {
      input: "",
      parts: [],
    })
    setStore("extmarkToPartIndex", new Map())
    props.onSubmit?.()

    // temporary hack to make sure the message is sent
    if (!props.sessionID) {
      if (editorParts.length > 0) editor.preserveSelectionFromNewSession()
      setTimeout(() => {
        route.navigate({
          type: "session",
          sessionID,
        })
      }, 50)
    }
    input.clear()
    if (finishMoveProgress) move.finishSubmit()
    return true
  }

  function pasteText(text: string, virtualText: string) {
    const currentOffset = input.cursorOffset
    const extmarkStart = currentOffset
    const extmarkEnd = extmarkStart + promptOffsetWidth(virtualText)

    input.insertText(virtualText + " ")

    const extmarkId = input.extmarks.create({
      start: extmarkStart,
      end: extmarkEnd,
      virtual: true,
      styleId: pasteStyleId,
      typeId: promptPartTypeId,
    })

    setStore(
      produce((draft) => {
        const partIndex = draft.prompt.parts.length
        draft.prompt.parts.push({
          type: "text" as const,
          text,
          source: {
            text: {
              start: extmarkStart,
              end: extmarkEnd,
              value: virtualText,
            },
          },
        })
        draft.extmarkToPartIndex.set(extmarkId, partIndex)
      }),
    )
  }

  async function pasteInputText(text: string) {
    const normalizedText = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
    const pastedContent = normalizedText.trim()
    const filepath = pastedFilepath(pastedContent, terminalEnvironment.platform)
    const isUrl = /^(https?):\/\//.test(filepath)
    if (!isUrl) {
      const attachment = await readLocalAttachment(filepath)
      const filename = path.basename(filepath)
      if (attachment?.type === "text") {
        pasteText(attachment.content, `[SVG: ${filename ?? "image"}]`)
        return
      }
      if (attachment?.type === "binary") {
        await pasteAttachment({
          filename,
          filepath,
          mime: attachment.mime,
          content: Buffer.from(attachment.content).toString("base64"),
        })
        return
      }
    }

    const lineCount = (pastedContent.match(/\n/g)?.length ?? 0) + 1
    if (
      (lineCount >= 3 || pastedContent.length > 150) &&
      kv.get("paste_summary_enabled", !sync.data.config.experimental?.disable_paste_summary)
    ) {
      pasteText(pastedContent, `[Pasted ~${lineCount} lines]`)
      return
    }

    input.insertText(normalizedText)

    setTimeout(() => {
      if (!input || input.isDestroyed) return
      input.getLayoutNode().markDirty()
      renderer.requestRender()
    }, 0)
  }

  async function pasteAttachment(file: { filename?: string; filepath?: string; content: string; mime: string }) {
    const currentOffset = input.cursorOffset
    const extmarkStart = currentOffset
    const pdf = file.mime === "application/pdf"
    const count = store.prompt.parts.filter((x) => {
      if (x.type !== "file") return false
      if (pdf) return x.mime === "application/pdf"
      return x.mime.startsWith("image/")
    }).length
    const virtualText = pdf ? `[PDF ${count + 1}]` : `[Image ${count + 1}]`
    const extmarkEnd = extmarkStart + virtualText.length
    const textToInsert = virtualText + " "

    input.insertText(textToInsert)

    const extmarkId = input.extmarks.create({
      start: extmarkStart,
      end: extmarkEnd,
      virtual: true,
      styleId: pasteStyleId,
      typeId: promptPartTypeId,
    })

    const part: Omit<FilePart, "id" | "messageID" | "sessionID"> = {
      type: "file" as const,
      mime: file.mime,
      filename: file.filename,
      url: `data:${file.mime};base64,${file.content}`,
      source: {
        type: "file",
        path: file.filepath ?? file.filename ?? "",
        text: {
          start: extmarkStart,
          end: extmarkEnd,
          value: virtualText,
        },
      },
    }
    setStore(
      produce((draft) => {
        const partIndex = draft.prompt.parts.length
        draft.prompt.parts.push(part)
        draft.extmarkToPartIndex.set(extmarkId, partIndex)
      }),
    )
    return
  }

  function clearPrompt() {
    if (store.prompt.input.trim().length >= DRAFT_RETENTION_MIN_CHARS || store.prompt.parts.length > 0) {
      history.append({
        ...store.prompt,
        mode: store.mode,
      })
    }
    input.clear()
    input.extmarks.clear()
    setStore("prompt", {
      input: "",
      parts: [],
    })
    setStore("extmarkToPartIndex", new Map())
  }

  const highlight = createMemo(() => {
    if (leader()) return theme.border
    if (store.mode === "shell") return theme.primary
    const agent = local.agent.current()
    if (!agent) return theme.border
    // 15 Dec design: purple is the one accent, and the prompt bar is one of its places, the same as
    // the ▌ on the user's own messages. Plan and custom agents keep their hue so a mode change shows.
    if (agent.name === "build") return theme.primary
    return local.agent.color(agent.name)
  })

  const showVariant = createMemo(() => local.model.variant.list().length > 0)
  const variantLabel = createMemo(() => local.model.variant.current() ?? "default")

  const agentMetaAlpha = createFadeIn(() => !!local.agent.current(), animationsEnabled)
  const modelMetaAlpha = createFadeIn(() => !!local.agent.current() && store.mode === "normal", animationsEnabled)
  const variantMetaAlpha = createFadeIn(
    () => !!local.agent.current() && store.mode === "normal" && showVariant(),
    animationsEnabled,
  )
  // Rules stay quiet: a light tint of the agent colour over the neutral border, enough to
  // tell Build from Plan without framing the input in a bright box.
  const borderHighlight = createMemo(() => tint(theme.borderSubtle, highlight(), 0.3 * agentMetaAlpha()))

  const placeholderText = createMemo(() => {
    if (props.showPlaceholder === false) return undefined
    if (store.mode === "shell") {
      if (!shell().length) return undefined
      const example = shell()[store.placeholder % shell().length]
      return `Run a shell command, like "${example}"`
    }
    // In a conversation there are no example prompts, so the hint names the two shortcuts.
    if (!list().length) return props.sessionID ? "Reply, or type / for commands and @ for files" : undefined
    return `Try "${list()[store.placeholder % list().length]}"`
  })

  const maxHeight = createMemo(() => tuiConfig.prompt?.max_height ?? Math.max(6, Math.floor(dimensions().height / 3)))
  const moveLabelWidth = createMemo(() => Math.max(12, Math.min(44, dimensions().width - 48)))

  return (
    <>
      <box ref={(r: BoxRenderable) => (anchor = r)} visible={props.visible !== false} width="100%">
        <Show when={working() || showUpdate()}>
          <box
            width="100%"
            flexDirection="row"
            justifyContent="space-between"
            gap={2}
            paddingLeft={1}
            paddingRight={1}
            marginTop={working() ? 1 : 0}
            marginBottom={1}
          >
            <Show when={working()} fallback={<box />}>
              {(id) => (
                <WorkingLine
                  sessionID={id()}
                  interrupt={store.interrupt}
                  interruptKey={shortKey(interruptShortcut()) || "esc"}
                />
              )}
            </Show>
            <Show when={showUpdate()}>
              {(version) => (
                <text fg={theme.textMuted} wrapMode="none" flexShrink={0}>
                  Updated to <span style={{ fg: theme.text }}>v{version()}</span> · restart to use it
                </text>
              )}
            </Show>
          </box>
        </Show>
        <box
          width="100%"
          border={["top", "bottom"]}
          borderColor={borderHighlight()}
          title={sessionTitle()}
          titleAlignment="right"
          titleColor={theme.textMuted}
          customBorderChars={{
            topLeft: "╭",
            topRight: "╮",
            bottomLeft: "╰",
            bottomRight: "╯",
            horizontal: "─",
            vertical: "│",
            bottomT: "┴",
            topT: "┬",
            cross: "┼",
            leftT: "├",
            rightT: "┤",
          }}
        >
          <box paddingLeft={1} paddingRight={1} flexShrink={0} flexGrow={1} width="100%">
            <box flexDirection="row" width="100%">
              <text fg={fadeColor(highlight(), agentMetaAlpha())} flexShrink={0} wrapMode="none">
                {store.mode === "shell" ? "! " : "▌ "}
              </text>
              <textarea
                flexGrow={1}
                minWidth={0}
                placeholder={placeholderText()}
                placeholderColor={theme.textMuted}
                textColor={leader() ? theme.textMuted : theme.text}
                focusedTextColor={leader() ? theme.textMuted : theme.text}
                minHeight={1}
                maxHeight={maxHeight()}
                onContentChange={() => {
                  const value = input.plainText
                  setStore("prompt", "input", value)
                  auto()?.onInput(value)
                  syncExtmarksWithPromptParts()
                  setCursorVersion((value) => value + 1)
                }}
                onCursorChange={() => setCursorVersion((value) => value + 1)}
                onKeyDown={(e: { preventDefault(): void }) => {
                  if (props.disabled) {
                    e.preventDefault()
                    return
                  }
                }}
                onSubmit={() => {
                  // IME: double-defer so the last composed character (e.g. Korean
                  // hangul) is flushed to plainText before we read it for submission.
                  setTimeout(() => setTimeout(() => submit(), 0), 0)
                }}
                onPaste={async (event: PasteEvent) => {
                  if (props.disabled) {
                    event.preventDefault()
                    return
                  }

                  // Normalize line endings at the boundary
                  // Windows ConPTY/Terminal often sends CR-only newlines in bracketed paste
                  // Replace CRLF first, then any remaining CR
                  const normalizedText = decodePasteBytes(event.bytes).replace(/\r\n/g, "\n").replace(/\r/g, "\n")
                  const pastedContent = normalizedText.trim()

                  // Windows Terminal <1.25 can surface image-only clipboard as an
                  // empty bracketed paste. Windows Terminal 1.25+ does not.
                  if (!pastedContent) {
                    keymap.dispatchCommand("prompt.paste")
                    return
                  }

                  // Once we cross an async boundary below, the terminal may perform its
                  // default paste unless we suppress it first and handle insertion ourselves.
                  event.preventDefault()

                  await pasteInputText(normalizedText)
                }}
                ref={(r: TextareaRenderable) => {
                  input = r
                  Object.assign(r, {
                    getClipboardText: (text: string) => expandPastedTextPlaceholders(text, store.prompt.parts),
                  })
                  setInputTarget(r)
                  if (promptPartTypeId === 0) {
                    promptPartTypeId = input.extmarks.registerType("prompt-part")
                  }
                  props.ref?.(ref)
                  setTimeout(() => {
                    // setTimeout is a workaround and needs to be addressed properly
                    if (!input || input.isDestroyed) return
                    input.cursorColor = theme.primary
                  }, 0)
                }}
                onMouseDown={(r: MouseEvent) => r.target?.focus()}
                cursorColor={props.disabled ? theme.backgroundElement : theme.primary}
                syntaxStyle={syntax()}
              />
            </box>
            <box flexDirection="row" flexShrink={0} gap={1} justifyContent="space-between" paddingLeft={2}>
              <box flexDirection="row" gap={1}>
                <Show when={props.statusInHeader ? undefined : local.agent.current()} fallback={<box height={1} />}>
                  {(agent) => (
                    <>
                      <text fg={fadeColor(highlight(), agentMetaAlpha())}>
                        {store.mode === "shell" ? "Shell" : Locale.titlecase(agent().name)}
                      </text>
                      <Show when={store.mode === "normal"}>
                        <box flexDirection="row" gap={1}>
                          <text fg={fadeColor(theme.textMuted, modelMetaAlpha())}>·</text>
                          <text
                            flexShrink={0}
                            fg={fadeColor(leader() ? theme.textMuted : theme.text, modelMetaAlpha())}
                          >
                            {local.model.parsed().model}
                          </text>
                          <Show when={currentProviderLabel()}>
                            <text fg={fadeColor(theme.textMuted, modelMetaAlpha())}>{currentProviderLabel()}</text>
                          </Show>
                          <Show when={local.model.current()?.providerID === "praex-cloud" && !praex.signedIn()}>
                            <text fg={fadeColor(theme.textMuted, modelMetaAlpha())}>
                              {/·\s*free$/i.test(local.model.parsed().model) ? "· guest trial" : "· not signed in"}
                            </text>
                          </Show>
                          <Show when={showVariant()}>
                            <text fg={fadeColor(theme.textMuted, variantMetaAlpha())}>·</text>
                            <text>
                              <span style={{ fg: fadeColor(theme.textMuted, variantMetaAlpha()) }}>effort: </span>
                              <span
                                style={{
                                  fg: fadeColor(
                                    local.model.variant.current() ? theme.warning : theme.textMuted,
                                    variantMetaAlpha(),
                                  ),
                                  bold: Boolean(local.model.variant.current()),
                                }}
                              >
                                {variantLabel()}
                              </span>
                              <Show when={shortKey(variantShortcut())}>
                                {(key) => (
                                  <span style={{ fg: fadeColor(theme.textMuted, variantMetaAlpha()) }}>
                                    {` · ${key()}`}
                                  </span>
                                )}
                              </Show>
                            </text>
                          </Show>
                        </box>
                      </Show>
                    </>
                  )}
                </Show>
              </box>
              <Show when={hasRightContent()}>
                <box flexDirection="row" gap={1} alignItems="center">
                  {props.right}
                </box>
              </Show>
            </box>
          </box>
        </box>
        <box width="100%" flexDirection="row" justifyContent="space-between" gap={2} paddingLeft={1} paddingRight={1}>
          <box flexDirection="row" flexShrink={1} minWidth={0} overflow="hidden">
            <Switch>
              <Match when={workspace.notice()}>
                {(notice) => (
                  <box>
                    <text fg={theme.accent}>{notice()}</text>
                  </box>
                )}
              </Match>
              <Match when={workspace.label()}>
                {(label) => (
                  <box flexDirection="row" gap={1}>
                    <Show when={workspace.creating()}>
                      <Spinner color={theme.accent} />
                    </Show>
                    <text fg={workspace.creating() ? theme.accent : theme.text}>
                      {(() => {
                        const item = label()
                        if (item.type === "new") {
                          if (workspace.creating())
                            return `Creating ${item.workspaceType}${".".repeat(workspace.creatingDots())}`
                          return (
                            <>
                              Workspace <span style={{ fg: theme.textMuted }}>(new {item.workspaceType})</span>
                            </>
                          )
                        }
                        return (
                          <>
                            Workspace <span style={{ fg: theme.textMuted }}>{item.workspaceName}</span>
                          </>
                        )
                      })()}
                    </text>
                  </box>
                )}
              </Match>
              <Match when={move.progress()}>
                {(progress) => (
                  <box>
                    <Spinner color={theme.accent}>
                      {progress()}
                      <span style={{ fg: theme.textMuted }}>{".".repeat(move.creatingDots())}</span>
                    </Spinner>
                  </box>
                )}
              </Match>
              <Match when={move.pendingNew()}>
                <box>
                  <text fg={theme.accent}>(new working copy)</text>
                </box>
              </Match>
              <Match when={props.hint}>{props.hint}</Match>
              <Match when={true}>
                <FooterItems items={footerItems()} />
              </Match>
            </Switch>
          </box>
          <box gap={2} flexDirection="row" flexShrink={0}>
            <Show when={editorContextLabelState() !== "none" ? editorFileLabelDisplay() : undefined}>
              {(file) => (
                <text fg={editorContextLabelState() === "pending" ? theme.secondary : theme.textMuted}>{file()}</text>
              )}
            </Show>
            <Show when={footerHints().length > 0}>
              <text fg={theme.textMuted} wrapMode="none">
                <For each={footerHints()}>
                  {(hint, index) => (
                    <>
                      <Show when={index() > 0}>
                        <span style={{ fg: theme.textMuted }}> · </span>
                      </Show>
                      <span style={{ fg: theme.text }}>{hint.key}</span>
                      <span style={{ fg: theme.textMuted }}> {hint.label}</span>
                    </>
                  )}
                </For>
              </text>
            </Show>
          </box>
        </box>
      </box>
      <Autocomplete
        sessionID={props.sessionID}
        ref={(r) => {
          setAuto(() => r)
        }}
        anchor={() => anchor}
        input={() => input}
        setPrompt={(cb) => {
          setStore("prompt", produce(cb))
        }}
        setExtmark={(partIndex, extmarkId) => {
          setStore("extmarkToPartIndex", (map: Map<number, number>) => {
            const newMap = new Map(map)
            newMap.set(extmarkId, partIndex)
            return newMap
          })
        }}
        value={store.prompt.input}
        fileStyleId={fileStyleId}
        agentStyleId={agentStyleId}
        promptPartTypeId={() => promptPartTypeId}
      />
    </>
  )
}
