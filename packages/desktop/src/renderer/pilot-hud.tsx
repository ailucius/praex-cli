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
  ServerReadyData,
} from "../preload/types"
import {
  applyPilotSseEvent,
  buildPilotPromptParts,
  buildSidecarUrl,
  createInitialPilotRunState,
  derivePilotStatusBadge,
  estimatePilotHudHeight,
  getPilotAssistantText,
  hydratePilotMessages,
  permissionRulesForScope,
  sidecarAuthHeader,
  suggestSkillName,
  type PilotPermissionCard,
  type PilotRunState,
} from "./pilot-hud-state"

type SpeechRecognitionEventLike = {
  results: ArrayLike<{
    isFinal: boolean
    0?: { transcript?: string }
  }>
}

type SpeechRecognitionLike = {
  continuous: boolean
  interimResults: boolean
  lang: string
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: ((event: { error?: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
}

function getSpeechCtor(): (new () => SpeechRecognitionLike) | undefined {
  const win = window as unknown as Record<string, unknown>
  const ctor =
    typeof win.webkitSpeechRecognition === "function" ? win.webkitSpeechRecognition : win.SpeechRecognition
  return typeof ctor === "function" ? (ctor as new () => SpeechRecognitionLike) : undefined
}

const SCHEDULE_PRESETS = ["weekdays 08:30", "weekdays 09:00", "daily 09:00", "every 4h", "every 6h"] as const
const MINI_SCOPES: ReadonlyArray<{ value: PilotMiniScope; label: string }> = [
  { value: "read-only", label: "Read-only" },
  { value: "workspace", label: "Workspace" },
  { value: "full", label: "Full" },
]

function formatRelativeAge(timestampMs: number): string {
  if (!timestampMs) return ""
  const diffMin = Math.max(0, Math.round((Date.now() - timestampMs) / 60_000))
  if (diffMin < 1) return "just now"
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.round(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  return `${Math.round(diffHr / 24)}d ago`
}

export function PilotHud(props: { sidecar: () => ServerReadyData | undefined }) {
  const [prompt, setPrompt] = createSignal("")
  const [lastPrompt, setLastPrompt] = createSignal("")
  const [directory, setDirectory] = createSignal("")
  const [threadMode, setThreadMode] = createSignal<"home" | "fresh">("home")
  const [continuity, setContinuity] = createSignal<PilotContinuitySnapshot | null>(null)
  const [activePanel, setActivePanel] = createSignal<"none" | "briefs" | "minis">("none")

  const [context, setContext] = createSignal<PilotContextSnapshot | null>(null)
  const [attachScreen, setAttachScreen] = createSignal<PilotScreenCapture | null>(null)
  const [attachWindow, setAttachWindow] = createSignal<PilotWindowCapture | null>(null)
  const [attachClipboardText, setAttachClipboardText] = createSignal<string | null>(null)
  const [attachClipboardImage, setAttachClipboardImage] = createSignal<PilotClipboardImage | null>(null)
  const [windowPickerOpen, setWindowPickerOpen] = createSignal(false)
  const [capturing, setCapturing] = createSignal(false)

  const [listening, setListening] = createSignal(false)
  const [voiceNote, setVoiceNote] = createSignal<string | null>(null)
  const speechAvailable = createMemo(() => Boolean(getSpeechCtor()))

  const [run, setRun] = createSignal<PilotRunState>(createInitialPilotRunState())
  const [drawer, setDrawer] = createSignal<"none" | "skill" | "schedule">("none")
  const [skillName, setSkillName] = createSignal("")
  const [skillDescription, setSkillDescription] = createSignal("")
  const [skillScope, setSkillScope] = createSignal<PilotMiniScope>("read-only")
  const [skillSchedule, setSkillSchedule] = createSignal("")
  const [skillOverwritePending, setSkillOverwritePending] = createSignal(false)
  const [scheduleAt, setScheduleAt] = createSignal("weekdays 09:00")
  const [scheduleName, setScheduleName] = createSignal("")
  const [actionNotice, setActionNotice] = createSignal<{ ok: boolean; text: string; command?: string } | null>(null)

  let inputRef: HTMLTextAreaElement | undefined
  let outputRef: HTMLDivElement | undefined
  let sseController: AbortController | null = null
  let recognition: SpeechRecognitionLike | null = null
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

  function focusInput() {
    requestAnimationFrame(() => {
      inputRef?.focus()
    })
  }

  function stopVoice() {
    if (recognition) {
      try {
        recognition.stop()
      } catch {}
      recognition = null
    }
    setListening(false)
  }

  function toggleVoice() {
    if (listening()) {
      stopVoice()
      return
    }
    const Ctor = getSpeechCtor()
    if (!Ctor) {
      setVoiceNote("Voice dictation is unavailable in this runtime. Type your command instead.")
      return
    }
    setVoiceNote(null)
    try {
      const rec = new Ctor()
      rec.continuous = true
      rec.interimResults = true
      rec.lang = navigator.language || "en-US"
      const base = prompt().trim()
      rec.onresult = (event) => {
        let spoken = ""
        for (let i = 0; i < event.results.length; i++) {
          const item = event.results[i]
          if (item?.[0]?.transcript) spoken += item[0].transcript
        }
        const combined = [base, spoken.trim()].filter(Boolean).join(" ")
        setPrompt(combined)
      }
      rec.onerror = (event) => {
        setVoiceNote(event.error ? `Voice error: ${event.error}` : "Voice capture stopped.")
        setListening(false)
        recognition = null
      }
      rec.onend = () => {
        setListening(false)
        recognition = null
      }
      recognition = rec
      setListening(true)
      rec.start()
    } catch {
      setVoiceNote("Could not start microphone dictation.")
      setListening(false)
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
        // Saved session was deleted or belongs to a different store: clear pointer cleanly.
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

  async function connectSse(server: ServerReadyData, dir: string) {
    closeSse()
    const controller = new AbortController()
    sseController = controller
    const headers: Record<string, string> = { Accept: "text/event-stream" }
    const auth = sidecarAuthHeader(server.username, server.password)
    if (auth) headers.Authorization = auth

    try {
      const res = await fetch(buildSidecarUrl(server.url, "/event", dir), {
        method: "GET",
        headers,
        signal: controller.signal,
      })
      if (!res.ok || !res.body) return
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""

      while (!controller.signal.aborted) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split(/\r?\n\r?\n/)
        buffer = frames.pop() ?? ""
        for (const frame of frames) {
          const dataLines = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
          if (dataLines.length === 0) continue
          try {
            const parsed = JSON.parse(dataLines.join("\n")) as {
              type?: string
              properties?: Record<string, unknown>
            }
            setRun((prev) => applyPilotSseEvent(prev, parsed))
          } catch {
            // Ignore heartbeat or non-JSON frames
          }
        }
      }
    } catch {
      // Aborted on stop/reset/close
    }
  }

  async function submitPrompt(override?: {
    text?: string
    title?: string
    dir?: string
    scope?: PilotMiniScope
    forceFresh?: boolean
  }) {
    const server = props.sidecar()
    if (!server) {
      setActionNotice({ ok: false, text: "Praex local server is still starting. Try again in a moment." })
      return
    }
    const text = (override?.text ?? prompt()).trim()
    const parts = buildPilotPromptParts({
      text,
      attachScreen: override ? null : attachScreen(),
      attachWindow: override ? null : attachWindow(),
      attachClipboardText: override ? null : attachClipboardText(),
      attachClipboardImage: override ? null : attachClipboardImage(),
    })
    if (parts.length === 0) return

    stopVoice()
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

      // Connect SSE stream before posting prompt_async so early deltas and permission prompts are never missed.
      void connectSse(server, dir)

      let promptRes = await fetch(
        buildSidecarUrl(server.url, `/session/${encodeURIComponent(sessionID)}/prompt_async`, dir),
        {
          method: "POST",
          headers,
          body: JSON.stringify({ parts }),
        },
      )

      // If a persisted Home session was removed externally, recover automatically with a fresh Home thread.
      if (promptRes.status === 404 && useHomeThread) {
        sessionID = await createSession()
        setRun({ ...createInitialPilotRunState(sessionID), status: "running" })
        promptRes = await fetch(
          buildSidecarUrl(server.url, `/session/${encodeURIComponent(sessionID)}/prompt_async`, dir),
          {
            method: "POST",
            headers,
            body: JSON.stringify({ parts }),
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
        setPrompt("")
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
    const result = await window.api.pilot.saveMini({
      name: skillName() || suggestSkillName(lastPrompt()),
      description: skillDescription().trim() || undefined,
      prompt: lastPrompt(),
      scope: skillScope(),
      schedule: skillSchedule().trim() || undefined,
      folder: directory().trim() || undefined,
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
    setActionNotice({
      ok: true,
      text: `Saved Mini @${result.skill.slug} (${skillScope()}) to ${result.skill.path}${schedSuffix}`,
    })
  }

  async function handleSaveSchedule() {
    const result = await window.api.pilot.saveSchedule({
      prompt: lastPrompt(),
      at: scheduleAt(),
      directory: directory(),
      name: scheduleName().trim() || undefined,
    })
    setActionNotice({ ok: result.ok, text: result.message, command: result.ok ? undefined : result.command })
    if (result.ok) {
      setDrawer("none")
      void refreshContinuity(false)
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
      overwrite: true,
    })
    void refreshContinuity(false)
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

  function runMiniNow(mini: PilotLocalMini) {
    void submitPrompt({
      text: mini.prompt,
      title: `Mini: @${mini.name}`,
      dir: mini.folder || directory(),
      scope: mini.scope,
      forceFresh: mini.scope === "read-only",
    })
  }

  function continueBriefInHome(brief: PilotBriefRun) {
    setThreadMode("home")
    setActivePanel("none")
    const summaryBlock = brief.summary ? `\n\nSummary:\n${brief.summary}` : ""
    setPrompt(`Follow up on scheduled run "${brief.name}" (${brief.result}).${summaryBlock}\n\nNext step: `)
    focusInput()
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
    stopVoice()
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
    if (activePanel() !== "none") {
      setActivePanel("none")
      return
    }
    if (drawer() !== "none") {
      setDrawer("none")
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
      toolCount: run().tools.length,
      answerLength: assistantText().length,
      permissionCount: run().permissions.length,
      hasError: Boolean(run().error || actionNotice()),
      showPostActions: showPostActions(),
      drawerOpen: drawer(),
    })
    void window.api.pilot.resize(targetHeight).catch(() => undefined)
  })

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
    void refreshClipboardAndWindows()
    focusInput()

    const unsubSummon = window.api.pilot.onSummon(() => {
      void refreshContinuity(true)
      void refreshClipboardAndWindows()
      focusInput()
    })
    window.addEventListener("keydown", handleGlobalKeyDown)

    onCleanup(() => {
      unsubSummon()
      window.removeEventListener("keydown", handleGlobalKeyDown)
      closeSse()
      stopVoice()
    })
  })

  const badgeDotColor = () => {
    const tone = statusBadge().tone
    if (tone === "active") return "#e84a7f"
    if (tone === "warn") return "#f0b429"
    if (tone === "busy") return "#c86ba3"
    if (tone === "error") return "#e05268"
    return "#34b37e"
  }

  return (
    <div
      class="flex flex-col h-dvh w-screen select-none overflow-hidden"
      style={{
        background: "var(--background-base, #141215)",
        color: "var(--text-base, #ece7ef)",
        border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.22))",
        "border-radius": "12px",
        "font-family": "var(--font-family-sans, Inter, system-ui, sans-serif)",
      }}
    >
      {/* Top draggable header */}
      <div
        class="flex items-center justify-between px-3 py-2 shrink-0 gap-2"
        style={{
          "-webkit-app-region": "drag",
          "border-bottom": "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.14))",
        }}
      >
        <div class="flex items-center gap-1.5 min-w-0">
          <span
            class="inline-flex items-center justify-center w-5 h-5 rounded text-xs font-semibold shrink-0"
            style={{ background: "#741a50", color: "#ffffff" }}
          >
            ~
          </span>
          <span class="text-xs font-semibold tracking-tight shrink-0" style={{ color: "var(--text-strong, #f8f6fa)" }}>
            Pilot
          </span>

          {/* Continuous Home thread vs Fresh scratch toggle */}
          <div
            class="inline-flex items-center rounded p-0.5 shrink-0"
            style={{
              "-webkit-app-region": "no-drag",
              background: "var(--surface-base, rgba(255,255,255,0.05))",
              border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.18))",
            }}
          >
            <button
              type="button"
              onClick={() => switchThreadMode("home")}
              title="One continuous Home thread synced across Pilot, Workspace, and /rc"
              class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer"
              style={{
                background: threadMode() === "home" ? "#741a50" : "transparent",
                color: threadMode() === "home" ? "#ffffff" : "var(--text-weak, #a69cac)",
              }}
            >
              Home
            </button>
            <button
              type="button"
              onClick={() => switchThreadMode("fresh")}
              title="Start a separate one-off session"
              class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer"
              style={{
                background: threadMode() === "fresh" ? "#741a50" : "transparent",
                color: threadMode() === "fresh" ? "#ffffff" : "var(--text-weak, #a69cac)",
              }}
            >
              Fresh
            </button>
          </div>

          <button
            type="button"
            onClick={() => void pickFolder()}
            title={directory() || "Choose working folder"}
            class="text-[11px] px-1.5 py-0.5 rounded truncate max-w-[130px] cursor-pointer"
            style={{
              "-webkit-app-region": "no-drag",
              background: "var(--surface-base, rgba(255,255,255,0.05))",
              color: "var(--text-weak, #a69cac)",
              border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.18))",
            }}
          >
            {shortDir()}
          </button>

          {/* Crisp single-phrase live status pill */}
          <span
            class="inline-flex items-center gap-1.5 text-[11px] px-2 py-0.5 rounded truncate"
            style={{
              background:
                statusBadge().tone === "active" || statusBadge().tone === "warn"
                  ? "rgba(180, 62, 112, 0.22)"
                  : "rgba(116, 26, 80, 0.14)",
              color:
                statusBadge().tone === "active" || statusBadge().tone === "warn"
                  ? "#f4b8d0"
                  : "var(--text-weak, #b4a9bc)",
            }}
          >
            <span class="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: badgeDotColor() }} />
            <span class="truncate">{statusBadge().label}</span>
          </span>
        </div>

        <div class="flex items-center gap-1 shrink-0" style={{ "-webkit-app-region": "no-drag" }}>
          <button
            type="button"
            onClick={() => {
              setWindowPickerOpen(false)
              setActivePanel(activePanel() === "briefs" ? "none" : "briefs")
              void refreshContinuity(false)
            }}
            title="Proactive Morning Briefs and scheduled watchers"
            class="text-[11px] px-2 py-1 rounded cursor-pointer inline-flex items-center gap-1"
            style={{
              background: activePanel() === "briefs" ? "#741a50" : "var(--surface-base, rgba(255,255,255,0.05))",
              color: activePanel() === "briefs" ? "#ffffff" : "var(--text-base, #e2dce7)",
              border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.18))",
            }}
          >
            Briefs
            <Show when={(continuity()?.recentRuns.length ?? 0) > 0}>
              <span class="w-1.5 h-1.5 rounded-full" style={{ background: "#34b37e" }} />
            </Show>
          </button>

          <button
            type="button"
            onClick={() => {
              setWindowPickerOpen(false)
              setActivePanel(activePanel() === "minis" ? "none" : "minis")
              void refreshContinuity(false)
            }}
            title="Portable local Minis (~/.config/praex/skills)"
            class="text-[11px] px-2 py-1 rounded cursor-pointer"
            style={{
              background: activePanel() === "minis" ? "#741a50" : "var(--surface-base, rgba(255,255,255,0.05))",
              color: activePanel() === "minis" ? "#ffffff" : "var(--text-base, #e2dce7)",
              border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.18))",
            }}
          >
            Minis{(continuity()?.minis.length ?? 0) > 0 ? ` (${continuity()!.minis.length})` : ""}
          </button>

          <button
            type="button"
            onClick={() => handleExpand()}
            title="Open full Praex workspace"
            class="text-[11px] px-2 py-1 rounded cursor-pointer"
            style={{
              background: "var(--surface-base, rgba(255,255,255,0.05))",
              color: "var(--text-base, #e2dce7)",
              border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.18))",
            }}
          >
            Workspace
          </button>
          <button
            type="button"
            onClick={() => void window.api.pilot.hide()}
            title="Hide Pilot (Esc)"
            class="text-[11px] px-1.5 py-1 rounded cursor-pointer"
            style={{
              background: "transparent",
              color: "var(--text-weak, #a69cac)",
            }}
          >
            Esc
          </button>
        </div>
      </div>

      {/* Main command input */}
      <div class="flex items-end gap-2 px-3 pt-2.5 pb-1.5 shrink-0">
        <textarea
          ref={inputRef}
          rows={1}
          value={prompt()}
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
          class="flex-1 resize-none bg-transparent outline-none text-[13px] leading-5 py-1 select-text"
          style={{
            color: "var(--text-strong, #faf8fc)",
            "max-height": "72px",
          }}
        />

        <button
          type="button"
          onClick={toggleVoice}
          title={
            speechAvailable()
              ? listening()
                ? "Stop voice dictation"
                : "Push to talk"
              : "Voice dictation unavailable in this runtime"
          }
          class="px-2.5 py-1.5 rounded text-xs font-medium cursor-pointer shrink-0"
          style={{
            background: listening() ? "#9c2250" : "var(--surface-base, rgba(255,255,255,0.06))",
            color: listening() ? "#ffffff" : "var(--text-base, #e2dce7)",
            border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.2))",
          }}
        >
          {listening() ? "Listening..." : "Mic"}
        </button>

        <Show
          when={isRunning()}
          fallback={
            <button
              type="button"
              onClick={() => void submitPrompt()}
              disabled={!prompt().trim() && !hasAttachments()}
              class="px-3 py-1.5 rounded text-xs font-semibold cursor-pointer shrink-0 disabled:opacity-40"
              style={{ background: "#741a50", color: "#ffffff" }}
            >
              Run
            </button>
          }
        >
          <button
            type="button"
            onClick={() => void abortRun()}
            class="px-3 py-1.5 rounded text-xs font-semibold cursor-pointer shrink-0"
            style={{ background: "#b3263e", color: "#ffffff" }}
          >
            Stop (Esc)
          </button>
        </Show>
      </div>

      {/* Explicit Context Chips Row (zero silent background capture) */}
      <div class="flex flex-wrap items-center gap-1.5 px-3 pb-2 shrink-0">
        <button
          type="button"
          onClick={() => void toggleScreenChip()}
          disabled={capturing()}
          class="text-[11px] px-2 py-0.5 rounded cursor-pointer"
          style={{
            background: attachScreen() ? "rgba(116, 26, 80, 0.28)" : "var(--surface-base, rgba(255,255,255,0.04))",
            color: attachScreen() ? "#f7d4e6" : "var(--text-weak, #a69cac)",
            border: attachScreen()
              ? "1px solid #8f2a64"
              : "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.16))",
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
          onClick={() => void toggleWindowPicker()}
          disabled={capturing()}
          class="text-[11px] px-2 py-0.5 rounded cursor-pointer"
          style={{
            background: attachWindow() ? "rgba(116, 26, 80, 0.28)" : "var(--surface-base, rgba(255,255,255,0.04))",
            color: attachWindow() ? "#f7d4e6" : "var(--text-weak, #a69cac)",
            border: attachWindow()
              ? "1px solid #8f2a64"
              : "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.16))",
          }}
        >
          {attachWindow() ? `Window: ${attachWindow()!.name.slice(0, 22)}` : "+ Window"}
        </button>

        <Show when={attachWindow()}>
          <button
            type="button"
            onClick={() => setAttachWindow(null)}
            class="text-[11px] px-1.5 py-0.5 rounded cursor-pointer"
            style={{ color: "var(--text-weak, #a69cac)" }}
            title="Remove window attachment"
          >
            x
          </button>
        </Show>

        <button
          type="button"
          onClick={() => void toggleClipboardChip()}
          class="text-[11px] px-2 py-0.5 rounded cursor-pointer"
          style={{
            background:
              attachClipboardText() || attachClipboardImage()
                ? "rgba(116, 26, 80, 0.28)"
                : "var(--surface-base, rgba(255,255,255,0.04))",
            color:
              attachClipboardText() || attachClipboardImage() ? "#f7d4e6" : "var(--text-weak, #a69cac)",
            border:
              attachClipboardText() || attachClipboardImage()
                ? "1px solid #8f2a64"
                : "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.16))",
          }}
        >
          {attachClipboardImage()
            ? "Clipboard image x"
            : attachClipboardText()
              ? `Clipboard (${attachClipboardText()!.length} chars) x`
              : "+ Clipboard"}
        </button>

        <Show when={voiceNote()}>
          <span class="text-[11px] ml-1" style={{ color: "#e5a3b8" }}>
            {voiceNote()}
          </span>
        </Show>
      </div>

      {/* Explicit thumbnail previews when screen/window/clipboard is attached */}
      <Show when={hasAttachments()}>
        <div
          class="flex items-center gap-2 px-3 py-1.5 shrink-0 overflow-x-auto"
          style={{ "border-top": "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.12))" }}
        >
          <Show when={attachScreen()}>
            {(shot) => (
              <div class="flex items-center gap-1.5 text-[11px] pr-2">
                <img
                  src={shot().dataUrl}
                  alt="Attached screen"
                  class="w-12 h-7 object-cover rounded"
                  style={{ border: "1px solid rgba(255,255,255,0.16)" }}
                />
                <span style={{ color: "var(--text-weak, #a69cac)" }}>{shot().displayName}</span>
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
                  style={{ border: "1px solid rgba(255,255,255,0.16)" }}
                />
                <span class="truncate max-w-[160px]" style={{ color: "var(--text-weak, #a69cac)" }}>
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
                  style={{ border: "1px solid rgba(255,255,255,0.16)" }}
                />
                <span style={{ color: "var(--text-weak, #a69cac)" }}>Clipboard</span>
              </div>
            )}
          </Show>
          <Show when={attachClipboardText() && !attachClipboardImage()}>
            <span class="text-[11px] truncate max-w-[340px]" style={{ color: "var(--text-weak, #a69cac)" }}>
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
            "border-top": "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.14))",
          }}
        >
          <div class="text-[11px] mb-1.5" style={{ color: "var(--text-weak, #a69cac)" }}>
            Choose a window to attach explicitly:
          </div>
          <Show
            when={(context()?.windows.length ?? 0) > 0}
            fallback={
              <div class="text-xs py-1" style={{ color: "var(--text-weak, #a69cac)" }}>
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
                    class="flex items-center gap-2 p-1.5 rounded text-left cursor-pointer"
                    style={{
                      background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                      border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.15))",
                    }}
                  >
                    <img src={win.thumbnailDataUrl} alt={win.name} class="w-10 h-6 object-cover rounded shrink-0" />
                    <span class="text-[11px] truncate" style={{ color: "var(--text-base, #e2dce7)" }}>
                      {win.name}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>

      {/* Proactive Morning Briefs & Watchers Panel */}
      <Show when={activePanel() === "briefs"}>
        <div
          class="px-3 py-2.5 shrink-0 overflow-y-auto flex flex-col gap-2.5"
          style={{
            "max-height": "236px",
            background: "var(--surface-base, rgba(255,255,255,0.03))",
            "border-top": "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.14))",
          }}
        >
          <Show when={(continuity()?.recentRuns.length ?? 0) > 0}>
            <div class="flex flex-col gap-1.5">
              <div class="text-[11px] font-medium" style={{ color: "var(--text-weak, #a69cac)" }}>
                Recent background briefs
              </div>
              <For each={(continuity()?.recentRuns ?? []).slice(0, 3)}>
                {(item) => (
                  <div
                    class="p-2 rounded flex flex-col gap-1"
                    style={{
                      background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                      border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.15))",
                    }}
                  >
                    <div class="flex items-center justify-between gap-2">
                      <div class="flex items-center gap-1.5 min-w-0">
                        <span
                          class="w-1.5 h-1.5 rounded-full shrink-0"
                          style={{
                            background:
                              item.result === "failed" || item.result === "timeout" ? "#e05268" : "#34b37e",
                          }}
                        />
                        <span class="text-xs font-medium truncate" style={{ color: "var(--text-strong, #f8f6fa)" }}>
                          {item.name}
                        </span>
                        <span class="text-[10px]" style={{ color: "var(--text-weak, #a69cac)" }}>
                          {formatRelativeAge(item.started)}
                        </span>
                      </div>
                      <div class="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => continueBriefInHome(item)}
                          class="text-[10px] px-2 py-0.5 rounded cursor-pointer"
                          style={{ background: "#741a50", color: "#ffffff" }}
                        >
                          Continue
                        </button>
                        <Show when={item.sessionID}>
                          {(sid) => (
                            <button
                              type="button"
                              onClick={() => handleExpand(sid())}
                              class="text-[10px] px-1.5 py-0.5 rounded cursor-pointer"
                              style={{ color: "var(--text-weak, #b4a9bc)" }}
                            >
                              Open
                            </button>
                          )}
                        </Show>
                      </div>
                    </div>
                    <Show when={item.summary}>
                      <div class="text-[11px] line-clamp-2" style={{ color: "var(--text-weak, #b4a9bc)" }}>
                        {item.summary}
                      </div>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </Show>

          <div class="flex flex-col gap-1.5">
            <div class="text-[11px] font-medium" style={{ color: "var(--text-weak, #a69cac)" }}>
              Local proactive watchers (OS timer, read-only, zero cloud)
            </div>
            <div class="grid grid-cols-1 gap-1.5">
              <For each={continuity()?.presets ?? []}>
                {(preset) => {
                  const enabled = () => activeScheduleNames().has(preset.id)
                  return (
                    <div
                      class="flex items-center justify-between gap-2 p-2 rounded"
                      style={{
                        background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                        border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.14))",
                      }}
                    >
                      <div class="min-w-0">
                        <div class="flex items-center gap-1.5">
                          <span class="text-xs font-medium" style={{ color: "var(--text-strong, #f8f6fa)" }}>
                            {preset.name}
                          </span>
                          <span class="text-[10px]" style={{ color: "var(--text-weak, #a69cac)" }}>
                            {preset.at}
                          </span>
                        </div>
                        <div class="text-[11px] truncate" style={{ color: "var(--text-weak, #a69cac)" }}>
                          {preset.description}
                        </div>
                      </div>
                      <div class="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            void submitPrompt({
                              text: preset.prompt,
                              title: preset.name,
                              scope: preset.scope,
                              forceFresh: true,
                            })
                          }
                          class="text-[10px] px-2 py-1 rounded cursor-pointer"
                          style={{
                            background: "var(--surface-base, rgba(255,255,255,0.06))",
                            color: "var(--text-base, #e2dce7)",
                            border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.2))",
                          }}
                        >
                          Run now
                        </button>
                        <button
                          type="button"
                          onClick={() => void enablePreset(preset)}
                          class="text-[10px] px-2 py-1 rounded cursor-pointer"
                          style={{
                            background: enabled() ? "rgba(52, 179, 126, 0.18)" : "#741a50",
                            color: enabled() ? "#a8f0cf" : "#ffffff",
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

          <Show when={continuity()?.memory}>
            {(mem) => (
              <div class="flex items-center justify-between text-[10px] pt-1" style={{ color: "var(--text-weak, #968b9d)" }}>
                <span>
                  Local memory: {mem().count} {mem().count === 1 ? "fact" : "facts"} (approval-gated)
                </span>
                <span class="truncate max-w-[260px]" title={mem().dir}>
                  {mem().dir}
                </span>
              </div>
            )}
          </Show>
        </div>
      </Show>

      {/* Portable Local Minis Panel */}
      <Show when={activePanel() === "minis"}>
        <div
          class="px-3 py-2.5 shrink-0 overflow-y-auto flex flex-col gap-1.5"
          style={{
            "max-height": "236px",
            background: "var(--surface-base, rgba(255,255,255,0.03))",
            "border-top": "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.14))",
          }}
        >
          <div class="text-[11px] font-medium" style={{ color: "var(--text-weak, #a69cac)" }}>
            Portable Local Minis (~/.config/praex/skills, plain MIT Markdown)
          </div>
          <Show
            when={(continuity()?.minis.length ?? 0) > 0}
            fallback={
              <div class="text-xs py-2" style={{ color: "var(--text-weak, #a69cac)" }}>
                No Local Minis saved yet. Run any task and click Save Mini, or enable a Brief preset.
              </div>
            }
          >
            <For each={continuity()?.minis ?? []}>
              {(mini) => (
                <div
                  class="flex items-center justify-between gap-2 p-2 rounded"
                  style={{
                    background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
                    border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.15))",
                  }}
                >
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5">
                      <span class="text-xs font-medium" style={{ color: "var(--text-strong, #f8f6fa)" }}>
                        @{mini.name}
                      </span>
                      <span
                        class="text-[10px] px-1.5 py-0.5 rounded"
                        style={{
                          background: "rgba(116, 26, 80, 0.22)",
                          color: "#f2cde0",
                        }}
                      >
                        {mini.scope}
                      </span>
                      <Show when={mini.schedule}>
                        <span class="text-[10px]" style={{ color: "var(--text-weak, #a69cac)" }}>
                          {mini.schedule}
                        </span>
                      </Show>
                    </div>
                    <div class="text-[11px] truncate" style={{ color: "var(--text-weak, #a69cac)" }}>
                      {mini.description}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => runMiniNow(mini)}
                    class="text-[11px] px-2.5 py-1 rounded font-medium cursor-pointer shrink-0"
                    style={{ background: "#741a50", color: "#ffffff" }}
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
            "border-top": "1px solid #8f2a64",
          }}
        >
          <For each={run().permissions.slice(0, 1)}>
            {(card) => (
              <div class="flex flex-col gap-1.5">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-xs font-semibold" style={{ color: "#fce8f3" }}>
                    Approval required: {card.permission}
                  </span>
                  <span class="text-[11px] truncate max-w-[260px]" style={{ color: "#e5b8d0" }}>
                    {card.patterns.join(", ")}
                  </span>
                </div>
                <Show when={card.detail || card.risk}>
                  <div class="text-[11px] leading-4 select-text" style={{ color: "#f6d8e8" }}>
                    {card.risk || card.detail}
                  </div>
                </Show>
                <div class="flex items-center gap-1.5 pt-0.5">
                  <button
                    type="button"
                    onClick={() => void replyPermission(card, "once")}
                    class="px-2.5 py-1 rounded text-[11px] font-semibold cursor-pointer"
                    style={{ background: "#741a50", color: "#ffffff" }}
                  >
                    Allow once
                  </button>
                  <button
                    type="button"
                    onClick={() => void replyPermission(card, "always")}
                    class="px-2.5 py-1 rounded text-[11px] cursor-pointer"
                    style={{
                      background: "var(--surface-raised-base, rgba(255,255,255,0.08))",
                      color: "#f8f4fa",
                      border: "1px solid rgba(255,255,255,0.18)",
                    }}
                  >
                    Allow session
                  </button>
                  <button
                    type="button"
                    onClick={() => void replyPermission(card, "reject")}
                    class="px-2.5 py-1 rounded text-[11px] cursor-pointer"
                    style={{
                      background: "rgba(179, 38, 62, 0.25)",
                      color: "#ffd6dd",
                      border: "1px solid rgba(179, 38, 62, 0.5)",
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

      {/* Live streaming tool rows and assistant output */}
      <Show when={run().tools.length > 0 || assistantText().length > 0 || run().error || actionNotice()}>
        <div
          ref={outputRef}
          class="flex-1 min-h-0 overflow-y-auto px-3 py-2 flex flex-col gap-2 select-text"
          style={{ "border-top": "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.14))" }}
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
                              ? "#e05268"
                              : "#c86ba3",
                      }}
                    />
                    <span class="truncate" style={{ color: "var(--text-weak, #b4a9bc)" }}>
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
              style={{ color: "var(--text-strong, #f6f2f8)" }}
            >
              {assistantText()}
            </div>
          </Show>

          <Show when={run().error}>
            <div class="text-xs px-2 py-1.5 rounded" style={{ background: "rgba(179,38,62,0.18)", color: "#ffc9d2" }}>
              {run().error}
            </div>
          </Show>

          <Show when={actionNotice()}>
            {(notice) => (
              <div
                class="text-xs px-2 py-1.5 rounded flex flex-col gap-1"
                style={{
                  background: notice().ok ? "rgba(52, 179, 126, 0.14)" : "rgba(179, 38, 62, 0.16)",
                  color: notice().ok ? "#a8f0cf" : "#ffd0d8",
                }}
              >
                <span>{notice().text}</span>
                <Show when={notice().command}>
                  <code class="text-[11px] opacity-90 break-all">{notice().command}</code>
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
            "border-top": "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.14))",
          }}
        >
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setActionNotice(null)
                setSkillOverwritePending(false)
                setSkillName(suggestSkillName(lastPrompt()))
                setSkillDescription("")
                setSkillScope("read-only")
                setSkillSchedule("")
                setDrawer(drawer() === "skill" ? "none" : "skill")
              }}
              class="text-[11px] px-2.5 py-1 rounded cursor-pointer"
              style={{
                background: drawer() === "skill" ? "#741a50" : "var(--surface-raised-base, rgba(255,255,255,0.06))",
                color: drawer() === "skill" ? "#ffffff" : "var(--text-base, #e2dce7)",
                border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.18))",
              }}
            >
              Save Mini
            </button>
            <button
              type="button"
              onClick={() => {
                setActionNotice(null)
                setScheduleName(suggestSkillName(lastPrompt()))
                setDrawer(drawer() === "schedule" ? "none" : "schedule")
              }}
              class="text-[11px] px-2.5 py-1 rounded cursor-pointer"
              style={{
                background: drawer() === "schedule" ? "#741a50" : "var(--surface-raised-base, rgba(255,255,255,0.06))",
                color: drawer() === "schedule" ? "#ffffff" : "var(--text-base, #e2dce7)",
                border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.18))",
              }}
            >
              Schedule
            </button>
            <button
              type="button"
              onClick={() => handleExpand()}
              class="text-[11px] px-2.5 py-1 rounded cursor-pointer"
              style={{
                background: "transparent",
                color: "var(--text-weak, #b4a9bc)",
              }}
            >
              Open in Workspace
            </button>
          </div>

          <button
            type="button"
            onClick={resetHud}
            class="text-[11px] px-2 py-1 rounded cursor-pointer"
            style={{ color: "var(--text-weak, #a69cac)" }}
          >
            {threadMode() === "home" ? "New Home" : "New"}
          </button>
        </div>
      </Show>

      {/* Inline Save as Portable Local Mini drawer (SKILL.md + scope + optional OS schedule) */}
      <Show when={drawer() === "skill"}>
        <div
          class="px-3 py-2.5 shrink-0 flex flex-col gap-2"
          style={{
            background: "var(--surface-raised-base, rgba(255,255,255,0.04))",
            "border-top": "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.16))",
          }}
        >
          <div class="flex items-center gap-2">
            <input
              type="text"
              value={skillName()}
              onInput={(e) => {
                setSkillName(e.currentTarget.value)
                setSkillOverwritePending(false)
              }}
              placeholder="mini-name"
              class="flex-1 text-xs px-2 py-1 rounded bg-transparent outline-none select-text"
              style={{
                color: "var(--text-strong, #faf8fc)",
                border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.25))",
              }}
            />
            <button
              type="button"
              onClick={() => void handleSaveMini(skillOverwritePending())}
              class="px-3 py-1 rounded text-xs font-semibold cursor-pointer"
              style={{ background: "#741a50", color: "#ffffff" }}
            >
              {skillOverwritePending() ? "Overwrite Mini" : "Save SKILL.md"}
            </button>
          </div>
          <input
            type="text"
            value={skillDescription()}
            onInput={(e) => setSkillDescription(e.currentTarget.value)}
            placeholder="Short description (optional)"
            class="text-xs px-2 py-1 rounded bg-transparent outline-none select-text"
            style={{
              color: "var(--text-base, #e2dce7)",
              border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.2))",
            }}
          />
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-1">
              <span class="text-[11px]" style={{ color: "var(--text-weak, #a69cac)" }}>
                Scope:
              </span>
              <For each={MINI_SCOPES}>
                {(opt) => (
                  <button
                    type="button"
                    onClick={() => setSkillScope(opt.value)}
                    class="text-[10px] px-2 py-0.5 rounded cursor-pointer"
                    style={{
                      background: skillScope() === opt.value ? "rgba(116, 26, 80, 0.35)" : "transparent",
                      color: skillScope() === opt.value ? "#fce8f3" : "var(--text-weak, #b4a9bc)",
                      border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.22))",
                    }}
                  >
                    {opt.label}
                  </button>
                )}
              </For>
            </div>
            <input
              type="text"
              value={skillSchedule()}
              onInput={(e) => setSkillSchedule(e.currentTarget.value)}
              placeholder="Optional schedule (e.g. weekdays 08:30)"
              class="flex-1 min-w-[180px] text-[11px] px-2 py-0.5 rounded bg-transparent outline-none select-text"
              style={{
                color: "var(--text-base, #e2dce7)",
                border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.2))",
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
            "border-top": "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.16))",
          }}
        >
          <div class="flex items-center gap-1.5 flex-wrap">
            <For each={SCHEDULE_PRESETS}>
              {(preset) => (
                <button
                  type="button"
                  onClick={() => setScheduleAt(preset)}
                  class="text-[11px] px-2 py-0.5 rounded cursor-pointer"
                  style={{
                    background: scheduleAt() === preset ? "rgba(116, 26, 80, 0.35)" : "transparent",
                    color: scheduleAt() === preset ? "#fce8f3" : "var(--text-weak, #b4a9bc)",
                    border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.22))",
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
              value={scheduleAt()}
              onInput={(e) => setScheduleAt(e.currentTarget.value)}
              placeholder='When to run (e.g. "weekdays 09:00")'
              class="flex-1 text-xs px-2 py-1 rounded bg-transparent outline-none select-text"
              style={{
                color: "var(--text-strong, #faf8fc)",
                border: "1px solid var(--border-weak-base, rgba(160, 145, 170, 0.25))",
              }}
            />
            <button
              type="button"
              onClick={() => void handleSaveSchedule()}
              class="px-3 py-1 rounded text-xs font-semibold cursor-pointer"
              style={{ background: "#741a50", color: "#ffffff" }}
            >
              Create Schedule
            </button>
          </div>
        </div>
      </Show>
    </div>
  )
}
