import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import type {
  PilotBriefRun,
  PilotClipboardImage,
  PilotContextSnapshot,
  PilotContinuitySnapshot,
  PilotLocalMini,
  PilotMiniScope,
  PilotProactivePreset,
  PilotScreenCapture,
  PilotWindowCapture,
  PulseMemoryItem,
  PulsePendingMemory,
  PulseRunDiffResult,
  PulseRunEntry,
  PulseSnapshot,
  PulseTrigger,
  PulseTriggerType,
  ServerReadyData,
} from "../preload/types"
import { followEvents } from "./pilot-events"
import {
  answerAfter,
  applyPilotSseEvent,
  buildPilotPromptParts,
  buildSidecarUrl,
  createInitialPilotRunState,
  derivePilotStatusBadge,
  estimatePilotHudHeight,
  formatPulseBudgetSummary,
  formatPulseDuration,
  formatPulseModelBadge,
  getPilotAssistantText,
  hydratePilotMessages,
  parsePilotModelRef,
  permissionRulesForScope,
  sidecarAuthHeader,
  suggestSkillName,
  type PilotHudPanel,
  type PilotPermissionCard,
  type PilotRunState,
} from "./pilot-hud-state"
import { openMicrophone, openOutput, openSpeechWorker, openWorker } from "./voice/browser"
import { createCall, type CallState } from "./voice/call"
import { downloadSize, SPEECH_MODEL, VOICE_MODELS, voiceModel, type VoiceModel } from "./voice/models"
import { createSpeaker } from "./voice/speaker"
import { createVoice, type VoiceState } from "./voice/voice"

const VOICE_CHOICE = "praex.voice.model"
const VOICE_ANSWERS = "praex.voice.answers" // set once someone agreed to download the voice for calls
const VOICE_IDLE_MS = 5 * 60_000

const SCHEDULE_PRESETS = ["weekdays 08:30", "weekdays 09:00", "daily 09:00", "every 4h", "every 6h"] as const
const MINI_SCOPES: ReadonlyArray<{ value: PilotMiniScope; label: string }> = [
  { value: "read-only", label: "Read-only" },
  { value: "workspace", label: "Workspace" },
  { value: "full", label: "Full" },
]
const MODEL_CHIPS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "", label: "Default" },
  { value: "praex/velox-iv", label: "praex/velox-iv" },
  { value: "praex/faber-iii", label: "praex/faber-iii" },
]
const TRIGGER_TYPES: ReadonlyArray<{ value: PulseTriggerType; label: string }> = [
  { value: "git-branch", label: "git-branch" },
  { value: "file-pattern", label: "file-pattern" },
  { value: "ci-failure", label: "ci-failure" },
]

const FONT_SANS = 'var(--font-family-sans, "Hanken Grotesk", system-ui, sans-serif)'
const FONT_MONO = 'var(--font-family-mono, "Geist Mono", ui-monospace, monospace)'
const ACCENT = "var(--accent-base, #741a50)"

function formatRelativeAge(timestampMs: number): string {
  if (!timestampMs) return ""
  const diffMin = Math.max(0, Math.round((Date.now() - timestampMs) / 60_000))
  if (diffMin < 1) return "just now"
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.round(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  return `${Math.round(diffHr / 24)}d ago`
}

function diffLineStyle(line: string): Record<string, string> {
  if (line.startsWith("+++") || line.startsWith("---")) {
    return { color: "var(--text-weak, #9d9599)" }
  }
  if (line.startsWith("+")) {
    return { color: "var(--text-diff-add-base, #5fcf9b)", background: "rgba(47, 125, 79, 0.14)" }
  }
  if (line.startsWith("-")) {
    return { color: "var(--text-diff-delete-strong, #ef7a86)", background: "rgba(194, 65, 79, 0.14)" }
  }
  if (line.startsWith("@@")) {
    return { color: "var(--text-interactive-base, #e384b4)", background: "rgba(116, 26, 80, 0.14)" }
  }
  return { color: "var(--text-base, #d8d3d0)" }
}

function bridgeLabel(kind: "telegram" | "slack" | "imap"): string {
  if (kind === "telegram") return "Telegram"
  if (kind === "slack") return "Slack"
  return "IMAP"
}

export function PilotHud(props: { sidecar: () => ServerReadyData | undefined }) {
  const [prompt, setPrompt] = createSignal("")
  const [lastPrompt, setLastPrompt] = createSignal("")
  const [directory, setDirectory] = createSignal("")
  const [threadMode, setThreadMode] = createSignal<"home" | "fresh">("home")
  const [continuity, setContinuity] = createSignal<PilotContinuitySnapshot | null>(null)
  const [pulse, setPulse] = createSignal<PulseSnapshot | null>(null)
  const [activePanel, setActivePanel] = createSignal<PilotHudPanel>("none")

  const [context, setContext] = createSignal<PilotContextSnapshot | null>(null)
  const [attachScreen, setAttachScreen] = createSignal<PilotScreenCapture | null>(null)
  const [attachWindow, setAttachWindow] = createSignal<PilotWindowCapture | null>(null)
  const [attachClipboardText, setAttachClipboardText] = createSignal<string | null>(null)
  const [attachClipboardImage, setAttachClipboardImage] = createSignal<PilotClipboardImage | null>(null)
  const [windowPickerOpen, setWindowPickerOpen] = createSignal(false)
  const [capturing, setCapturing] = createSignal(false)

  const [voiceState, setVoiceState] = createSignal<VoiceState>({ kind: "off" })
  const [voiceChoiceOpen, setVoiceChoiceOpen] = createSignal<"mic" | "call">()
  const [voiceChoice, setVoiceChoice] = createSignal(voiceModel(localStorage.getItem(VOICE_CHOICE)))
  const [voiceAnswers, setVoiceAnswers] = createSignal(localStorage.getItem(VOICE_ANSWERS) !== null)
  const [callState, setCallState] = createSignal<CallState>({ kind: "off" })
  const [heard, setHeard] = createSignal("")
  const [knownAnswers, setKnownAnswers] = createSignal<ReadonlySet<string>>(new Set())
  const onCall = createMemo(() => callState().kind !== "off")
  const listening = createMemo(() => !onCall() && voiceState().kind === "listening")
  const voiceNote = createMemo(() => {
    const calling = callState()
    if (calling.kind === "loading") return `Getting the call ready: ${calling.percent}%`
    if (calling.kind === "on") return heard() ? `Heard: ${heard()}` : "On a call. Talk when you want, also over the answer."
    if (calling.problem) return calling.problem
    const state = voiceState()
    if (state.kind === "loading") return `Getting the speech model ready: ${state.percent}%`
    if (state.kind === "finishing") return "Reading your last words..."
    if (state.kind === "listening") return `Voice: ${voiceChoice()?.label}`
    return state.problem
  })
  const voice = createVoice({
    onText(text) {
      if (call.active()) return call.heard(text)
      if (text) setPrompt([prompt().trim(), text].filter(Boolean).join(" "))
    },
    onTalking: () => call.talking(),
    onState(state) {
      setVoiceState(state)
      call.voiceState(state)
    },
    openWorker,
    openMicrophone,
    idleMs: VOICE_IDLE_MS,
  })
  const call = createCall({
    voice,
    speaker: createSpeaker({
      model: SPEECH_MODEL,
      openWorker: openSpeechWorker,
      openOutput,
      onProblem: (problem) => call.end(problem),
      idleMs: VOICE_IDLE_MS,
    }),
    onState: setCallState,
    send: (text) => void sendSpoken(text),
    stop: () => isRunning() && void abortRun(),
  })

  const [run, setRun] = createSignal<PilotRunState>(createInitialPilotRunState())
  const [drawer, setDrawer] = createSignal<"none" | "skill" | "schedule">("none")
  const [skillName, setSkillName] = createSignal("")
  const [skillDescription, setSkillDescription] = createSignal("")
  const [skillScope, setSkillScope] = createSignal<PilotMiniScope>("read-only")
  const [skillSchedule, setSkillSchedule] = createSignal("")
  const [skillModel, setSkillModel] = createSignal("")
  const [skillOverwritePending, setSkillOverwritePending] = createSignal(false)
  const [scheduleAt, setScheduleAt] = createSignal("weekdays 09:00")
  const [scheduleName, setScheduleName] = createSignal("")
  const [actionNotice, setActionNotice] = createSignal<{ ok: boolean; text: string; command?: string } | null>(null)

  // Pulse budget inline editor state
  const [budgetOpen, setBudgetOpen] = createSignal(false)
  const [budgetDailyInput, setBudgetDailyInput] = createSignal("")
  const [budgetMaxRunsInput, setBudgetMaxRunsInput] = createSignal("")
  const [budgetModelInput, setBudgetModelInput] = createSignal("")

  // Pulse worktree diff & action busy state
  const [openDiffBranch, setOpenDiffBranch] = createSignal<string | null>(null)
  const [diffLoading, setDiffLoading] = createSignal(false)
  const [diffByBranch, setDiffByBranch] = createSignal<Record<string, PulseRunDiffResult>>({})
  const [busyBranch, setBusyBranch] = createSignal<string | null>(null)

  // Pulse trigger creation form state
  const [triggerFormOpen, setTriggerFormOpen] = createSignal(false)
  const [triggerName, setTriggerName] = createSignal("")
  const [triggerType, setTriggerType] = createSignal<PulseTriggerType>("git-branch")
  const [triggerPrompt, setTriggerPrompt] = createSignal("")
  const [triggerScope, setTriggerScope] = createSignal<PilotMiniScope>("read-only")
  const [triggerModel, setTriggerModel] = createSignal("")
  const [triggerCooldown, setTriggerCooldown] = createSignal("300")
  const [triggerBranch, setTriggerBranch] = createSignal("")
  const [triggerFilePath, setTriggerFilePath] = createSignal("")
  const [triggerPattern, setTriggerPattern] = createSignal("")
  const [triggerWorkflow, setTriggerWorkflow] = createSignal("")

  // Memory panel CRUD & dream state
  const [addMemoryOpen, setAddMemoryOpen] = createSignal(false)
  const [newMemoryTitle, setNewMemoryTitle] = createSignal("")
  const [newMemoryContent, setNewMemoryContent] = createSignal("")
  const [editingMemorySlug, setEditingMemorySlug] = createSignal<string | null>(null)
  const [editMemoryTitle, setEditMemoryTitle] = createSignal("")
  const [editMemoryContent, setEditMemoryContent] = createSignal("")
  const [dreaming, setDreaming] = createSignal(false)

  let inputRef: HTMLTextAreaElement | undefined
  let outputRef: HTMLDivElement | undefined
  let sseController: AbortController | null = null
  let hydratedHomeID: string | null = null

  const assistantText = createMemo(() => getPilotAssistantText(run()))
  const isRunning = createMemo(() => run().status === "running")
  const statusBadge = createMemo(() => derivePilotStatusBadge(run()))
  const hasAttachments = createMemo(() =>
    Boolean(attachScreen() || attachWindow() || attachClipboardText() || attachClipboardImage()),
  )
  const showPostActions = createMemo(
    () => !isRunning() && Boolean(run().sessionID) && (run().status === "done" || run().status === "aborted"),
  )

  const shortDir = createMemo(() => {
    const dir = directory().trim()
    if (!dir) return "~"
    const normalized = dir.replace(/\\/g, "/")
    const parts = normalized.split("/").filter(Boolean)
    return parts.length <= 2 ? normalized : `.../${parts.slice(-2).join("/")}`
  })

  const activeScheduleNames = createMemo(
    () => new Set((continuity()?.schedules ?? []).map((item) => item.name.toLowerCase())),
  )

  const pendingApprovalsCount = createMemo(
    () => (pulse()?.runs ?? []).filter((item) => item.approvalStatus === "pending").length,
  )

  const pendingMemoriesCount = createMemo(() => pulse()?.pendingMemories.length ?? 0)

  const panelExpanded = createMemo(() => {
    if (activePanel() === "pulse") {
      return Boolean(budgetOpen() || triggerFormOpen() || openDiffBranch())
    }
    if (activePanel() === "memory") {
      return Boolean(addMemoryOpen() || editingMemorySlug() || pendingMemoriesCount() > 0)
    }
    return false
  })

  const pulseRuns = createMemo<PulseRunEntry[]>(() => {
    const snap = pulse()
    if (snap) return snap.runs
    return (continuity()?.recentRuns ?? []).map((item) => ({
      ...item,
      approvalStatus: "none" as const,
    }))
  })

  function focusInput() {
    requestAnimationFrame(() => {
      inputRef?.focus()
    })
  }

  function toggleVoice() {
    if (voice.active()) {
      void voice.finish()
      return
    }
    const model = voiceChoice()
    if (!model) {
      setVoiceChoiceOpen(voiceChoiceOpen() === "mic" ? undefined : "mic")
      return
    }
    voice.start(model)
  }

  function toggleCall() {
    if (call.active()) {
      call.end()
      return
    }
    const model = voiceChoice()
    if (!model || !voiceAnswers()) {
      setVoiceChoiceOpen(voiceChoiceOpen() === "call" ? undefined : "call")
      return
    }
    startCall(model)
  }

  function startCall(model: VoiceModel) {
    voice.cancel()
    setHeard("")
    setKnownAnswers(new Set(run().assistantMessageIDs))
    call.start(model)
  }

  function chooseVoice(model: VoiceModel) {
    const calling = voiceChoiceOpen() === "call"
    localStorage.setItem(VOICE_CHOICE, model.id)
    setVoiceChoice(model)
    setVoiceChoiceOpen(undefined)
    if (!calling) {
      voice.start(model)
      return
    }
    localStorage.setItem(VOICE_ANSWERS, "yes")
    setVoiceAnswers(true)
    startCall(model)
  }

  function changeVoice() {
    const calling = call.active()
    call.end()
    voice.cancel()
    setVoiceChoiceOpen(calling ? "call" : "mic")
  }

  function voiceDownload(model: VoiceModel) {
    const missing = [
      ...(voiceChoice()?.id === model.id ? [] : [model]),
      ...(voiceChoiceOpen() === "call" && !voiceAnswers() ? [SPEECH_MODEL] : []),
    ]
    return missing.length > 0 ? `${model.label} (${downloadSize(...missing)})` : model.label
  }

  async function refreshPulse() {
    const snap = await window.api.pilot.pulse.getSnapshot().catch(() => null)
    if (!snap) return
    setPulse(snap)
    if (!budgetOpen()) {
      setBudgetDailyInput(snap.budget.dailyBudgetUsd === null ? "" : String(snap.budget.dailyBudgetUsd))
      setBudgetMaxRunsInput(snap.budget.maxRunsPerDay === null ? "" : String(snap.budget.maxRunsPerDay))
      setBudgetModelInput(snap.budget.defaultWatcherModel ?? "")
    }
  }

  async function refreshContinuity(hydrateHome = false) {
    const snap = await window.api.pilot.getContinuity().catch(() => null)
    if (!snap) return
    setContinuity(snap)

    if (hydrateHome && threadMode() === "home" && snap.homeThread && !isRunning()) {
      const saved = snap.homeThread
      if (!directory()) setDirectory(saved.directory)
      const server = props.sidecar()
      if (server && hydratedHomeID !== saved.sessionID) {
        hydratedHomeID = saved.sessionID
        await hydrateExistingSession(server, saved.sessionID, saved.directory)
      }
    }
  }

  async function hydrateExistingSession(server: ServerReadyData, sessionID: string, dir: string) {
    const headers: Record<string, string> = {}
    const auth = sidecarAuthHeader(server.username, server.password)
    if (auth) headers.Authorization = auth

    try {
      const res = await fetch(
        buildSidecarUrl(server.url, `/session/${encodeURIComponent(sessionID)}/message`, dir) + "&limit=6",
        { method: "GET", headers },
      )
      if (!res.ok) {
        if (res.status === 404) {
          hydratedHomeID = null
          await window.api.pilot.clearHomeThread().catch(() => undefined)
        }
        return
      }
      const messages = (await res.json()) as unknown
      setRun(hydratePilotMessages(sessionID, messages))
    } catch {
      // Sidecar may still be warming up; keep idle cleanly.
    }
  }

  async function refreshClipboardAndWindows() {
    const snap = await window.api.pilot
      .captureContext({ includeScreen: false, includeWindows: true, includeClipboard: true })
      .catch(() => null)
    if (snap) setContext(snap)
  }

  async function toggleScreenChip() {
    if (attachScreen()) {
      setAttachScreen(null)
      return
    }
    setCapturing(true)
    try {
      const snap = await window.api.pilot
        .captureContext({ includeScreen: true, includeWindows: true, includeClipboard: true })
        .catch(() => null)
      if (!snap) return
      setContext(snap)
      if (snap.screen) setAttachScreen(snap.screen)
    } finally {
      setCapturing(false)
      focusInput()
    }
  }

  async function toggleWindowPicker() {
    if (windowPickerOpen()) {
      setWindowPickerOpen(false)
      return
    }
    setActivePanel("none")
    setCapturing(true)
    try {
      const snap = await window.api.pilot
        .captureContext({ includeScreen: false, includeWindows: true, includeClipboard: true })
        .catch(() => null)
      if (snap) setContext(snap)
      setWindowPickerOpen(true)
    } finally {
      setCapturing(false)
    }
  }

  async function toggleClipboardChip() {
    if (attachClipboardText() || attachClipboardImage()) {
      setAttachClipboardText(null)
      setAttachClipboardImage(null)
      return
    }
    const snap = await window.api.pilot
      .captureContext({ includeScreen: false, includeWindows: false, includeClipboard: true })
      .catch(() => null)
    if (!snap) return
    setContext((prev) =>
      prev
        ? { ...prev, clipboardText: snap.clipboardText, clipboardImage: snap.clipboardImage }
        : snap,
    )
    if (snap.clipboardImage) {
      setAttachClipboardImage(snap.clipboardImage)
    } else if (snap.clipboardText) {
      setAttachClipboardText(snap.clipboardText)
    } else {
      setActionNotice({ ok: false, text: "Clipboard is empty." })
    }
  }

  async function pickFolder() {
    const picked = await window.api.openDirectoryPicker({
      multiple: false,
      title: "Choose folder for Praex Pilot",
      defaultPath: directory() || undefined,
    })
    if (typeof picked === "string" && picked.trim()) {
      setDirectory(picked.trim())
    }
    focusInput()
  }

  function closeSse() {
    if (sseController) {
      sseController.abort()
      sseController = null
    }
  }

  function connectSse(server: ServerReadyData, dir: string) {
    closeSse()
    const controller = new AbortController()
    sseController = controller
    const auth = sidecarAuthHeader(server.username, server.password)
    return followEvents({
      url: buildSidecarUrl(server.url, "/event", dir),
      headers: auth ? { Authorization: auth } : {},
      signal: controller.signal,
      onEvent: (event) => setRun((prev) => applyPilotSseEvent(prev, event)),
    })
  }

  async function submitPrompt(override?: {
    text?: string
    title?: string
    dir?: string
    scope?: PilotMiniScope
    model?: string
    forceFresh?: boolean
  }, spoken?: string) {
    const server = props.sidecar()
    if (!server) {
      setActionNotice({ ok: false, text: "Praex local server is still starting. Try again in a moment." })
      return
    }
    // the last words may still be on their way to the prompt
    if (!override && !call.active()) await voice.finish()
    const text = (override?.text ?? spoken ?? prompt()).trim()
    const parts = buildPilotPromptParts({
      text,
      spoken: spoken !== undefined,
      attachScreen: override ? null : attachScreen(),
      attachWindow: override ? null : attachWindow(),
      attachClipboardText: override ? null : attachClipboardText(),
      attachClipboardImage: override ? null : attachClipboardImage(),
    })
    if (parts.length === 0) return

    if (!call.active()) voice.cancel()
    setWindowPickerOpen(false)
    setActivePanel("none")
    setDrawer("none")
    setActionNotice(null)
    setLastPrompt(text || "Inspect attached desktop context")

    const dir =
      override?.dir?.trim() || directory().trim() || (await window.api.pilot.getDefaultDirectory().catch(() => ""))
    if (dir && dir !== directory()) setDirectory(dir)

    const headers: Record<string, string> = { "Content-Type": "application/json" }
    const auth = sidecarAuthHeader(server.username, server.password)
    if (auth) headers.Authorization = auth

    const useHomeThread = threadMode() === "home" && !override?.forceFresh
    const scope: PilotMiniScope = override?.scope ?? "workspace"
    const modelRef = parsePilotModelRef(override?.model)

    try {
      let sessionID = override?.forceFresh
        ? null
        : run().sessionID ?? (useHomeThread ? continuity()?.homeThread?.sessionID ?? null : null)

      const createSession = async () => {
        const title = override?.title
          ? override.title
          : useHomeThread
            ? "Praex Home"
            : text
              ? `Pilot: ${text.slice(0, 48)}`
              : "Praex Pilot"
        const createRes = await fetch(buildSidecarUrl(server.url, "/session", dir), {
          method: "POST",
          headers,
          body: JSON.stringify({
            title,
            permission: permissionRulesForScope(scope),
          }),
        })
        if (!createRes.ok) {
          throw new Error(`Could not create session (HTTP ${createRes.status}).`)
        }
        const created = (await createRes.json()) as { id?: string }
        if (!created?.id) throw new Error("Local server returned no session ID.")
        return created.id
      }

      if (!sessionID) {
        sessionID = await createSession()
      }

      setRun((prev) => ({
        ...createInitialPilotRunState(sessionID),
        status: "running",
        assistantMessageIDs: prev.sessionID === sessionID ? prev.assistantMessageIDs : [],
      }))

      // events first: without the start of the answer nothing of it is shown
      await connectSse(server, dir)

      const payload = JSON.stringify({ parts, ...(modelRef ? { model: modelRef } : {}) })
      let promptRes = await fetch(
        buildSidecarUrl(server.url, `/session/${encodeURIComponent(sessionID)}/prompt_async`, dir),
        {
          method: "POST",
          headers,
          body: payload,
        },
      )

      if (promptRes.status === 404 && useHomeThread) {
        sessionID = await createSession()
        setRun({ ...createInitialPilotRunState(sessionID), status: "running" })
        promptRes = await fetch(
          buildSidecarUrl(server.url, `/session/${encodeURIComponent(sessionID)}/prompt_async`, dir),
          {
            method: "POST",
            headers,
            body: payload,
          },
        )
      }

      if (!promptRes.ok) {
        throw new Error(`Could not send prompt (HTTP ${promptRes.status}).`)
      }

      if (useHomeThread) {
        hydratedHomeID = sessionID
        await window.api.pilot
          .setHomeThread({ sessionID, directory: dir, updatedAt: Date.now() })
          .catch(() => undefined)
      }

      if (!override) {
        if (spoken === undefined) setPrompt("")
        setAttachScreen(null)
        setAttachWindow(null)
        setAttachClipboardText(null)
        setAttachClipboardImage(null)
      }
    } catch (error) {
      setRun((prev) => ({
        ...prev,
        status: "error",
        desktopControlActive: false,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
  }

  /** Something said in a call. While Praex is working it is added to that work. */
  async function sendSpoken(text: string) {
    setHeard(text)
    setKnownAnswers(new Set(run().assistantMessageIDs))
    const server = props.sidecar()
    const sessionID = run().sessionID
    if (!server || !sessionID || !isRunning()) return submitPrompt(undefined, text)
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    const auth = sidecarAuthHeader(server.username, server.password)
    if (auth) headers.Authorization = auth
    const parts = buildPilotPromptParts({
      text,
      spoken: true,
      attachScreen: attachScreen(),
      attachWindow: attachWindow(),
      attachClipboardText: attachClipboardText(),
      attachClipboardImage: attachClipboardImage(),
    })
    const sent = await fetch(
      buildSidecarUrl(server.url, `/session/${encodeURIComponent(sessionID)}/prompt_async`, directory()),
      { method: "POST", headers, body: JSON.stringify({ parts }) },
    ).catch(() => null)
    if (!sent?.ok) {
      setActionNotice({ ok: false, text: "Praex did not get your last words. Say them again." })
      call.chime()
      return
    }
    setAttachScreen(null)
    setAttachWindow(null)
    setAttachClipboardText(null)
    setAttachClipboardImage(null)
  }

  async function abortRun() {
    const server = props.sidecar()
    const sessionID = run().sessionID
    if (!server || !sessionID) return
    const headers: Record<string, string> = {}
    const auth = sidecarAuthHeader(server.username, server.password)
    if (auth) headers.Authorization = auth

    setRun((prev) => ({ ...prev, status: "aborted", desktopControlActive: false, permissions: [] }))
    await fetch(buildSidecarUrl(server.url, `/session/${encodeURIComponent(sessionID)}/abort`, directory()), {
      method: "POST",
      headers,
    }).catch(() => undefined)
  }

  async function replyPermission(card: PilotPermissionCard, reply: "once" | "always" | "reject") {
    const server = props.sidecar()
    if (!server) return
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    const auth = sidecarAuthHeader(server.username, server.password)
    if (auth) headers.Authorization = auth

    const res = await fetch(
      buildSidecarUrl(server.url, `/permission/${encodeURIComponent(card.id)}/reply`, directory()),
      {
        method: "POST",
        headers,
        body: JSON.stringify({ reply }),
      },
    ).catch(() => null)
    if (res?.ok) {
      setRun((prev) => ({
        ...prev,
        permissions: prev.permissions.filter((item) => item.id !== card.id),
      }))
    }
  }

  async function handleSaveMini(overwrite = false) {
    const model = skillModel().trim() || undefined
    const result = await window.api.pilot.saveMini({
      name: skillName() || suggestSkillName(lastPrompt()),
      description: skillDescription().trim() || undefined,
      prompt: lastPrompt(),
      scope: skillScope(),
      schedule: skillSchedule().trim() || undefined,
      folder: directory().trim() || undefined,
      model,
      overwrite,
    })
    if (!result.skill.ok) {
      if (result.skill.exists) {
        setSkillOverwritePending(true)
      }
      setActionNotice({ ok: false, text: result.skill.error })
      return
    }
    setSkillOverwritePending(false)
    setDrawer("none")
    void refreshContinuity(false)
    if (result.schedule && !result.schedule.ok) {
      setActionNotice({
        ok: true,
        text: `Saved Mini @${result.skill.slug} (${result.skill.path}). Schedule note: ${result.schedule.message}`,
        command: result.schedule.command,
      })
      return
    }
    const schedSuffix = result.schedule?.ok ? ` and scheduled (${result.schedule.message})` : ""
    const modelSuffix = model ? ` [${model}]` : ""
    setActionNotice({
      ok: true,
      text: `Saved Mini @${result.skill.slug} (${skillScope()}${modelSuffix}) to ${result.skill.path}${schedSuffix}`,
    })
  }

  async function handleSaveSchedule() {
    const result = await window.api.pilot.saveSchedule({
      prompt: lastPrompt(),
      at: scheduleAt(),
      directory: directory(),
      name: scheduleName().trim() || undefined,
      model: pulse()?.budget.defaultWatcherModel || undefined,
    })
    setActionNotice({ ok: result.ok, text: result.message, command: result.ok ? undefined : result.command })
    if (result.ok) {
      setDrawer("none")
      void refreshContinuity(false)
      void refreshPulse()
    }
  }

  async function enablePreset(preset: PilotProactivePreset) {
    const dir = directory().trim() || (await window.api.pilot.getDefaultDirectory().catch(() => ""))
    const result = await window.api.pilot.saveMini({
      name: preset.id,
      description: preset.description,
      prompt: preset.prompt,
      scope: preset.scope,
      schedule: preset.at,
      folder: dir,
      model: pulse()?.budget.defaultWatcherModel || undefined,
      overwrite: true,
    })
    void refreshContinuity(false)
    void refreshPulse()
    if (result.schedule?.ok) {
      setActionNotice({ ok: true, text: `Enabled ${preset.name}: ${result.schedule.message}` })
      return
    }
    setActionNotice({
      ok: Boolean(result.skill.ok),
      text: result.schedule?.message || (result.skill.ok ? `Saved Mini @${result.skill.slug}` : result.skill.error),
      command: result.schedule?.command,
    })
  }

  // Pulse budget handlers
  function toggleBudgetEditor() {
    const next = !budgetOpen()
    if (next) {
      const b = pulse()?.budget
      setBudgetDailyInput(b?.dailyBudgetUsd === null || b?.dailyBudgetUsd === undefined ? "" : String(b.dailyBudgetUsd))
      setBudgetMaxRunsInput(b?.maxRunsPerDay === null || b?.maxRunsPerDay === undefined ? "" : String(b.maxRunsPerDay))
      setBudgetModelInput(b?.defaultWatcherModel ?? "")
    }
    setBudgetOpen(next)
  }

  async function handleSaveBudget() {
    const rawUsd = budgetDailyInput().trim()
    const rawRuns = budgetMaxRunsInput().trim()
    const dailyBudgetUsd = rawUsd === "" ? null : Number(rawUsd)
    const maxRunsPerDay = rawRuns === "" ? null : Number(rawRuns)
    const defaultWatcherModel = budgetModelInput().trim() || undefined

    const res = await window.api.pilot.pulse.updateBudget({
      dailyBudgetUsd,
      maxRunsPerDay,
      ...(defaultWatcherModel ? { defaultWatcherModel } : {}),
    })
    if (!res.ok) {
      setActionNotice({ ok: false, text: res.error })
      return
    }
    setBudgetOpen(false)
    await refreshPulse()
    setActionNotice({ ok: true, text: "Pulse budget policy updated." })
  }

  // Pulse worktree diff, merge, and discard handlers
  async function toggleRunDiff(item: PulseRunEntry) {
    if (!item.branch) return
    if (openDiffBranch() === item.branch) {
      setOpenDiffBranch(null)
      return
    }
    const dir = item.dir?.trim() || directory().trim()
    if (!dir) {
      setActionNotice({ ok: false, text: "Select the project folder first to inspect this worktree diff." })
      return
    }
    setOpenDiffBranch(item.branch)
    setDiffLoading(true)
    try {
      const res = await window.api.pilot.pulse.getRunDiff({ dir, branch: item.branch })
      setDiffByBranch((prev) => ({ ...prev, [item.branch!]: res }))
    } finally {
      setDiffLoading(false)
    }
  }

  async function handleApproveWorktree(item: PulseRunEntry) {
    if (!item.branch) return
    const dir = item.dir?.trim() || directory().trim()
    if (!dir) {
      setActionNotice({ ok: false, text: "Select the project folder first to merge this worktree." })
      return
    }
    setBusyBranch(item.branch)
    try {
      const res = await window.api.pilot.pulse.approveWorktree({ dir, branch: item.branch })
      if (!res.ok) {
        setActionNotice({ ok: false, text: res.error })
        return
      }
      if (openDiffBranch() === item.branch) setOpenDiffBranch(null)
      await Promise.all([refreshPulse(), refreshContinuity(false)])
      setActionNotice({
        ok: true,
        text: `Merged ${res.branch} into ${res.mergedInto} (${res.commitSha.slice(0, 7)}).`,
      })
    } finally {
      setBusyBranch(null)
    }
  }

  async function handleDiscardWorktree(item: PulseRunEntry) {
    if (!item.branch) return
    const dir = item.dir?.trim() || directory().trim()
    if (!dir) {
      setActionNotice({ ok: false, text: "Select the project folder first to discard this worktree." })
      return
    }
    setBusyBranch(item.branch)
    try {
      const res = await window.api.pilot.pulse.discardWorktree({ dir, branch: item.branch })
      if (!res.ok) {
        setActionNotice({ ok: false, text: res.error })
        return
      }
      if (openDiffBranch() === item.branch) setOpenDiffBranch(null)
      await Promise.all([refreshPulse(), refreshContinuity(false)])
      setActionNotice({ ok: true, text: `Discarded worktree branch ${res.branch}.` })
    } finally {
      setBusyBranch(null)
    }
  }

  // Pulse trigger CRUD handlers
  async function handleSaveTrigger() {
    const dir = directory().trim() || (await window.api.pilot.getDefaultDirectory().catch(() => ""))
    const cooldownSec = Number(triggerCooldown().trim() || "300")
    const res = await window.api.pilot.pulse.saveTrigger({
      name: triggerName(),
      type: triggerType(),
      dir,
      prompt: triggerPrompt(),
      scope: triggerScope(),
      model: triggerModel().trim() || undefined,
      cooldownSec,
      ...(triggerType() === "git-branch" ? { branch: triggerBranch().trim() || undefined } : {}),
      ...(triggerType() === "file-pattern"
        ? {
            filePath: triggerFilePath().trim(),
            pattern: triggerPattern().trim() || undefined,
          }
        : {}),
      ...(triggerType() === "ci-failure" ? { workflow: triggerWorkflow().trim() || undefined } : {}),
    })
    if (!res.ok) {
      setActionNotice({ ok: false, text: res.error })
      return
    }
    setTriggerFormOpen(false)
    setTriggerName("")
    setTriggerPrompt("")
    setTriggerModel("")
    setTriggerBranch("")
    setTriggerFilePath("")
    setTriggerPattern("")
    setTriggerWorkflow("")
    setTriggerCooldown("300")
    await refreshPulse()
    setActionNotice({ ok: true, text: `Saved Pulse trigger "${res.trigger.name}" (${res.trigger.type}).` })
  }

  async function handleToggleTrigger(trigger: PulseTrigger) {
    const res = await window.api.pilot.pulse.toggleTrigger({ id: trigger.id, enabled: !trigger.enabled })
    if (!res.ok) {
      setActionNotice({ ok: false, text: res.error })
      return
    }
    await refreshPulse()
  }

  async function handleRemoveTrigger(trigger: PulseTrigger) {
    const res = await window.api.pilot.pulse.removeTrigger(trigger.id)
    if (!res.ok) {
      setActionNotice({ ok: false, text: res.error })
      return
    }
    await refreshPulse()
    setActionNotice({ ok: true, text: `Removed trigger "${trigger.name}".` })
  }

  // Memory CRUD & Pending approval handlers
  async function handleAddMemory() {
    const res = await window.api.pilot.pulse.saveMemory({
      title: newMemoryTitle(),
      content: newMemoryContent(),
      source: "pilot",
    })
    if (!res.ok) {
      setActionNotice({ ok: false, text: res.error })
      return
    }
    setAddMemoryOpen(false)
    setNewMemoryTitle("")
    setNewMemoryContent("")
    await Promise.all([refreshPulse(), refreshContinuity(false)])
    setActionNotice({ ok: true, text: `Saved memory "${res.memory.title}".` })
  }

  function startEditMemory(mem: PulseMemoryItem) {
    setEditingMemorySlug(mem.slug)
    setEditMemoryTitle(mem.title)
    setEditMemoryContent(mem.content)
  }

  async function handleSaveEditedMemory(mem: PulseMemoryItem) {
    const res = await window.api.pilot.pulse.saveMemory({
      slug: mem.slug,
      title: editMemoryTitle(),
      content: editMemoryContent(),
      pinned: mem.pinned,
      source: mem.source,
      overwrite: true,
    })
    if (!res.ok) {
      setActionNotice({ ok: false, text: res.error })
      return
    }
    setEditingMemorySlug(null)
    await Promise.all([refreshPulse(), refreshContinuity(false)])
    setActionNotice({ ok: true, text: `Updated memory "${res.memory.title}".` })
  }

  async function handleToggleMemoryPin(mem: PulseMemoryItem) {
    const res = await window.api.pilot.pulse.toggleMemoryPin({ slug: mem.slug, pinned: !mem.pinned })
    if (!res.ok) {
      setActionNotice({ ok: false, text: res.error })
      return
    }
    await refreshPulse()
  }

  async function handleForgetMemory(mem: PulseMemoryItem) {
    const res = await window.api.pilot.pulse.forgetMemory(mem.slug)
    if (!res.ok) {
      setActionNotice({ ok: false, text: res.error })
      return
    }
    if (editingMemorySlug() === mem.slug) setEditingMemorySlug(null)
    await Promise.all([refreshPulse(), refreshContinuity(false)])
    setActionNotice({ ok: true, text: `Forgot memory "${mem.title}".` })
  }

  async function handleApprovePendingMemory(item: PulsePendingMemory) {
    const res = await window.api.pilot.pulse.approvePendingMemory(item.id)
    if (!res.ok) {
      setActionNotice({ ok: false, text: res.error })
      return
    }
    await Promise.all([refreshPulse(), refreshContinuity(false)])
    setActionNotice({ ok: true, text: `Approved memory "${res.memory.title}".` })
  }

  async function handleRejectPendingMemory(item: PulsePendingMemory) {
    const res = await window.api.pilot.pulse.rejectPendingMemory(item.id)
    if (!res.ok) {
      setActionNotice({ ok: false, text: res.error })
      return
    }
    await refreshPulse()
    setActionNotice({ ok: true, text: `Rejected pending memory "${item.title}".` })
  }

  async function handleDreamMemories() {
    setDreaming(true)
    try {
      const res = await window.api.pilot.pulse.dreamMemories()
      if (!res.ok) {
        setActionNotice({ ok: false, text: res.error })
        return
      }
      await refreshPulse()
      setActionNotice({
        ok: true,
        text:
          res.staged > 0
            ? `Staged ${res.staged} memory ${res.staged === 1 ? "proposal" : "proposals"} for your review.`
            : "No new memory proposals found in recent runs.",
      })
    } finally {
      setDreaming(false)
    }
  }

  function runMiniNow(mini: PilotLocalMini) {
    void submitPrompt({
      text: mini.prompt,
      title: `Mini: @${mini.name}`,
      dir: mini.folder || directory(),
      scope: mini.scope,
      model: mini.model,
      forceFresh: mini.scope === "read-only",
    })
  }

  function continueBriefInHome(brief: PilotBriefRun | PulseRunEntry) {
    setThreadMode("home")
    setActivePanel("none")
    const summaryBlock = brief.summary ? `\n\nSummary:\n${brief.summary}` : ""
    setPrompt(`Follow up on scheduled run "${brief.name}" (${brief.result}).${summaryBlock}\n\nNext step: `)
    focusInput()
  }

  function openPanel(panel: "pulse" | "memory" | "minis") {
    setWindowPickerOpen(false)
    const next = activePanel() === panel ? "none" : panel
    setActivePanel(next)
    if (next !== "none") {
      void refreshContinuity(false)
      void refreshPulse()
    }
  }

  function switchThreadMode(next: "home" | "fresh") {
    if (next === threadMode()) return
    setThreadMode(next)
    setDrawer("none")
    setActionNotice(null)
    if (next === "fresh") {
      closeSse()
      setRun(createInitialPilotRunState())
    } else {
      hydratedHomeID = null
      void refreshContinuity(true)
    }
    focusInput()
  }

  function resetHud() {
    closeSse()
    call.end()
    voice.cancel()
    setVoiceChoiceOpen(undefined)
    setRun(createInitialPilotRunState())
    setDrawer("none")
    setActivePanel("none")
    setActionNotice(null)
    setWindowPickerOpen(false)
    if (threadMode() === "home") {
      hydratedHomeID = null
      void window.api.pilot.clearHomeThread().catch(() => undefined)
      void refreshContinuity(false)
    }
    focusInput()
  }

  function handleExpand(overrideSessionID?: string) {
    void window.api.pilot.expandToMain({
      directory: directory() || continuity()?.homeThread?.directory || undefined,
      sessionID: overrideSessionID ?? run().sessionID ?? continuity()?.homeThread?.sessionID ?? undefined,
    })
  }

  function handleGlobalKeyDown(event: KeyboardEvent) {
    if (event.key !== "Escape") return
    event.preventDefault()
    if (windowPickerOpen()) {
      setWindowPickerOpen(false)
      return
    }
    if (editingMemorySlug()) {
      setEditingMemorySlug(null)
      return
    }
    if (addMemoryOpen()) {
      setAddMemoryOpen(false)
      return
    }
    if (triggerFormOpen()) {
      setTriggerFormOpen(false)
      return
    }
    if (budgetOpen()) {
      setBudgetOpen(false)
      return
    }
    if (openDiffBranch()) {
      setOpenDiffBranch(null)
      return
    }
    if (activePanel() !== "none") {
      setActivePanel("none")
      return
    }
    if (drawer() !== "none") {
      setDrawer("none")
      return
    }
    if (call.speaking()) {
      call.hush()
      return
    }
    if (isRunning()) {
      void abortRun()
      return
    }
    void window.api.pilot.hide()
  }

  createEffect(() => {
    const server = props.sidecar()
    if (server && threadMode() === "home") {
      void refreshContinuity(true)
    }
  })

  createEffect(() => {
    const targetHeight = estimatePilotHudHeight({
      hasAttachments: hasAttachments(),
      windowPickerOpen: windowPickerOpen(),
      panelOpen: activePanel(),
      panelExpanded: panelExpanded(),
      toolCount: run().tools.length,
      answerLength: assistantText().length,
      permissionCount: run().permissions.length,
      hasError: Boolean(run().error || actionNotice()),
      showPostActions: showPostActions(),
      drawerOpen: drawer(),
      voiceChoiceOpen: voiceChoiceOpen() !== undefined,
    })
    void window.api.pilot.resize(targetHeight).catch(() => undefined)
  })

  createEffect(() => call.answer(answerAfter(run(), knownAnswers()), !isRunning()))

  // someone on a call may not be looking at the screen
  createEffect((waiting: number) => {
    const now = run().permissions.length + (run().status === "error" ? 1 : 0)
    if (now > waiting) call.chime()
    return now
  }, 0)

  createEffect(() => {
    assistantText()
    run().tools.length
    if (outputRef) {
      outputRef.scrollTop = outputRef.scrollHeight
    }
  })

  onMount(() => {
    void window.api.pilot
      .getDefaultDirectory()
      .then((dir) => {
        if (dir && !directory()) setDirectory(dir)
      })
      .catch(() => undefined)
    void refreshContinuity(true)
    void refreshPulse()
    void refreshClipboardAndWindows()
    focusInput()

    const unsubSummon = window.api.pilot.onSummon(() => {
      void refreshContinuity(true)
      void refreshPulse()
      void refreshClipboardAndWindows()
      focusInput()
    })
    window.addEventListener("keydown", handleGlobalKeyDown)
    // a hidden Pilot does not listen; for a screenshot it is hidden only for a moment
    const onVisibility = () => {
      if (!document.hidden || capturing()) return
      call.end()
      voice.cancel()
    }
    document.addEventListener("visibilitychange", onVisibility)

    onCleanup(() => {
      unsubSummon()
      window.removeEventListener("keydown", handleGlobalKeyDown)
      document.removeEventListener("visibilitychange", onVisibility)
      closeSse()
      call.end()
      voice.cancel()
    })
  })

  const badgeDotColor = () => {
    const tone = statusBadge().tone
    if (tone === "active") return "#c0347f"
    if (tone === "warn") return "#e0a464"
    if (tone === "busy") return "#c0347f"
    if (tone === "error") return "#ef7a86"
    return "#34b37e"
  }

  return (
    <div
      class="flex flex-col h-dvh w-screen select-none overflow-hidden"
      style={{
        background: "var(--background-base, #0a090b)",
        color: "var(--text-base, #d8d3d0)",
        border: "1px solid var(--border-weak-base, #252128)",
        "border-radius": "12px",
        "font-family": FONT_SANS,
      }}
    >
      {/* Top draggable header */}
      <header
        class="flex items-center justify-between px-3 py-2 shrink-0 gap-1.5"
        style={{
          "-webkit-app-region": "drag",
          "border-bottom": "1px solid var(--border-weak-base, #252128)",
        }}
      >
        <div class="flex items-center gap-1.5 min-w-0">
          <span
            class="inline-flex items-center justify-center w-5 h-5 rounded text-xs font-semibold shrink-0"
            style={{ background: ACCENT, color: "#ffffff" }}
          >
            ~
          </span>
          <span class="text-xs font-semibold tracking-tight shrink-0" style={{ color: "var(--text-strong, #f4efe9)" }}>
            Pilot
          </span>

          {/* Continuous Home thread vs Fresh scratch toggle */}
          <div
            class="inline-flex items-center rounded p-0.5 shrink-0"
            style={{
              "-webkit-app-region": "no-drag",
              background: "var(--surface-base, rgba(255,255,255,0.04))",
              border: "1px solid var(--border-weak-base, #252128)",
            }}
          >
            <button
              type="button"
              aria-pressed={threadMode() === "home"}
              onClick={() => switchThreadMode("home")}
              title="One continuous Home thread synced across Pilot, Workspace, and /rc"
              class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{
                background: threadMode() === "home" ? ACCENT : "transparent",
                color: threadMode() === "home" ? "#ffffff" : "var(--text-weak, #9d9599)",
              }}
            >
              Home
            </button>
            <button
              type="button"
              aria-pressed={threadMode() === "fresh"}
              onClick={() => switchThreadMode("fresh")}
              title="Start a separate one-off session"
              class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{
                background: threadMode() === "fresh" ? ACCENT : "transparent",
                color: threadMode() === "fresh" ? "#ffffff" : "var(--text-weak, #9d9599)",
              }}
            >
              Fresh
            </button>
          </div>

          <button
            type="button"
            onClick={() => void pickFolder()}
            title={directory() || "Choose working folder"}
            aria-label={`Working folder ${directory() || "home"}`}
            class="text-[11px] px-1.5 py-0.5 rounded truncate max-w-[96px] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{
              "-webkit-app-region": "no-drag",
              background: "var(--surface-base, rgba(255,255,255,0.04))",
              color: "var(--text-weak, #9d9599)",
              border: "1px solid var(--border-weak-base, #252128)",
              "font-family": FONT_MONO,
            }}
          >
            {shortDir()}
          </button>

          {/* Crisp single-phrase live status pill */}
          <span
            class="inline-flex items-center gap-1.5 text-[11px] px-2 py-0.5 rounded truncate max-w-[126px]"
            style={{
              background:
                statusBadge().tone === "active" || statusBadge().tone === "warn"
                  ? "rgba(192, 52, 127, 0.2)"
                  : "rgba(116, 26, 80, 0.14)",
              color:
                statusBadge().tone === "active" || statusBadge().tone === "warn"
                  ? "var(--text-strong, #f4b8d0)"
                  : "var(--text-weak, #9d9599)",
            }}
          >
            <span class="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: badgeDotColor() }} />
            <span class="truncate">{statusBadge().label}</span>
          </span>
        </div>

        {/* Clean Pulse / Memory / Minis tab strip + Workspace & Esc */}
        <div class="flex items-center gap-1 shrink-0" style={{ "-webkit-app-region": "no-drag" }}>
          <button
            type="button"
            aria-pressed={activePanel() === "pulse"}
            aria-expanded={activePanel() === "pulse"}
            onClick={() => openPanel("pulse")}
            title="Praex Pulse background runs, worktree approvals, triggers, and budget"
            class="text-[11px] px-2 py-1 rounded cursor-pointer inline-flex items-center gap-1 focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{
              background: activePanel() === "pulse" ? ACCENT : "var(--surface-base, rgba(255,255,255,0.04))",
              color: activePanel() === "pulse" ? "#ffffff" : "var(--text-base, #d8d3d0)",
              border: "1px solid var(--border-weak-base, #252128)",
            }}
          >
            <span>Pulse</span>
            <Show
              when={pendingApprovalsCount() > 0}
              fallback={
                <Show when={pulse()?.daemon.running || pulseRuns().length > 0}>
                  <span
                    class="w-1.5 h-1.5 rounded-full"
                    style={{ background: pulse()?.daemon.running ? "#34b37e" : "var(--text-weak, #9d9599)" }}
                  />
                </Show>
              }
            >
              <span
                class="text-[10px] leading-none px-1 py-0.5 rounded font-medium"
                style={{
                  background: activePanel() === "pulse" ? "rgba(255,255,255,0.22)" : "rgba(192, 52, 127, 0.28)",
                  color: activePanel() === "pulse" ? "#ffffff" : "var(--text-strong, #f7d4e6)",
                  "font-family": FONT_MONO,
                }}
              >
                {pendingApprovalsCount()}
              </span>
            </Show>
          </button>

          <button
            type="button"
            aria-pressed={activePanel() === "memory"}
            aria-expanded={activePanel() === "memory"}
            onClick={() => openPanel("memory")}
            title="Inspect, edit, pin, and approve local Praex memories"
            class="text-[11px] px-2 py-1 rounded cursor-pointer inline-flex items-center gap-1 focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{
              background: activePanel() === "memory" ? ACCENT : "var(--surface-base, rgba(255,255,255,0.04))",
              color: activePanel() === "memory" ? "#ffffff" : "var(--text-base, #d8d3d0)",
              border: "1px solid var(--border-weak-base, #252128)",
            }}
          >
            <span>Memory</span>
            <Show when={pendingMemoriesCount() > 0}>
              <span
                class="text-[10px] leading-none px-1 py-0.5 rounded font-medium"
                style={{
                  background: activePanel() === "memory" ? "rgba(255,255,255,0.22)" : "rgba(224, 164, 100, 0.25)",
                  color: activePanel() === "memory" ? "#ffffff" : "#f0c898",
                  "font-family": FONT_MONO,
                }}
              >
                {pendingMemoriesCount()}
              </span>
            </Show>
          </button>

          <button
            type="button"
            aria-pressed={activePanel() === "minis"}
            aria-expanded={activePanel() === "minis"}
            onClick={() => openPanel("minis")}
            title="Portable local Minis (~/.config/praex/skills)"
            class="text-[11px] px-2 py-1 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{
              background: activePanel() === "minis" ? ACCENT : "var(--surface-base, rgba(255,255,255,0.04))",
              color: activePanel() === "minis" ? "#ffffff" : "var(--text-base, #d8d3d0)",
              border: "1px solid var(--border-weak-base, #252128)",
            }}
          >
            Minis{(continuity()?.minis.length ?? 0) > 0 ? ` (${continuity()!.minis.length})` : ""}
          </button>

          <button
            type="button"
            onClick={() => handleExpand()}
            title="Open full Praex workspace"
            class="text-[11px] px-2 py-1 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{
              background: "var(--surface-base, rgba(255,255,255,0.04))",
              color: "var(--text-base, #d8d3d0)",
              border: "1px solid var(--border-weak-base, #252128)",
            }}
          >
            Workspace
          </button>
          <button
            type="button"
            onClick={() => void window.api.pilot.hide()}
            title="Hide Pilot (Esc)"
            aria-label="Hide Pilot"
            class="text-[11px] px-1.5 py-1 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{
              background: "transparent",
              color: "var(--text-weak, #9d9599)",
            }}
          >
            Esc
          </button>
        </div>
      </header>

      {/* Main command input */}
      <div class="flex items-end gap-2 px-3 pt-2.5 pb-1.5 shrink-0">
        <textarea
          ref={inputRef}
          rows={1}
          value={prompt()}
          aria-label="Praex Pilot command"
          onInput={(e) => setPrompt(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault()
              if (!isRunning()) void submitPrompt()
            }
          }}
          placeholder={
            threadMode() === "home"
              ? "Continue your Home thread: type or talk..."
              : "Ask Praex to inspect, edit, test, browse, or automate..."
          }
          class="flex-1 resize-none bg-transparent text-[13px] leading-5 py-1 select-text focus-visible:outline-none"
          style={{
            color: "var(--text-strong, #f4efe9)",
            "max-height": "72px",
          }}
        />

        <Show when={!onCall()}>
          <button
            type="button"
            aria-pressed={listening()}
            onClick={toggleVoice}
            title={listening() ? "Stop listening" : "Talk instead of typing. Your voice stays on this computer."}
            class="px-2.5 py-1.5 rounded text-xs font-medium cursor-pointer shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{
              background: listening() ? "#9c2250" : "var(--surface-base, rgba(255,255,255,0.05))",
              color: listening() ? "#ffffff" : "var(--text-base, #d8d3d0)",
              border: "1px solid var(--border-weak-base, #252128)",
            }}
          >
            {listening() ? "Listening..." : "Mic"}
          </button>
        </Show>

        <button
          type="button"
          aria-pressed={onCall()}
          onClick={toggleCall}
          title={onCall() ? "End the call" : "Talk with Praex: it answers out loud. Your voice stays on this computer."}
          class="px-2.5 py-1.5 rounded text-xs font-medium cursor-pointer shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1"
          style={{
            background: onCall() ? "#9c2250" : "var(--surface-base, rgba(255,255,255,0.05))",
            color: onCall() ? "#ffffff" : "var(--text-base, #d8d3d0)",
            border: "1px solid var(--border-weak-base, #252128)",
          }}
        >
          {onCall() ? "End call" : "Call"}
        </button>

        <Show
          when={isRunning()}
          fallback={
            <button
              type="button"
              onClick={() => void submitPrompt()}
              disabled={!prompt().trim() && !hasAttachments()}
              class="px-3 py-1.5 rounded text-xs font-semibold cursor-pointer shrink-0 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{ background: ACCENT, color: "#ffffff" }}
            >
              Run
            </button>
          }
        >
          <button
            type="button"
            onClick={() => void abortRun()}
            class="px-3 py-1.5 rounded text-xs font-semibold cursor-pointer shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{ background: "#c2414f", color: "#ffffff" }}
          >
            Stop (Esc)
          </button>
        </Show>
      </div>

      {/* Explicit Context Chips Row (zero silent background capture) */}
      <div class="flex flex-wrap items-center gap-1.5 px-3 pb-2 shrink-0">
        <button
          type="button"
          aria-pressed={Boolean(attachScreen())}
          onClick={() => void toggleScreenChip()}
          disabled={capturing()}
          class="text-[11px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
          style={{
            background: attachScreen() ? "rgba(116, 26, 80, 0.28)" : "var(--surface-base, rgba(255,255,255,0.04))",
            color: attachScreen() ? "var(--text-strong, #f7d4e6)" : "var(--text-weak, #9d9599)",
            border: attachScreen()
              ? `1px solid ${ACCENT}`
              : "1px solid var(--border-weak-base, #252128)",
          }}
        >
          {attachScreen()
            ? `Screen ${attachScreen()!.width}x${attachScreen()!.height} x`
            : capturing()
              ? "Capturing..."
              : "+ Screen"}
        </button>

        <button
          type="button"
          aria-pressed={Boolean(attachWindow())}
          aria-expanded={windowPickerOpen()}
          onClick={() => void toggleWindowPicker()}
          disabled={capturing()}
          class="text-[11px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
          style={{
            background: attachWindow() ? "rgba(116, 26, 80, 0.28)" : "var(--surface-base, rgba(255,255,255,0.04))",
            color: attachWindow() ? "var(--text-strong, #f7d4e6)" : "var(--text-weak, #9d9599)",
            border: attachWindow()
              ? `1px solid ${ACCENT}`
              : "1px solid var(--border-weak-base, #252128)",
          }}
        >
          {attachWindow() ? `Window: ${attachWindow()!.name.slice(0, 22)}` : "+ Window"}
        </button>

        <Show when={attachWindow()}>
          <button
            type="button"
            onClick={() => setAttachWindow(null)}
            class="text-[11px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{ color: "var(--text-weak, #9d9599)" }}
            aria-label="Remove window attachment"
            title="Remove window attachment"
          >
            x
          </button>
        </Show>

        <button
          type="button"
          aria-pressed={Boolean(attachClipboardText() || attachClipboardImage())}
          onClick={() => void toggleClipboardChip()}
          class="text-[11px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
          style={{
            background:
              attachClipboardText() || attachClipboardImage()
                ? "rgba(116, 26, 80, 0.28)"
                : "var(--surface-base, rgba(255,255,255,0.04))",
            color:
              attachClipboardText() || attachClipboardImage() ? "var(--text-strong, #f7d4e6)" : "var(--text-weak, #9d9599)",
            border:
              attachClipboardText() || attachClipboardImage()
                ? `1px solid ${ACCENT}`
                : "1px solid var(--border-weak-base, #252128)",
          }}
        >
          {attachClipboardImage()
            ? "Clipboard image x"
            : attachClipboardText()
              ? `Clipboard (${attachClipboardText()!.length} chars) x`
              : "+ Clipboard"}
        </button>

        <Show when={voiceNote()}>
          <span
            class="text-[11px] ml-1 truncate max-w-[300px]"
            style={{ color: "var(--text-base, #d8d3d0)" }}
            title={[voiceChoice()?.about, onCall() ? SPEECH_MODEL.about : ""].filter(Boolean).join("\n")}
            aria-live="polite"
          >
            {voiceNote()}
          </span>
        </Show>
        <Show when={onCall() || voiceState().kind === "loading" || listening()}>
          <button
            type="button"
            onClick={changeVoice}
            class="text-[11px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{ color: "var(--text-weak, #9d9599)" }}
          >
            Change
          </button>
        </Show>
      </div>

      <Show when={voiceChoiceOpen()}>
        <div class="flex flex-wrap items-center gap-1.5 px-3 pb-2 shrink-0" role="group" aria-label="Voice language">
          <span class="text-[11px]" style={{ color: "var(--text-base, #d8d3d0)" }}>
            Your voice stays on this computer. Download once:
          </span>
          <For each={VOICE_MODELS}>
            {(model) => (
              <button
                type="button"
                onClick={() => chooseVoice(model)}
                title={voiceChoiceOpen() === "call" ? `${model.about}\n${SPEECH_MODEL.about}` : model.about}
                class="text-[11px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                style={{
                  background: "var(--surface-base, rgba(255,255,255,0.04))",
                  color: "var(--text-strong, #f4efe9)",
                  border: "1px solid var(--border-weak-base, #252128)",
                }}
              >
                {voiceDownload(model)}
              </button>
            )}
          </For>
          <button
            type="button"
            onClick={() => setVoiceChoiceOpen(undefined)}
            class="text-[11px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{ color: "var(--text-weak, #9d9599)" }}
          >
            Cancel
          </button>
        </div>
      </Show>

      {/* Explicit thumbnail previews when screen/window/clipboard is attached */}
      <Show when={hasAttachments()}>
        <div
          class="flex items-center gap-2 px-3 py-1.5 shrink-0 overflow-x-auto"
          style={{ "border-top": "1px solid var(--border-weak-base, #252128)" }}
        >
          <Show when={attachScreen()}>
            {(shot) => (
              <div class="flex items-center gap-1.5 text-[11px] pr-2">
                <img
                  src={shot().dataUrl}
                  alt="Attached screen"
                  class="w-12 h-7 object-cover rounded"
                  style={{ border: "1px solid var(--border-base, #332d36)" }}
                />
                <span style={{ color: "var(--text-weak, #9d9599)" }}>{shot().displayName}</span>
              </div>
            )}
          </Show>
          <Show when={attachWindow()}>
            {(win) => (
              <div class="flex items-center gap-1.5 text-[11px] pr-2">
                <img
                  src={win().thumbnailDataUrl}
                  alt={win().name}
                  class="w-12 h-7 object-cover rounded"
                  style={{ border: "1px solid var(--border-base, #332d36)" }}
                />
                <span class="truncate max-w-[160px]" style={{ color: "var(--text-weak, #9d9599)" }}>
                  {win().name}
                </span>
              </div>
            )}
          </Show>
          <Show when={attachClipboardImage()}>
            {(img) => (
              <div class="flex items-center gap-1.5 text-[11px] pr-2">
                <img
                  src={img().dataUrl}
                  alt="Attached clipboard image"
                  class="w-12 h-7 object-cover rounded"
                  style={{ border: "1px solid var(--border-base, #332d36)" }}
                />
                <span style={{ color: "var(--text-weak, #9d9599)" }}>Clipboard</span>
              </div>
            )}
          </Show>
          <Show when={attachClipboardText() && !attachClipboardImage()}>
            <span class="text-[11px] truncate max-w-[340px]" style={{ color: "var(--text-weak, #9d9599)" }}>
              Clipboard: {attachClipboardText()}
            </span>
          </Show>
        </div>
      </Show>

      {/* Window picker popover */}
      <Show when={windowPickerOpen()}>
        <div
          class="px-3 py-2 shrink-0 overflow-y-auto"
          style={{
            "max-height": "144px",
            background: "var(--surface-base, rgba(255,255,255,0.03))",
            "border-top": "1px solid var(--border-weak-base, #252128)",
          }}
        >
          <div class="text-[11px] mb-1.5" style={{ color: "var(--text-weak, #9d9599)" }}>
            Choose a window to attach explicitly:
          </div>
          <Show
            when={(context()?.windows.length ?? 0) > 0}
            fallback={
              <div class="text-xs py-1" style={{ color: "var(--text-weak, #9d9599)" }}>
                No other windows detected on this display.
              </div>
            }
          >
            <div class="grid grid-cols-2 gap-1.5">
              <For each={context()?.windows ?? []}>
                {(win) => (
                  <button
                    type="button"
                    onClick={() => {
                      setAttachWindow(win)
                      setWindowPickerOpen(false)
                      focusInput()
                    }}
                    class="flex items-center gap-2 p-1.5 rounded text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{
                      background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                      border: "1px solid var(--border-weak-base, #252128)",
                    }}
                  >
                    <img src={win.thumbnailDataUrl} alt={win.name} class="w-10 h-6 object-cover rounded shrink-0" />
                    <span class="text-[11px] truncate" style={{ color: "var(--text-base, #d8d3d0)" }}>
                      {win.name}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>

      {/* PRAEX PULSE TAB */}
      <Show when={activePanel() === "pulse"}>
        <div
          class="px-3 py-2.5 shrink-0 overflow-y-auto flex flex-col gap-3"
          style={{
            "max-height": actionNotice() || assistantText().length > 0 ? "320px" : "420px",
            background: "var(--surface-base, rgba(255,255,255,0.02))",
            "border-top": "1px solid var(--border-weak-base, #252128)",
          }}
        >
          {/* Compact Daemon + Budget Status Strip */}
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span
                class="inline-flex items-center gap-1.5 text-[11px] px-2 py-0.5 rounded"
                style={{
                  background: pulse()?.daemon.running ? "rgba(47, 125, 79, 0.16)" : "var(--surface-raised-base, rgba(255,255,255,0.04))",
                  color: pulse()?.daemon.running ? "var(--text-diff-add-base, #7ccf95)" : "var(--text-weak, #9d9599)",
                  border: "1px solid var(--border-weak-base, #252128)",
                }}
              >
                <span
                  class="w-1.5 h-1.5 rounded-full"
                  style={{ background: pulse()?.daemon.running ? "#34b37e" : "var(--text-weaker, #736c72)" }}
                />
                {pulse()?.daemon.running ? "Daemon active" : "Local timers"}
              </span>

              <span
                class="text-[11px] px-2 py-0.5 rounded"
                title={pulse()?.today.reason || "Today's Pulse usage and budget cap"}
                style={{
                  background: pulse()?.today.overBudget
                    ? "rgba(224, 164, 100, 0.18)"
                    : "var(--surface-raised-base, rgba(255,255,255,0.04))",
                  color: pulse()?.today.overBudget ? "var(--text-strong, #e0a464)" : "var(--text-base, #d8d3d0)",
                  border: "1px solid var(--border-weak-base, #252128)",
                  "font-family": FONT_MONO,
                }}
              >
                {pulse()
                  ? formatPulseBudgetSummary(pulse()!.today, pulse()!.budget)
                  : "Unlimited, 0 runs"}
              </span>
            </div>

            <button
              type="button"
              aria-expanded={budgetOpen()}
              onClick={toggleBudgetEditor}
              class="text-[11px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{
                background: budgetOpen() ? ACCENT : "var(--surface-raised-base, rgba(255,255,255,0.05))",
                color: budgetOpen() ? "#ffffff" : "var(--text-base, #d8d3d0)",
                border: "1px solid var(--border-weak-base, #252128)",
              }}
            >
              Budget
            </button>
          </div>

          {/* Inline Budget Cap Editor */}
          <Show when={budgetOpen()}>
            <div
              class="p-2.5 rounded flex flex-col gap-2"
              style={{
                background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                border: "1px solid var(--border-base, #332d36)",
              }}
            >
              <div class="grid grid-cols-2 gap-2">
                <div class="flex flex-col gap-1">
                  <label for="pulse-daily-usd" class="text-[10px]" style={{ color: "var(--text-weak, #9d9599)" }}>
                    Daily USD cap (blank = unlimited)
                  </label>
                  <input
                    id="pulse-daily-usd"
                    type="number"
                    min="0"
                    step="0.25"
                    value={budgetDailyInput()}
                    onInput={(e) => setBudgetDailyInput(e.currentTarget.value)}
                    placeholder="2.00"
                    class="text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{
                      color: "var(--text-strong, #f4efe9)",
                      border: "1px solid var(--border-base, #332d36)",
                      "font-family": FONT_MONO,
                    }}
                  />
                </div>
                <div class="flex flex-col gap-1">
                  <label for="pulse-max-runs" class="text-[10px]" style={{ color: "var(--text-weak, #9d9599)" }}>
                    Max runs/day (blank = unlimited)
                  </label>
                  <input
                    id="pulse-max-runs"
                    type="number"
                    min="0"
                    step="1"
                    value={budgetMaxRunsInput()}
                    onInput={(e) => setBudgetMaxRunsInput(e.currentTarget.value)}
                    placeholder="20"
                    class="text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{
                      color: "var(--text-strong, #f4efe9)",
                      border: "1px solid var(--border-base, #332d36)",
                      "font-family": FONT_MONO,
                    }}
                  />
                </div>
              </div>
              <div class="flex flex-col gap-1">
                <label for="pulse-watcher-model" class="text-[10px]" style={{ color: "var(--text-weak, #9d9599)" }}>
                  Default watcher model
                </label>
                <div class="flex items-center gap-1.5 flex-wrap">
                  <input
                    id="pulse-watcher-model"
                    type="text"
                    value={budgetModelInput()}
                    onInput={(e) => setBudgetModelInput(e.currentTarget.value)}
                    placeholder="Default (e.g. praex/velox-iv or ollama/qwen3)"
                    class="flex-1 min-w-[180px] text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{
                      color: "var(--text-strong, #f4efe9)",
                      border: "1px solid var(--border-base, #332d36)",
                      "font-family": FONT_MONO,
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => void handleSaveBudget()}
                    class="px-3 py-1 rounded text-xs font-semibold cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{ background: ACCENT, color: "#ffffff" }}
                  >
                    Save
                  </button>
                </div>
                <div class="flex items-center gap-1 pt-0.5 flex-wrap">
                  <For each={MODEL_CHIPS}>
                    {(chip) => (
                      <button
                        type="button"
                        onClick={() => setBudgetModelInput(chip.value)}
                        class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                        style={{
                          background: budgetModelInput() === chip.value ? "rgba(116, 26, 80, 0.3)" : "transparent",
                          color: budgetModelInput() === chip.value ? "var(--text-strong, #fce8f3)" : "var(--text-weak, #9d9599)",
                          border: "1px solid var(--border-weak-base, #252128)",
                          "font-family": chip.value ? FONT_MONO : FONT_SANS,
                        }}
                      >
                        {chip.label}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </div>
          </Show>

          {/* Activity & Worktree Approval Inbox */}
          <div class="flex flex-col gap-1.5">
            <div class="flex items-center justify-between">
              <h2 class="text-[11px] font-medium m-0" style={{ color: "var(--text-weak, #9d9599)" }}>
                Activity & approval inbox
              </h2>
              <Show when={pendingApprovalsCount() > 0}>
                <span class="text-[10px]" style={{ color: "var(--text-interactive-base, #e384b4)" }}>
                  {pendingApprovalsCount()} pending {pendingApprovalsCount() === 1 ? "branch" : "branches"}
                </span>
              </Show>
            </div>
            <Show
              when={pulseRuns().length > 0}
              fallback={
                <div
                  class="text-[11px] px-2.5 py-2 rounded"
                  style={{
                    background: "var(--surface-raised-base, rgba(255,255,255,0.03))",
                    color: "var(--text-weak, #9d9599)",
                    border: "1px solid var(--border-weak-base, #252128)",
                  }}
                >
                  No background runs yet. Enable a quick preset or add an event trigger below.
                </div>
              }
            >
              <For each={pulseRuns()}>
                {(item) => {
                  const modelChip = () => formatPulseModelBadge(item.model, item.costUsd)
                  const duration = () => formatPulseDuration(item.started, item.ended)
                  const isPending = () => item.approvalStatus === "pending" && Boolean(item.branch)
                  const isDiffOpen = () => Boolean(item.branch && openDiffBranch() === item.branch)
                  const activeDiff = () => (item.branch ? diffByBranch()[item.branch] : undefined)
                  const isBusy = () => Boolean(item.branch && busyBranch() === item.branch)

                  return (
                    <div
                      class="p-2 rounded flex flex-col gap-1.5"
                      style={{
                        background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                        border: isPending()
                          ? "1px solid rgba(192, 52, 127, 0.42)"
                          : "1px solid var(--border-weak-base, #252128)",
                      }}
                    >
                      <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
                          <span
                            class="w-1.5 h-1.5 rounded-full shrink-0"
                            style={{
                              background:
                                item.result === "failed" || item.result === "timeout"
                                  ? "#ef7a86"
                                  : item.result === "skipped"
                                    ? "#e0a464"
                                    : "#34b37e",
                            }}
                          />
                          <span class="text-xs font-medium truncate" style={{ color: "var(--text-strong, #f4efe9)" }}>
                            {item.name}
                          </span>
                          <span
                            class="text-[10px] px-1.5 py-0.5 rounded"
                            style={{
                              background: "var(--surface-base, rgba(255,255,255,0.05))",
                              color: "var(--text-weak, #9d9599)",
                              "font-family": FONT_MONO,
                            }}
                          >
                            {item.result}
                          </span>
                          <Show when={modelChip()}>
                            {(chip) => (
                              <span
                                class="text-[10px] px-1.5 py-0.5 rounded"
                                style={{
                                  background: "rgba(116, 26, 80, 0.18)",
                                  color: "var(--text-strong, #f2cde0)",
                                  "font-family": FONT_MONO,
                                }}
                              >
                                {chip()}
                              </span>
                            )}
                          </Show>
                          <Show when={item.costUsd !== undefined && item.costUsd > 0}>
                            <span
                              class="text-[10px]"
                              style={{ color: "var(--text-weak, #9d9599)", "font-family": FONT_MONO }}
                            >
                              ${item.costUsd!.toFixed(2)}
                            </span>
                          </Show>
                          <Show when={item.filesChanged > 0}>
                            <span class="text-[10px]" style={{ color: "var(--text-weak, #9d9599)" }}>
                              {item.filesChanged} {item.filesChanged === 1 ? "file" : "files"}
                            </span>
                          </Show>
                          <Show when={duration()}>
                            <span
                              class="text-[10px]"
                              style={{ color: "var(--text-weaker, #736c72)", "font-family": FONT_MONO }}
                            >
                              {duration()}
                            </span>
                          </Show>
                          <span class="text-[10px]" style={{ color: "var(--text-weaker, #736c72)" }}>
                            {formatRelativeAge(item.started)}
                          </span>
                          <Show when={item.approvalStatus === "merged"}>
                            <span
                              class="text-[10px] px-1.5 py-0.5 rounded"
                              style={{ background: "rgba(47, 125, 79, 0.18)", color: "var(--text-diff-add-base, #7ccf95)" }}
                            >
                              Merged
                            </span>
                          </Show>
                          <Show when={item.approvalStatus === "discarded"}>
                            <span
                              class="text-[10px] px-1.5 py-0.5 rounded"
                              style={{ background: "rgba(160, 145, 170, 0.12)", color: "var(--text-weak, #9d9599)" }}
                            >
                              Discarded
                            </span>
                          </Show>
                        </div>

                        <div class="flex items-center gap-1 shrink-0">
                          <Show when={isPending()}>
                            <button
                              type="button"
                              aria-expanded={isDiffOpen()}
                              aria-label={`Inspect diff for ${item.branch}`}
                              disabled={isBusy()}
                              onClick={() => void toggleRunDiff(item)}
                              class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-1"
                              style={{
                                background: isDiffOpen()
                                  ? "rgba(116, 26, 80, 0.35)"
                                  : "var(--surface-base, rgba(255,255,255,0.06))",
                                color: isDiffOpen() ? "var(--text-strong, #fce8f3)" : "var(--text-base, #d8d3d0)",
                                border: "1px solid var(--border-weak-base, #252128)",
                              }}
                            >
                              {isDiffOpen() ? "Hide diff" : "Diff"}
                            </button>
                            <button
                              type="button"
                              aria-label={`Merge branch ${item.branch}`}
                              disabled={isBusy()}
                              onClick={() => void handleApproveWorktree(item)}
                              class="text-[10px] px-2 py-0.5 rounded font-medium cursor-pointer disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-1"
                              style={{ background: ACCENT, color: "#ffffff" }}
                            >
                              {isBusy() ? "..." : "Merge"}
                            </button>
                            <button
                              type="button"
                              aria-label={`Discard branch ${item.branch}`}
                              disabled={isBusy()}
                              onClick={() => void handleDiscardWorktree(item)}
                              class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-1"
                              style={{
                                background: "rgba(194, 65, 79, 0.16)",
                                color: "var(--text-diff-delete-strong, #ef7a86)",
                                border: "1px solid rgba(194, 65, 79, 0.35)",
                              }}
                            >
                              Discard
                            </button>
                          </Show>
                          <Show when={!isPending()}>
                            <button
                              type="button"
                              aria-label={`Continue run ${item.name} in Home thread`}
                              onClick={() => continueBriefInHome(item)}
                              class="text-[10px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                              style={{ background: ACCENT, color: "#ffffff" }}
                            >
                              Continue
                            </button>
                          </Show>
                          <Show when={item.sessionID}>
                            {(sid) => (
                              <button
                                type="button"
                                aria-label={`Open run ${item.name} in Workspace`}
                                onClick={() => handleExpand(sid())}
                                class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                                style={{ color: "var(--text-weak, #9d9599)" }}
                              >
                                Open
                              </button>
                            )}
                          </Show>
                        </div>
                      </div>

                      <Show when={item.summary}>
                        <div class="text-[11px] line-clamp-2" style={{ color: "var(--text-weak, #9d9599)" }}>
                          {item.summary}
                        </div>
                      </Show>
                      <Show when={item.reason}>
                        <div class="text-[10px]" style={{ color: "var(--text-strong, #e0a464)" }}>
                          {item.reason}
                        </div>
                      </Show>

                      {/* Inline Monospace Unified Diff Viewer */}
                      <Show when={isDiffOpen()}>
                        <div
                          class="mt-1 rounded overflow-hidden select-text"
                          style={{
                            background: "var(--background-base, #0a090b)",
                            border: "1px solid var(--border-base, #332d36)",
                          }}
                        >
                          <Show
                            when={!diffLoading() && activeDiff()}
                            fallback={
                              <div
                                class="p-2 text-[11px]"
                                style={{ color: "var(--text-weak, #9d9599)", "font-family": FONT_MONO }}
                              >
                                Loading diff...
                              </div>
                            }
                          >
                            {(diffResult) => (
                              <Show
                                when={diffResult().ok}
                                fallback={
                                  <div class="p-2 text-[11px]" style={{ color: "var(--text-diff-delete-strong, #ef7a86)" }}>
                                    {!diffResult().ok ? (diffResult() as { ok: false; error: string }).error : ""}
                                  </div>
                                }
                              >
                                {(() => {
                                  const okDiff = () =>
                                    diffResult() as {
                                      ok: true
                                      branch: string
                                      base: string
                                      stat: string
                                      diff: string
                                      truncated: boolean
                                    }
                                  return (
                                    <div class="flex flex-col">
                                      <Show when={okDiff().stat}>
                                        <pre
                                          class="m-0 px-2 py-1.5 text-[10px] whitespace-pre-wrap overflow-x-auto"
                                          style={{
                                            color: "var(--text-weak, #9d9599)",
                                            "border-bottom": "1px solid var(--border-weak-base, #252128)",
                                            "font-family": FONT_MONO,
                                          }}
                                        >
                                          {okDiff().stat}
                                        </pre>
                                      </Show>
                                      <div
                                        class="overflow-auto px-2 py-1.5 text-[10px] leading-4"
                                        style={{ "max-height": "168px", "font-family": FONT_MONO }}
                                      >
                                        <Show
                                          when={okDiff().diff.trim().length > 0}
                                          fallback={
                                            <span style={{ color: "var(--text-weak, #9d9599)" }}>
                                              No diff lines compared to current HEAD.
                                            </span>
                                          }
                                        >
                                          <For each={okDiff().diff.split(/\r?\n/)}>
                                            {(line) => (
                                              <div class="whitespace-pre" style={diffLineStyle(line)}>
                                                {line || " "}
                                              </div>
                                            )}
                                          </For>
                                        </Show>
                                      </div>
                                      <Show when={okDiff().truncated}>
                                        <div
                                          class="px-2 py-1 text-[10px]"
                                          style={{
                                            color: "var(--text-strong, #e0a464)",
                                            "border-top": "1px solid var(--border-weak-base, #252128)",
                                          }}
                                        >
                                          Diff capped at 40 KB. Open in Workspace to review the full patch.
                                        </div>
                                      </Show>
                                    </div>
                                  )
                                })()}
                              </Show>
                            )}
                          </Show>
                        </div>
                      </Show>
                    </div>
                  )
                }}
              </For>
            </Show>
          </div>

          {/* Quick Presets */}
          <div class="flex flex-col gap-1.5">
            <h2 class="text-[11px] font-medium m-0" style={{ color: "var(--text-weak, #9d9599)" }}>
              Quick presets (local OS timer, read-only, zero cloud)
            </h2>
            <div class="grid grid-cols-1 gap-1.5">
              <For each={continuity()?.presets ?? []}>
                {(preset) => {
                  const enabled = () => activeScheduleNames().has(preset.id)
                  return (
                    <div
                      class="flex items-center justify-between gap-2 p-2 rounded"
                      style={{
                        background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                        border: "1px solid var(--border-weak-base, #252128)",
                      }}
                    >
                      <div class="min-w-0">
                        <div class="flex items-center gap-1.5">
                          <span class="text-xs font-medium" style={{ color: "var(--text-strong, #f4efe9)" }}>
                            {preset.name}
                          </span>
                          <span
                            class="text-[10px]"
                            style={{ color: "var(--text-weak, #9d9599)", "font-family": FONT_MONO }}
                          >
                            {preset.at}
                          </span>
                        </div>
                        <div class="text-[11px] truncate" style={{ color: "var(--text-weak, #9d9599)" }}>
                          {preset.description}
                        </div>
                      </div>
                      <div class="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          aria-label={`Run ${preset.name} now`}
                          onClick={() =>
                            void submitPrompt({
                              text: preset.prompt,
                              title: preset.name,
                              scope: preset.scope,
                              model: pulse()?.budget.defaultWatcherModel || undefined,
                              forceFresh: true,
                            })
                          }
                          class="text-[10px] px-2 py-1 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                          style={{
                            background: "var(--surface-base, rgba(255,255,255,0.05))",
                            color: "var(--text-base, #d8d3d0)",
                            border: "1px solid var(--border-weak-base, #252128)",
                          }}
                        >
                          Run now
                        </button>
                        <button
                          type="button"
                          aria-label={enabled() ? `${preset.name} scheduled` : `Enable ${preset.name}`}
                          onClick={() => void enablePreset(preset)}
                          class="text-[10px] px-2 py-1 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                          style={{
                            background: enabled() ? "rgba(47, 125, 79, 0.2)" : ACCENT,
                            color: enabled() ? "var(--text-diff-add-base, #7ccf95)" : "#ffffff",
                          }}
                        >
                          {enabled() ? "Scheduled" : "Enable"}
                        </button>
                      </div>
                    </div>
                  )
                }}
              </For>
            </div>
          </div>

          {/* Event Triggers Section */}
          <div class="flex flex-col gap-1.5">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-[11px] font-medium m-0" style={{ color: "var(--text-weak, #9d9599)" }}>
                Event triggers
              </h2>
              <button
                type="button"
                aria-expanded={triggerFormOpen()}
                onClick={() => setTriggerFormOpen(!triggerFormOpen())}
                class="text-[10px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                style={{
                  background: triggerFormOpen() ? ACCENT : "var(--surface-raised-base, rgba(255,255,255,0.05))",
                  color: triggerFormOpen() ? "#ffffff" : "var(--text-base, #d8d3d0)",
                  border: "1px solid var(--border-weak-base, #252128)",
                }}
              >
                {triggerFormOpen() ? "Close" : "+ Trigger"}
              </button>
            </div>

            <Show when={triggerFormOpen()}>
              <div
                class="p-2.5 rounded flex flex-col gap-2"
                style={{
                  background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                  border: "1px solid var(--border-base, #332d36)",
                }}
              >
                <div class="flex items-center gap-1.5 flex-wrap">
                  <For each={TRIGGER_TYPES}>
                    {(opt) => (
                      <button
                        type="button"
                        aria-pressed={triggerType() === opt.value}
                        onClick={() => setTriggerType(opt.value)}
                        class="text-[10px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                        style={{
                          background: triggerType() === opt.value ? ACCENT : "transparent",
                          color: triggerType() === opt.value ? "#ffffff" : "var(--text-weak, #9d9599)",
                          border: "1px solid var(--border-base, #332d36)",
                          "font-family": FONT_MONO,
                        }}
                      >
                        {opt.label}
                      </button>
                    )}
                  </For>
                </div>

                <div class="grid grid-cols-2 gap-1.5">
                  <input
                    type="text"
                    aria-label="Trigger name"
                    value={triggerName()}
                    onInput={(e) => setTriggerName(e.currentTarget.value)}
                    placeholder="Trigger name (e.g. Watch main)"
                    class="text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{
                      color: "var(--text-strong, #f4efe9)",
                      border: "1px solid var(--border-base, #332d36)",
                    }}
                  />
                  <Show when={triggerType() === "git-branch"}>
                    <input
                      type="text"
                      aria-label="Git branch filter"
                      value={triggerBranch()}
                      onInput={(e) => setTriggerBranch(e.currentTarget.value)}
                      placeholder="Branch (optional, e.g. main)"
                      class="text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                      style={{
                        color: "var(--text-base, #d8d3d0)",
                        border: "1px solid var(--border-base, #332d36)",
                        "font-family": FONT_MONO,
                      }}
                    />
                  </Show>
                  <Show when={triggerType() === "file-pattern"}>
                    <input
                      type="text"
                      aria-label="Relative file path inside watched folder"
                      value={triggerFilePath()}
                      onInput={(e) => setTriggerFilePath(e.currentTarget.value)}
                      placeholder="Relative file (e.g. package.json)"
                      class="text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                      style={{
                        color: "var(--text-base, #d8d3d0)",
                        border: "1px solid var(--border-base, #332d36)",
                        "font-family": FONT_MONO,
                      }}
                    />
                  </Show>
                  <Show when={triggerType() === "ci-failure"}>
                    <input
                      type="text"
                      aria-label="CI workflow name"
                      value={triggerWorkflow()}
                      onInput={(e) => setTriggerWorkflow(e.currentTarget.value)}
                      placeholder="Workflow (optional, e.g. ci.yml)"
                      class="text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                      style={{
                        color: "var(--text-base, #d8d3d0)",
                        border: "1px solid var(--border-base, #332d36)",
                        "font-family": FONT_MONO,
                      }}
                    />
                  </Show>
                </div>

                <Show when={triggerType() === "file-pattern"}>
                  <input
                    type="text"
                    aria-label="Optional regex pattern"
                    value={triggerPattern()}
                    onInput={(e) => setTriggerPattern(e.currentTarget.value)}
                    placeholder="Regex pattern (optional, e.g. TODO|FIXME)"
                    class="text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{
                      color: "var(--text-base, #d8d3d0)",
                      border: "1px solid var(--border-base, #332d36)",
                      "font-family": FONT_MONO,
                    }}
                  />
                </Show>

                <input
                  type="text"
                  aria-label="Trigger prompt"
                  value={triggerPrompt()}
                  onInput={(e) => setTriggerPrompt(e.currentTarget.value)}
                  placeholder="Prompt to run when trigger fires..."
                  class="text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                  style={{
                    color: "var(--text-strong, #f4efe9)",
                    border: "1px solid var(--border-base, #332d36)",
                  }}
                />

                <div class="flex items-center justify-between gap-1.5 flex-wrap">
                  <div class="flex items-center gap-1">
                    <For each={MINI_SCOPES}>
                      {(opt) => (
                        <button
                          type="button"
                          aria-pressed={triggerScope() === opt.value}
                          onClick={() => setTriggerScope(opt.value)}
                          class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                          style={{
                            background: triggerScope() === opt.value ? "rgba(116, 26, 80, 0.32)" : "transparent",
                            color: triggerScope() === opt.value ? "var(--text-strong, #fce8f3)" : "var(--text-weak, #9d9599)",
                            border: "1px solid var(--border-weak-base, #252128)",
                          }}
                        >
                          {opt.label}
                        </button>
                      )}
                    </For>
                  </div>

                  <div class="flex items-center gap-1.5">
                    <input
                      type="text"
                      aria-label="Optional trigger model"
                      value={triggerModel()}
                      onInput={(e) => setTriggerModel(e.currentTarget.value)}
                      placeholder="Model (optional)"
                      class="w-[130px] text-[11px] px-2 py-0.5 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                      style={{
                        color: "var(--text-base, #d8d3d0)",
                        border: "1px solid var(--border-base, #332d36)",
                        "font-family": FONT_MONO,
                      }}
                    />
                    <input
                      type="number"
                      aria-label="Cooldown seconds"
                      min="30"
                      max="86400"
                      value={triggerCooldown()}
                      onInput={(e) => setTriggerCooldown(e.currentTarget.value)}
                      title="Cooldown in seconds (30 to 86400)"
                      class="w-[62px] text-[11px] px-1.5 py-0.5 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                      style={{
                        color: "var(--text-base, #d8d3d0)",
                        border: "1px solid var(--border-base, #332d36)",
                        "font-family": FONT_MONO,
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => void handleSaveTrigger()}
                      class="px-2.5 py-1 rounded text-[11px] font-semibold cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                      style={{ background: ACCENT, color: "#ffffff" }}
                    >
                      Save Trigger
                    </button>
                  </div>
                </div>
              </div>
            </Show>

            <Show
              when={(pulse()?.triggers.length ?? 0) > 0}
              fallback={
                <div class="text-[11px]" style={{ color: "var(--text-weaker, #736c72)" }}>
                  No event triggers configured.
                </div>
              }
            >
              <For each={pulse()?.triggers ?? []}>
                {(trig) => (
                  <div
                    class="flex items-center justify-between gap-2 p-2 rounded"
                    style={{
                      background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                      border: "1px solid var(--border-weak-base, #252128)",
                    }}
                  >
                    <div class="min-w-0">
                      <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="text-xs font-medium" style={{ color: "var(--text-strong, #f4efe9)" }}>
                          {trig.name}
                        </span>
                        <span
                          class="text-[10px] px-1.5 py-0.5 rounded"
                          style={{
                            background: "rgba(116, 26, 80, 0.2)",
                            color: "var(--text-strong, #f2cde0)",
                            "font-family": FONT_MONO,
                          }}
                        >
                          {trig.type}
                        </span>
                        <span class="text-[10px]" style={{ color: "var(--text-weak, #9d9599)" }}>
                          {trig.scope}
                        </span>
                        <Show when={trig.model}>
                          <span
                            class="text-[10px]"
                            style={{ color: "var(--text-weak, #9d9599)", "font-family": FONT_MONO }}
                          >
                            {trig.model}
                          </span>
                        </Show>
                        <Show when={trig.branch || trig.filePath || trig.workflow}>
                          <span
                            class="text-[10px] truncate max-w-[140px]"
                            style={{ color: "var(--text-weaker, #736c72)", "font-family": FONT_MONO }}
                          >
                            {trig.branch || trig.filePath || trig.workflow}
                          </span>
                        </Show>
                      </div>
                      <div class="text-[11px] truncate" style={{ color: "var(--text-weak, #9d9599)" }}>
                        {trig.prompt}
                      </div>
                    </div>
                    <div class="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        aria-pressed={trig.enabled}
                        aria-label={`${trig.enabled ? "Disable" : "Enable"} trigger ${trig.name}`}
                        onClick={() => void handleToggleTrigger(trig)}
                        class="text-[10px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                        style={{
                          background: trig.enabled ? "rgba(47, 125, 79, 0.2)" : "var(--surface-base, rgba(255,255,255,0.05))",
                          color: trig.enabled ? "var(--text-diff-add-base, #7ccf95)" : "var(--text-weak, #9d9599)",
                          border: "1px solid var(--border-weak-base, #252128)",
                        }}
                      >
                        {trig.enabled ? "On" : "Off"}
                      </button>
                      <button
                        type="button"
                        aria-label={`Remove trigger ${trig.name}`}
                        onClick={() => void handleRemoveTrigger(trig)}
                        class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                        style={{ color: "var(--text-weak, #9d9599)" }}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                )}
              </For>
            </Show>
          </div>

          {/* Sanitized Bridges Strip (never exposes tokens or passwords) */}
          <div
            class="pt-2 flex items-center justify-between gap-2 flex-wrap"
            style={{ "border-top": "1px solid var(--border-weak-base, #252128)" }}
          >
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[10px] font-medium" style={{ color: "var(--text-weak, #9d9599)" }}>
                Bridges:
              </span>
              <For each={pulse()?.bridges ?? []}>
                {(bridge) => {
                  const ready = () => bridge.enabled && bridge.configured
                  return (
                    <span
                      class="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded"
                      title={
                        ready()
                          ? `${bridgeLabel(bridge.kind)} ready (${bridge.allowlistCount} allowed, env ${bridge.envVar})`
                          : `Configure via CLI: praex pulse bridge (${bridge.envVar})`
                      }
                      style={{
                        background: ready()
                          ? "rgba(47, 125, 79, 0.16)"
                          : "var(--surface-raised-base, rgba(255,255,255,0.04))",
                        color: ready() ? "var(--text-diff-add-base, #7ccf95)" : "var(--text-weak, #9d9599)",
                        border: "1px solid var(--border-weak-base, #252128)",
                      }}
                    >
                      <span>{bridgeLabel(bridge.kind)}</span>
                      <span style={{ color: ready() ? "var(--text-diff-add-base, #7ccf95)" : "var(--text-weaker, #736c72)" }}>
                        {ready() ? "Ready" : "Not configured"}
                      </span>
                    </span>
                  )
                }}
              </For>
            </div>
            <code
              class="text-[10px]"
              style={{ color: "var(--text-weaker, #736c72)", "font-family": FONT_MONO }}
            >
              praex pulse bridge
            </code>
          </div>
        </div>
      </Show>

      {/* INSPECTABLE MEMORY & PENDING QUEUE TAB */}
      <Show when={activePanel() === "memory"}>
        <div
          class="px-3 py-2.5 shrink-0 overflow-y-auto flex flex-col gap-2.5"
          style={{
            "max-height": actionNotice() || assistantText().length > 0 ? "320px" : "400px",
            background: "var(--surface-base, rgba(255,255,255,0.02))",
            "border-top": "1px solid var(--border-weak-base, #252128)",
          }}
        >
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-2 min-w-0">
              <h2 class="text-[11px] font-medium m-0" style={{ color: "var(--text-weak, #9d9599)" }}>
                Local memory ({pulse()?.memories.length ?? continuity()?.memory.count ?? 0})
              </h2>
              <span
                class="text-[10px] truncate max-w-[200px]"
                style={{ color: "var(--text-weaker, #736c72)", "font-family": FONT_MONO }}
              >
                ~/.local/share/praex/memory/
              </span>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={dreaming()}
                onClick={() => void handleDreamMemories()}
                class="text-[10px] px-2 py-0.5 rounded cursor-pointer disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-1"
                style={{
                  background: "var(--surface-raised-base, rgba(255,255,255,0.05))",
                  color: "var(--text-base, #d8d3d0)",
                  border: "1px solid var(--border-weak-base, #252128)",
                }}
              >
                {dreaming() ? "Scanning..." : "Scan Runs"}
              </button>
              <button
                type="button"
                aria-expanded={addMemoryOpen()}
                onClick={() => setAddMemoryOpen(!addMemoryOpen())}
                class="text-[10px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                style={{
                  background: addMemoryOpen() ? ACCENT : "var(--surface-raised-base, rgba(255,255,255,0.05))",
                  color: addMemoryOpen() ? "#ffffff" : "var(--text-base, #d8d3d0)",
                  border: "1px solid var(--border-weak-base, #252128)",
                }}
              >
                {addMemoryOpen() ? "Close" : "+ Add Memory"}
              </button>
            </div>
          </div>

          {/* Inline + Add Memory Form */}
          <Show when={addMemoryOpen()}>
            <div
              class="p-2.5 rounded flex flex-col gap-1.5"
              style={{
                background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                border: "1px solid var(--border-base, #332d36)",
              }}
            >
              <label for="pilot-new-mem-title" class="text-[10px]" style={{ color: "var(--text-weak, #9d9599)" }}>
                Title
              </label>
              <input
                id="pilot-new-mem-title"
                type="text"
                value={newMemoryTitle()}
                onInput={(e) => setNewMemoryTitle(e.currentTarget.value)}
                placeholder="Short memory title (e.g. Deploy convention)"
                class="text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                style={{
                  color: "var(--text-strong, #f4efe9)",
                  border: "1px solid var(--border-base, #332d36)",
                }}
              />
              <label for="pilot-new-mem-content" class="text-[10px]" style={{ color: "var(--text-weak, #9d9599)" }}>
                Fact to keep across sessions
              </label>
              <textarea
                id="pilot-new-mem-content"
                rows={2}
                value={newMemoryContent()}
                onInput={(e) => setNewMemoryContent(e.currentTarget.value)}
                placeholder="Write one durable preference, decision, or project fact..."
                class="text-xs px-2 py-1 rounded bg-transparent resize-none select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                style={{
                  color: "var(--text-base, #d8d3d0)",
                  border: "1px solid var(--border-base, #332d36)",
                }}
              />
              <div class="flex justify-end gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={() => setAddMemoryOpen(false)}
                  class="text-[11px] px-2 py-1 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                  style={{ color: "var(--text-weak, #9d9599)" }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleAddMemory()}
                  class="text-[11px] px-2.5 py-1 rounded font-semibold cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                  style={{ background: ACCENT, color: "#ffffff" }}
                >
                  Save Memory
                </button>
              </div>
            </div>
          </Show>

          {/* Pending Approval Queue */}
          <Show when={pendingMemoriesCount() > 0}>
            <div class="flex flex-col gap-1.5">
              <h3 class="text-[11px] font-medium m-0" style={{ color: "var(--text-strong, #e0a464)" }}>
                Pending approval queue ({pendingMemoriesCount()})
              </h3>
              <For each={pulse()?.pendingMemories ?? []}>
                {(item) => (
                  <div
                    class="p-2 rounded flex flex-col gap-1"
                    style={{
                      background: "rgba(224, 164, 100, 0.08)",
                      border: "1px solid rgba(224, 164, 100, 0.3)",
                    }}
                  >
                    <div class="flex items-center justify-between gap-2">
                      <div class="flex items-center gap-1.5 min-w-0">
                        <span class="text-xs font-medium truncate" style={{ color: "var(--text-strong, #f4efe9)" }}>
                          {item.title}
                        </span>
                        <span
                          class="text-[10px] px-1.5 py-0.5 rounded shrink-0"
                          style={{
                            background: "var(--surface-base, rgba(255,255,255,0.06))",
                            color: "var(--text-weak, #9d9599)",
                            "font-family": FONT_MONO,
                          }}
                        >
                          {item.source}
                        </span>
                      </div>
                      <div class="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          aria-label={`Approve pending memory ${item.title}`}
                          onClick={() => void handleApprovePendingMemory(item)}
                          class="text-[10px] px-2 py-0.5 rounded font-medium cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                          style={{ background: ACCENT, color: "#ffffff" }}
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          aria-label={`Reject pending memory ${item.title}`}
                          onClick={() => void handleRejectPendingMemory(item)}
                          class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                          style={{
                            background: "rgba(194, 65, 79, 0.16)",
                            color: "var(--text-diff-delete-strong, #ef7a86)",
                            border: "1px solid rgba(194, 65, 79, 0.35)",
                          }}
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                    <div class="text-[11px] select-text" style={{ color: "var(--text-base, #d8d3d0)" }}>
                      {item.content}
                    </div>
                    <Show when={item.reason}>
                      <div class="text-[10px]" style={{ color: "var(--text-weak, #9d9599)" }}>
                        {item.reason}
                      </div>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </Show>

          {/* Live Inspectable Memory List */}
          <Show
            when={(pulse()?.memories.length ?? 0) > 0}
            fallback={
              <div class="text-xs py-2" style={{ color: "var(--text-weak, #9d9599)" }}>
                No local memories saved yet. Click + Add Memory or Scan Runs to review proposals.
              </div>
            }
          >
            <div class="flex flex-col gap-1.5">
              <For each={pulse()?.memories ?? []}>
                {(mem) => {
                  const isEditing = () => editingMemorySlug() === mem.slug
                  return (
                    <div
                      class="p-2 rounded flex flex-col gap-1"
                      style={{
                        background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                        border: mem.pinned
                          ? "1px solid rgba(192, 52, 127, 0.36)"
                          : "1px solid var(--border-weak-base, #252128)",
                      }}
                    >
                      <Show
                        when={!isEditing()}
                        fallback={
                          <div class="flex flex-col gap-1.5">
                            <input
                              type="text"
                              aria-label={`Edit title for ${mem.slug}`}
                              value={editMemoryTitle()}
                              onInput={(e) => setEditMemoryTitle(e.currentTarget.value)}
                              class="text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                              style={{
                                color: "var(--text-strong, #f4efe9)",
                                border: "1px solid var(--border-base, #332d36)",
                              }}
                            />
                            <textarea
                              rows={3}
                              aria-label={`Edit content for ${mem.slug}`}
                              value={editMemoryContent()}
                              onInput={(e) => setEditMemoryContent(e.currentTarget.value)}
                              class="text-xs px-2 py-1 rounded bg-transparent resize-none select-text focus-visible:outline-2 focus-visible:outline-offset-1"
                              style={{
                                color: "var(--text-base, #d8d3d0)",
                                border: "1px solid var(--border-base, #332d36)",
                              }}
                            />
                            <div class="flex justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => setEditingMemorySlug(null)}
                                class="text-[10px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                                style={{ color: "var(--text-weak, #9d9599)" }}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleSaveEditedMemory(mem)}
                                class="text-[10px] px-2.5 py-0.5 rounded font-semibold cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                                style={{ background: ACCENT, color: "#ffffff" }}
                              >
                                Save
                              </button>
                            </div>
                          </div>
                        }
                      >
                        <div class="flex items-center justify-between gap-2">
                          <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
                            <Show when={mem.pinned}>
                              <span
                                class="text-[10px] px-1.5 py-0.5 rounded font-medium"
                                style={{ background: "rgba(116, 26, 80, 0.28)", color: "var(--text-strong, #f7d4e6)" }}
                              >
                                Pinned
                              </span>
                            </Show>
                            <span class="text-xs font-medium truncate" style={{ color: "var(--text-strong, #f4efe9)" }}>
                              {mem.title}
                            </span>
                            <span
                              class="text-[10px] px-1.5 py-0.5 rounded"
                              style={{
                                background: "var(--surface-base, rgba(255,255,255,0.05))",
                                color: "var(--text-weak, #9d9599)",
                                "font-family": FONT_MONO,
                              }}
                            >
                              {mem.source}
                            </span>
                          </div>
                          <div class="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              aria-label={`Edit memory ${mem.title}`}
                              onClick={() => startEditMemory(mem)}
                              class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                              style={{
                                background: "var(--surface-base, rgba(255,255,255,0.05))",
                                color: "var(--text-base, #d8d3d0)",
                                border: "1px solid var(--border-weak-base, #252128)",
                              }}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              aria-pressed={mem.pinned}
                              aria-label={`${mem.pinned ? "Unpin" : "Pin"} memory ${mem.title}`}
                              onClick={() => void handleToggleMemoryPin(mem)}
                              class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                              style={{
                                background: mem.pinned ? "rgba(116, 26, 80, 0.25)" : "transparent",
                                color: mem.pinned ? "var(--text-strong, #f7d4e6)" : "var(--text-weak, #9d9599)",
                                border: "1px solid var(--border-weak-base, #252128)",
                              }}
                            >
                              {mem.pinned ? "Unpin" : "Pin"}
                            </button>
                            <button
                              type="button"
                              aria-label={`Forget memory ${mem.title}`}
                              onClick={() => void handleForgetMemory(mem)}
                              class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                              style={{ color: "var(--text-diff-delete-strong, #ef7a86)" }}
                            >
                              Forget
                            </button>
                          </div>
                        </div>
                        <div
                          class="text-[11px] whitespace-pre-wrap break-words select-text"
                          style={{ color: "var(--text-weak, #9d9599)" }}
                        >
                          {mem.content}
                        </div>
                      </Show>
                    </div>
                  )
                }}
              </For>
            </div>
          </Show>
        </div>
      </Show>

      {/* PORTABLE LOCAL MINIS TAB */}
      <Show when={activePanel() === "minis"}>
        <div
          class="px-3 py-2.5 shrink-0 overflow-y-auto flex flex-col gap-1.5"
          style={{
            "max-height": "260px",
            background: "var(--surface-base, rgba(255,255,255,0.02))",
            "border-top": "1px solid var(--border-weak-base, #252128)",
          }}
        >
          <h2 class="text-[11px] font-medium m-0" style={{ color: "var(--text-weak, #9d9599)" }}>
            Portable Local Minis (~/.config/praex/skills, plain MIT Markdown)
          </h2>
          <Show
            when={(continuity()?.minis.length ?? 0) > 0}
            fallback={
              <div class="text-xs py-2" style={{ color: "var(--text-weak, #9d9599)" }}>
                No Local Minis saved yet. Run any task and click Save Mini, or enable a Pulse preset.
              </div>
            }
          >
            <For each={continuity()?.minis ?? []}>
              {(mini) => (
                <div
                  class="flex items-center justify-between gap-2 p-2 rounded"
                  style={{
                    background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                    border: "1px solid var(--border-weak-base, #252128)",
                  }}
                >
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="text-xs font-medium" style={{ color: "var(--text-strong, #f4efe9)" }}>
                        @{mini.name}
                      </span>
                      <span
                        class="text-[10px] px-1.5 py-0.5 rounded"
                        style={{
                          background: "rgba(116, 26, 80, 0.22)",
                          color: "var(--text-strong, #f2cde0)",
                        }}
                      >
                        {mini.scope}
                      </span>
                      <Show when={mini.model}>
                        <span
                          class="text-[10px] px-1.5 py-0.5 rounded"
                          style={{
                            background: "var(--surface-base, rgba(255,255,255,0.06))",
                            color: "var(--text-base, #d8d3d0)",
                            "font-family": FONT_MONO,
                          }}
                        >
                          {mini.model}
                        </span>
                      </Show>
                      <Show when={mini.schedule}>
                        <span
                          class="text-[10px]"
                          style={{ color: "var(--text-weak, #9d9599)", "font-family": FONT_MONO }}
                        >
                          {mini.schedule}
                        </span>
                      </Show>
                    </div>
                    <div class="text-[11px] truncate" style={{ color: "var(--text-weak, #9d9599)" }}>
                      {mini.description}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Run Mini ${mini.name}`}
                    onClick={() => runMiniNow(mini)}
                    class="text-[11px] px-2.5 py-1 rounded font-medium cursor-pointer shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{ background: ACCENT, color: "#ffffff" }}
                  >
                    Run
                  </button>
                </div>
              )}
            </For>
          </Show>
        </div>
      </Show>

      {/* Inline Trust Contract Permission Approval Card */}
      <Show when={run().permissions.length > 0}>
        <div
          class="px-3 py-2 shrink-0 flex flex-col gap-2"
          style={{
            background: "rgba(116, 26, 80, 0.18)",
            "border-top": `1px solid ${ACCENT}`,
          }}
        >
          <For each={run().permissions.slice(0, 1)}>
            {(card) => (
              <div class="flex flex-col gap-1.5">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-xs font-semibold" style={{ color: "var(--text-strong, #fce8f3)" }}>
                    Approval required: {card.permission}
                  </span>
                  <span
                    class="text-[11px] truncate max-w-[260px]"
                    style={{ color: "var(--text-base, #e5b8d0)", "font-family": FONT_MONO }}
                  >
                    {card.patterns.join(", ")}
                  </span>
                </div>
                <Show when={card.detail || card.risk}>
                  <div class="text-[11px] leading-4 select-text" style={{ color: "var(--text-strong, #f6d8e8)" }}>
                    {card.risk || card.detail}
                  </div>
                </Show>
                <div class="flex items-center gap-1.5 pt-0.5">
                  <button
                    type="button"
                    onClick={() => void replyPermission(card, "once")}
                    class="px-2.5 py-1 rounded text-[11px] font-semibold cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{ background: ACCENT, color: "#ffffff" }}
                  >
                    Allow once
                  </button>
                  <Show when={card.always.length}>
                    <button
                      type="button"
                      onClick={() => void replyPermission(card, "always")}
                      class="px-2.5 py-1 rounded text-[11px] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                      style={{
                        background: "var(--surface-raised-base, rgba(255,255,255,0.08))",
                        color: "var(--text-strong, #f8f4fa)",
                        border: "1px solid var(--border-base, rgba(255,255,255,0.18))",
                      }}
                    >
                      {card.permission === "desktop_act" ? `Allow ${card.always[0]}` : "Allow session"}
                    </button>
                  </Show>
                  <button
                    type="button"
                    onClick={() => void replyPermission(card, "reject")}
                    class="px-2.5 py-1 rounded text-[11px] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{
                      background: "rgba(194, 65, 79, 0.24)",
                      color: "var(--text-strong, #ffd6dd)",
                      border: "1px solid rgba(194, 65, 79, 0.5)",
                    }}
                  >
                    Deny
                  </button>
                </div>
              </div>
            )}
          </For>
        </div>
      </Show>

      {/* Live streaming tool rows, assistant output, and status notices */}
      <Show when={run().tools.length > 0 || assistantText().length > 0 || run().error || actionNotice()}>
        <div
          ref={outputRef}
          class="flex-1 min-h-0 overflow-y-auto px-3 py-2 flex flex-col gap-2 select-text"
          style={{ "border-top": "1px solid var(--border-weak-base, #252128)" }}
        >
          <Show when={run().tools.length > 0}>
            <div class="flex flex-col gap-1">
              <For each={run().tools}>
                {(tool) => (
                  <div class="flex items-center gap-2 text-[11px]">
                    <span
                      class="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{
                        background:
                          tool.status === "completed"
                            ? "#34b37e"
                            : tool.status === "error"
                              ? "#ef7a86"
                              : "#c0347f",
                      }}
                    />
                    <span class="truncate" style={{ color: "var(--text-weak, #9d9599)" }}>
                      {tool.label}
                    </span>
                  </div>
                )}
              </For>
            </div>
          </Show>

          <Show when={assistantText().length > 0}>
            <div
              class="text-[13px] leading-5 whitespace-pre-wrap break-words"
              style={{ color: "var(--text-strong, #f4efe9)" }}
            >
              {assistantText()}
            </div>
          </Show>

          <Show when={run().error}>
            <div
              role="alert"
              class="text-xs px-2 py-1.5 rounded"
              style={{ background: "rgba(194, 65, 79, 0.18)", color: "#ffc9d2" }}
            >
              {run().error}
            </div>
          </Show>

          <Show when={actionNotice()}>
            {(notice) => (
              <div
                role="status"
                aria-live="polite"
                class="text-xs px-2 py-1.5 rounded flex flex-col gap-1"
                style={{
                  background: notice().ok ? "rgba(47, 125, 79, 0.16)" : "rgba(194, 65, 79, 0.18)",
                  color: notice().ok ? "var(--text-diff-add-base, #7ccf95)" : "var(--text-diff-delete-strong, #ffd0d8)",
                }}
              >
                <span>{notice().text}</span>
                <Show when={notice().command}>
                  <code class="text-[11px] opacity-90 break-all" style={{ "font-family": FONT_MONO }}>
                    {notice().command}
                  </code>
                </Show>
              </div>
            )}
          </Show>
        </div>
      </Show>

      {/* Post-run repeatability strip: Save Mini / Schedule / Workspace / Reset */}
      <Show when={showPostActions()}>
        <div
          class="flex items-center justify-between gap-2 px-3 py-2 shrink-0"
          style={{
            background: "var(--surface-base, rgba(255,255,255,0.03))",
            "border-top": "1px solid var(--border-weak-base, #252128)",
          }}
        >
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              aria-expanded={drawer() === "skill"}
              onClick={() => {
                setActionNotice(null)
                setSkillOverwritePending(false)
                setSkillName(suggestSkillName(lastPrompt()))
                setSkillDescription("")
                setSkillScope("read-only")
                setSkillSchedule("")
                setSkillModel(pulse()?.budget.defaultWatcherModel ?? "")
                setDrawer(drawer() === "skill" ? "none" : "skill")
              }}
              class="text-[11px] px-2.5 py-1 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{
                background: drawer() === "skill" ? ACCENT : "var(--surface-raised-base, rgba(255,255,255,0.05))",
                color: drawer() === "skill" ? "#ffffff" : "var(--text-base, #d8d3d0)",
                border: "1px solid var(--border-weak-base, #252128)",
              }}
            >
              Save Mini
            </button>
            <button
              type="button"
              aria-expanded={drawer() === "schedule"}
              onClick={() => {
                setActionNotice(null)
                setScheduleName(suggestSkillName(lastPrompt()))
                setDrawer(drawer() === "schedule" ? "none" : "schedule")
              }}
              class="text-[11px] px-2.5 py-1 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{
                background: drawer() === "schedule" ? ACCENT : "var(--surface-raised-base, rgba(255,255,255,0.05))",
                color: drawer() === "schedule" ? "#ffffff" : "var(--text-base, #d8d3d0)",
                border: "1px solid var(--border-weak-base, #252128)",
              }}
            >
              Schedule
            </button>
            <button
              type="button"
              onClick={() => handleExpand()}
              class="text-[11px] px-2.5 py-1 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{
                background: "transparent",
                color: "var(--text-weak, #9d9599)",
              }}
            >
              Open in Workspace
            </button>
          </div>

          <button
            type="button"
            onClick={resetHud}
            class="text-[11px] px-2 py-1 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{ color: "var(--text-weak, #9d9599)" }}
          >
            {threadMode() === "home" ? "New Home" : "New"}
          </button>
        </div>
      </Show>

      {/* Inline Save as Portable Local Mini drawer (SKILL.md + scope + model + optional OS schedule) */}
      <Show when={drawer() === "skill"}>
        <div
          class="px-3 py-2.5 shrink-0 flex flex-col gap-2"
          style={{
            background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
            "border-top": "1px solid var(--border-weak-base, #252128)",
          }}
        >
          <div class="flex items-center gap-2">
            <input
              type="text"
              aria-label="Mini name"
              value={skillName()}
              onInput={(e) => {
                setSkillName(e.currentTarget.value)
                setSkillOverwritePending(false)
              }}
              placeholder="mini-name"
              class="flex-1 text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{
                color: "var(--text-strong, #f4efe9)",
                border: "1px solid var(--border-base, #332d36)",
              }}
            />
            <button
              type="button"
              onClick={() => void handleSaveMini(skillOverwritePending())}
              class="px-3 py-1 rounded text-xs font-semibold cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{ background: ACCENT, color: "#ffffff" }}
            >
              {skillOverwritePending() ? "Overwrite Mini" : "Save SKILL.md"}
            </button>
          </div>
          <input
            type="text"
            aria-label="Mini description"
            value={skillDescription()}
            onInput={(e) => setSkillDescription(e.currentTarget.value)}
            placeholder="Short description (optional)"
            class="text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
            style={{
              color: "var(--text-base, #d8d3d0)",
              border: "1px solid var(--border-weak-base, #252128)",
            }}
          />
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-1">
              <span class="text-[11px]" style={{ color: "var(--text-weak, #9d9599)" }}>
                Scope:
              </span>
              <For each={MINI_SCOPES}>
                {(opt) => (
                  <button
                    type="button"
                    aria-pressed={skillScope() === opt.value}
                    onClick={() => setSkillScope(opt.value)}
                    class="text-[10px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{
                      background: skillScope() === opt.value ? "rgba(116, 26, 80, 0.35)" : "transparent",
                      color: skillScope() === opt.value ? "var(--text-strong, #fce8f3)" : "var(--text-weak, #9d9599)",
                      border: "1px solid var(--border-base, #332d36)",
                    }}
                  >
                    {opt.label}
                  </button>
                )}
              </For>
            </div>
            <input
              type="text"
              aria-label="Optional Mini schedule"
              value={skillSchedule()}
              onInput={(e) => setSkillSchedule(e.currentTarget.value)}
              placeholder="Optional schedule (e.g. weekdays 08:30)"
              class="flex-1 min-w-[180px] text-[11px] px-2 py-0.5 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{
                color: "var(--text-base, #d8d3d0)",
                border: "1px solid var(--border-weak-base, #252128)",
                "font-family": FONT_MONO,
              }}
            />
          </div>
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-1 flex-wrap">
              <label for="pilot-mini-model" class="text-[11px]" style={{ color: "var(--text-weak, #9d9599)" }}>
                Model:
              </label>
              <For each={MODEL_CHIPS}>
                {(chip) => (
                  <button
                    type="button"
                    aria-pressed={skillModel() === chip.value}
                    onClick={() => setSkillModel(chip.value)}
                    class="text-[10px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                    style={{
                      background: skillModel() === chip.value ? "rgba(116, 26, 80, 0.35)" : "transparent",
                      color: skillModel() === chip.value ? "var(--text-strong, #fce8f3)" : "var(--text-weak, #9d9599)",
                      border: "1px solid var(--border-base, #332d36)",
                      "font-family": chip.value ? FONT_MONO : FONT_SANS,
                    }}
                  >
                    {chip.label}
                  </button>
                )}
              </For>
            </div>
            <input
              id="pilot-mini-model"
              type="text"
              value={skillModel()}
              onInput={(e) => setSkillModel(e.currentTarget.value)}
              placeholder="Default or provider/model"
              class="flex-1 min-w-[160px] text-[11px] px-2 py-0.5 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{
                color: "var(--text-base, #d8d3d0)",
                border: "1px solid var(--border-weak-base, #252128)",
                "font-family": FONT_MONO,
              }}
            />
          </div>
        </div>
      </Show>

      {/* Inline Schedule drawer */}
      <Show when={drawer() === "schedule"}>
        <div
          class="px-3 py-2.5 shrink-0 flex flex-col gap-2"
          style={{
            background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
            "border-top": "1px solid var(--border-weak-base, #252128)",
          }}
        >
          <div class="flex items-center gap-1.5 flex-wrap">
            <For each={SCHEDULE_PRESETS}>
              {(preset) => (
                <button
                  type="button"
                  aria-pressed={scheduleAt() === preset}
                  onClick={() => setScheduleAt(preset)}
                  class="text-[11px] px-2 py-0.5 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
                  style={{
                    background: scheduleAt() === preset ? "rgba(116, 26, 80, 0.35)" : "transparent",
                    color: scheduleAt() === preset ? "var(--text-strong, #fce8f3)" : "var(--text-weak, #9d9599)",
                    border: "1px solid var(--border-base, #332d36)",
                    "font-family": FONT_MONO,
                  }}
                >
                  {preset}
                </button>
              )}
            </For>
          </div>
          <div class="flex items-center gap-2">
            <input
              type="text"
              aria-label="Schedule expression"
              value={scheduleAt()}
              onInput={(e) => setScheduleAt(e.currentTarget.value)}
              placeholder='When to run (e.g. "weekdays 09:00")'
              class="flex-1 text-xs px-2 py-1 rounded bg-transparent select-text focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{
                color: "var(--text-strong, #f4efe9)",
                border: "1px solid var(--border-base, #332d36)",
                "font-family": FONT_MONO,
              }}
            />
            <button
              type="button"
              onClick={() => void handleSaveSchedule()}
              class="px-3 py-1 rounded text-xs font-semibold cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
              style={{ background: ACCENT, color: "#ffffff" }}
            >
              Create Schedule
            </button>
          </div>
        </div>
      </Show>
    </div>
  )
}
