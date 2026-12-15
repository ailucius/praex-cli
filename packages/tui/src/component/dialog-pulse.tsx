import { ScrollBoxRenderable, TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { selectedForeground, useTheme } from "../context/theme"
import { useSDK } from "../context/sdk"
import { useBindings } from "../keymap"
import { HairlineGutter } from "../ui/border"
import { useDialog } from "../ui/dialog"

export type PulseBudgetPolicy = {
  dailyBudgetUsd: number | null
  maxRunsPerDay: number | null
  defaultWatcherModel?: string
}

export type PulseRunItem = {
  name: string
  started: number
  ended: number
  result: string
  sessionID: string | null
  branch: string | null
  filesChanged: number
  summary: string
  dir?: string
  model?: string
  costUsd?: number
  source?: string
  scope?: string
  reason?: string
  approvalStatus: "pending" | "merged" | "discarded" | "none"
}

export type PulseTriggerItem = {
  id: string
  name: string
  enabled: boolean
  type: string
  dir: string
  prompt: string
  scope: string
  model?: string
  cooldownSec: number
}

export type PulseBridgeItem = {
  kind: "telegram" | "slack" | "imap"
  enabled: boolean
  configured: boolean
  allowlistCount: number
  envVar: string
  target?: string
}

export type PulseMemoryItem = {
  slug: string
  title: string
  content: string
  pinned: boolean
  source?: string
  updatedAt?: string
}

export type PulsePendingMemoryItem = {
  id: string
  slug: string
  title: string
  content: string
  source: string
  createdAt: number
  reason?: string
}

export type PulseSnapshot = {
  budget: PulseBudgetPolicy
  today: {
    runs: number
    costUsd: number
    skipped: number
    overBudget: boolean
    reason?: string
  }
  daemon: {
    running: boolean
    installed: boolean
    stale: boolean
    pid?: number
    lastTickAt?: number
    pollIntervalSec?: number
  }
  runs: PulseRunItem[]
  triggers: PulseTriggerItem[]
  bridges: PulseBridgeItem[]
  memories: PulseMemoryItem[]
  pendingMemories: PulsePendingMemoryItem[]
}

export type PulseDiffResult = {
  ok: boolean
  stat: string
  diff: string
  files: string[]
  baseBranch: string
  truncated?: boolean
  error?: string
}

type PulseTab = "activity" | "memory" | "controls"
type NoticeTone = "info" | "success" | "error"
type Notice = { text: string; tone: NoticeTone }
type MemoryRow =
  | { kind: "pending"; item: PulsePendingMemoryItem }
  | { kind: "live"; item: PulseMemoryItem }

const TABS: readonly { id: PulseTab; key: string; label: string }[] = [
  { id: "activity", key: "1", label: "Activity" },
  { id: "memory", key: "2", label: "Memory" },
  { id: "controls", key: "3", label: "Controls" },
]

export const BUDGET_PRESETS: readonly { label: string; value: number | null }[] = [
  { label: "$0 local-only", value: 0 },
  { label: "$2", value: 2 },
  { label: "$10", value: 10 },
  { label: "Unlimited", value: null },
]

export function formatBudgetCap(dailyBudgetUsd: number | null): string {
  if (dailyBudgetUsd === null) return "Unlimited"
  if (dailyBudgetUsd === 0) return "$0 local-only"
  return `$${dailyBudgetUsd.toFixed(2)}`
}

export function nextBudgetPreset(current: number | null): { label: string; value: number | null } {
  const idx = BUDGET_PRESETS.findIndex((p) => p.value === current)
  if (idx === -1) return BUDGET_PRESETS[0]!
  return BUDGET_PRESETS[(idx + 1) % BUDGET_PRESETS.length]!
}

export function formatCost(costUsd?: number): string {
  const n = typeof costUsd === "number" && Number.isFinite(costUsd) ? costUsd : 0
  return n < 0.01 && n > 0 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`
}

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

function formatTime(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function clip(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim()
  if (oneLine.length <= max) return oneLine
  return oneLine.slice(0, Math.max(0, max - 3)).trimEnd() + "..."
}

function bridgeTitle(kind: PulseBridgeItem["kind"]): string {
  if (kind === "telegram") return "Telegram"
  if (kind === "slack") return "Slack"
  return "IMAP"
}

const MAX_INLINE_DIFF_LINES = 50

export function DialogPulse() {
  const dialog = useDialog()
  const sdk = useSDK()
  const { theme } = useTheme()
  const dimensions = useTerminalDimensions()

  const [tab, setTab] = createSignal<PulseTab>("activity")
  const [snapshot, setSnapshot] = createSignal<PulseSnapshot | null>(null)
  const [loading, setLoading] = createSignal(true)
  const [busy, setBusy] = createSignal(false)
  const [notice, setNotice] = createSignal<Notice | null>(null)

  const [runIndex, setRunIndex] = createSignal(0)
  const [memIndex, setMemIndex] = createSignal(0)
  const [triggerIndex, setTriggerIndex] = createSignal(0)

  const [openDiffKey, setOpenDiffKey] = createSignal<string | null>(null)
  const [diffData, setDiffData] = createSignal<PulseDiffResult | null>(null)
  const [diffLoading, setDiffLoading] = createSignal(false)

  let scroll: ScrollBoxRenderable | undefined
  let mounted = true

  onMount(() => {
    dialog.setSize("large")
    void refresh(false)
  })

  onCleanup(() => {
    mounted = false
  })

  const memoryRows = createMemo<MemoryRow[]>(() => {
    const snap = snapshot()
    if (!snap) return []
    return [
      ...snap.pendingMemories.map((item): MemoryRow => ({ kind: "pending", item })),
      ...snap.memories.map((item): MemoryRow => ({ kind: "live", item })),
    ]
  })

  // Keep list indices within bounds when snapshot refreshes.
  createEffect(() => {
    const runsLen = snapshot()?.runs.length ?? 0
    if (runsLen === 0) setRunIndex(0)
    else if (runIndex() >= runsLen) setRunIndex(runsLen - 1)
  })

  createEffect(() => {
    const memLen = memoryRows().length
    if (memLen === 0) setMemIndex(0)
    else if (memIndex() >= memLen) setMemIndex(memLen - 1)
  })

  createEffect(() => {
    const trigLen = snapshot()?.triggers.length ?? 0
    if (trigLen === 0) setTriggerIndex(0)
    else if (triggerIndex() >= trigLen) setTriggerIndex(trigLen - 1)
  })

  const showNotice = (text: string, tone: NoticeTone = "info") => {
    if (!mounted) return
    setNotice({ text, tone })
  }

  const switchTab = (next: PulseTab) => {
    setTab(next)
    if (scroll && !scroll.isDestroyed) scroll.scrollTo(0)
  }

  const stepTab = (dir: -1 | 1) => {
    const idx = TABS.findIndex((t) => t.id === tab())
    const next = TABS[(idx + dir + TABS.length) % TABS.length]!
    switchTab(next.id)
  }

  async function refresh(announce = false) {
    if (!mounted) return
    if (!snapshot()) setLoading(true)
    try {
      const res = await sdk.fetch(`${sdk.url}/praex/pulse/snapshot`)
      const data = (await res.json().catch(() => null)) as PulseSnapshot | { ok?: false; error?: string } | null
      if (!mounted) return
      if (!res.ok || !data || !("budget" in data)) {
        const msg =
          data && "error" in data && typeof data.error === "string"
            ? data.error
            : `Failed to load Pulse snapshot (${res.status}).`
        showNotice(msg, "error")
        return
      }
      setSnapshot(data)
      if (announce) showNotice("Refreshed Pulse snapshot.", "info")
    } catch (err) {
      if (!mounted) return
      showNotice(err instanceof Error ? err.message : "Could not reach Pulse API.", "error")
    } finally {
      if (mounted) setLoading(false)
    }
  }

  async function postPulse(endpoint: string, payload: Record<string, unknown>) {
    const res = await sdk.fetch(`${sdk.url}${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
    return { ok: res.ok, status: res.status, data }
  }

  function runKey(run: PulseRunItem): string {
    return `${run.name}:${run.started}:${run.branch ?? ""}`
  }

  async function toggleRunDiff() {
    const runs = snapshot()?.runs ?? []
    const run = runs[runIndex()]
    if (!run) return
    if (!run.branch) {
      showNotice("Selected run did not create a branch.", "info")
      return
    }
    const key = runKey(run)
    if (openDiffKey() === key) {
      setOpenDiffKey(null)
      setDiffData(null)
      return
    }
    const dir = run.dir || sdk.directory
    if (!dir) {
      showNotice("No workspace folder recorded for this run.", "error")
      return
    }
    setOpenDiffKey(key)
    setDiffData(null)
    setDiffLoading(true)
    try {
      const qs = `dir=${encodeURIComponent(dir)}&branch=${encodeURIComponent(run.branch)}`
      const res = await sdk.fetch(`${sdk.url}/praex/pulse/diff?${qs}`)
      const data = (await res.json().catch(() => null)) as PulseDiffResult | null
      if (!mounted) return
      if (!res.ok || !data || !data.ok) {
        setOpenDiffKey(null)
        showNotice(data?.error ?? `Could not load diff (${res.status}).`, "error")
        return
      }
      setDiffData(data)
    } catch (err) {
      if (!mounted) return
      setOpenDiffKey(null)
      showNotice(err instanceof Error ? err.message : "Failed to fetch diff.", "error")
    } finally {
      if (mounted) setDiffLoading(false)
    }
  }

  async function approveSelectedRun() {
    if (busy()) return
    const run = snapshot()?.runs[runIndex()]
    if (!run || !run.branch || run.approvalStatus !== "pending") {
      showNotice("Select a run with a pending branch to approve.", "info")
      return
    }
    const dir = run.dir || sdk.directory
    if (!dir) {
      showNotice("No workspace folder recorded for this branch.", "error")
      return
    }
    setBusy(true)
    try {
      const { ok, data } = await postPulse("/praex/pulse/approve", { dir, branch: run.branch })
      if (!mounted) return
      if (!ok || !data?.ok) {
        showNotice(typeof data?.error === "string" ? data.error : "Failed to merge branch.", "error")
        return
      }
      setOpenDiffKey(null)
      setDiffData(null)
      const mergedInto = typeof data.mergedInto === "string" ? ` into ${data.mergedInto}` : ""
      showNotice(`Merged branch ${run.branch}${mergedInto}.`, "success")
      await refresh(false)
    } catch (err) {
      if (mounted) showNotice(err instanceof Error ? err.message : "Failed to merge branch.", "error")
    } finally {
      if (mounted) setBusy(false)
    }
  }

  async function discardSelectedRun() {
    if (busy()) return
    const run = snapshot()?.runs[runIndex()]
    if (!run || !run.branch || run.approvalStatus !== "pending") {
      showNotice("Select a run with a pending branch to discard.", "info")
      return
    }
    const dir = run.dir || sdk.directory
    if (!dir) {
      showNotice("No workspace folder recorded for this branch.", "error")
      return
    }
    setBusy(true)
    try {
      const { ok, data } = await postPulse("/praex/pulse/discard", { dir, branch: run.branch })
      if (!mounted) return
      if (!ok || !data?.ok) {
        showNotice(typeof data?.error === "string" ? data.error : "Failed to discard branch.", "error")
        return
      }
      setOpenDiffKey(null)
      setDiffData(null)
      showNotice(`Discarded branch ${run.branch}.`, "info")
      await refresh(false)
    } catch (err) {
      if (mounted) showNotice(err instanceof Error ? err.message : "Failed to discard branch.", "error")
    } finally {
      if (mounted) setBusy(false)
    }
  }

  async function approveSelectedMemory() {
    if (busy()) return
    const row = memoryRows()[memIndex()]
    if (!row || row.kind !== "pending") {
      showNotice("Select a pending proposal to approve.", "info")
      return
    }
    setBusy(true)
    try {
      const { ok, data } = await postPulse("/praex/pulse/memory/pending/approve", { id: row.item.id })
      if (!mounted) return
      if (!ok || !data?.ok) {
        showNotice(typeof data?.error === "string" ? data.error : "Failed to approve memory.", "error")
        return
      }
      showNotice(`Approved memory "${row.item.title}".`, "success")
      await refresh(false)
    } catch (err) {
      if (mounted) showNotice(err instanceof Error ? err.message : "Failed to approve memory.", "error")
    } finally {
      if (mounted) setBusy(false)
    }
  }

  async function rejectSelectedMemory() {
    if (busy()) return
    const row = memoryRows()[memIndex()]
    if (!row || row.kind !== "pending") {
      showNotice("Select a pending proposal to reject.", "info")
      return
    }
    setBusy(true)
    try {
      const { ok, data } = await postPulse("/praex/pulse/memory/pending/reject", { id: row.item.id })
      if (!mounted) return
      if (!ok || !data?.ok) {
        showNotice(typeof data?.error === "string" ? data.error : "Failed to reject proposal.", "error")
        return
      }
      showNotice(`Rejected proposal "${row.item.title}".`, "info")
      await refresh(false)
    } catch (err) {
      if (mounted) showNotice(err instanceof Error ? err.message : "Failed to reject proposal.", "error")
    } finally {
      if (mounted) setBusy(false)
    }
  }

  async function togglePinSelectedMemory() {
    if (busy()) return
    const row = memoryRows()[memIndex()]
    if (!row || row.kind !== "live") {
      showNotice("Select a live memory to pin or unpin.", "info")
      return
    }
    const nextPinned = !row.item.pinned
    setBusy(true)
    try {
      const { ok, data } = await postPulse("/praex/pulse/memory/pin", {
        slug: row.item.slug,
        pinned: nextPinned,
      })
      if (!mounted) return
      if (!ok || !data?.ok) {
        showNotice(typeof data?.error === "string" ? data.error : "Failed to update pin.", "error")
        return
      }
      showNotice(`${nextPinned ? "Pinned" : "Unpinned"} memory "${row.item.slug}".`, "success")
      await refresh(false)
    } catch (err) {
      if (mounted) showNotice(err instanceof Error ? err.message : "Failed to update pin.", "error")
    } finally {
      if (mounted) setBusy(false)
    }
  }

  async function forgetSelectedMemory() {
    if (busy()) return
    const row = memoryRows()[memIndex()]
    if (!row || row.kind !== "live") {
      showNotice("Select a live memory to forget.", "info")
      return
    }
    setBusy(true)
    try {
      const { ok, data } = await postPulse("/praex/pulse/memory/forget", { slug: row.item.slug })
      if (!mounted) return
      if (!ok || !data?.ok) {
        showNotice(typeof data?.error === "string" ? data.error : "Failed to forget memory.", "error")
        return
      }
      showNotice(`Forgot memory "${row.item.slug}".`, "info")
      await refresh(false)
    } catch (err) {
      if (mounted) showNotice(err instanceof Error ? err.message : "Failed to forget memory.", "error")
    } finally {
      if (mounted) setBusy(false)
    }
  }

  async function scanRunsForMemory() {
    if (busy()) return
    setBusy(true)
    try {
      const { ok, data } = await postPulse("/praex/pulse/memory/dream", {})
      if (!mounted) return
      if (!ok || !data?.ok) {
        showNotice(typeof data?.error === "string" ? data.error : "Failed to scan runs.", "error")
        return
      }
      const count = Array.isArray(data.proposed) ? data.proposed.length : 0
      showNotice(
        count > 0 ? `Queued ${count} pending memory proposal(s).` : "No new recurring observations found.",
        count > 0 ? "success" : "info",
      )
      await refresh(false)
    } catch (err) {
      if (mounted) showNotice(err instanceof Error ? err.message : "Failed to scan runs.", "error")
    } finally {
      if (mounted) setBusy(false)
    }
  }

  async function setBudgetCap(dailyBudgetUsd: number | null, label?: string) {
    if (busy()) return
    setBusy(true)
    try {
      const { ok, data } = await postPulse("/praex/pulse/budget", { dailyBudgetUsd })
      if (!mounted) return
      if (!ok || !data?.ok) {
        showNotice(typeof data?.error === "string" ? data.error : "Failed to update budget.", "error")
        return
      }
      showNotice(`Daily budget set to ${label ?? formatBudgetCap(dailyBudgetUsd)}.`, "success")
      await refresh(false)
    } catch (err) {
      if (mounted) showNotice(err instanceof Error ? err.message : "Failed to update budget.", "error")
    } finally {
      if (mounted) setBusy(false)
    }
  }

  async function cycleBudgetCap() {
    const current = snapshot()?.budget.dailyBudgetUsd ?? null
    const next = nextBudgetPreset(current)
    await setBudgetCap(next.value, next.label)
  }

  async function toggleSelectedTrigger() {
    if (busy()) return
    const trigger = snapshot()?.triggers[triggerIndex()]
    if (!trigger) {
      showNotice("No trigger selected to toggle.", "info")
      return
    }
    const nextEnabled = !trigger.enabled
    setBusy(true)
    try {
      const { ok, data } = await postPulse("/praex/pulse/trigger/toggle", {
        id: trigger.id,
        enabled: nextEnabled,
      })
      if (!mounted) return
      if (!ok || !data?.ok) {
        showNotice(typeof data?.error === "string" ? data.error : "Failed to toggle trigger.", "error")
        return
      }
      showNotice(`${nextEnabled ? "Enabled" : "Disabled"} trigger "${trigger.id}".`, "success")
      await refresh(false)
    } catch (err) {
      if (mounted) showNotice(err instanceof Error ? err.message : "Failed to toggle trigger.", "error")
    } finally {
      if (mounted) setBusy(false)
    }
  }

  function moveSelection(delta: -1 | 1) {
    if (tab() === "activity") {
      const len = snapshot()?.runs.length ?? 0
      if (len === 0) return
      setRunIndex((i) => (i + delta + len) % len)
      return
    }
    if (tab() === "memory") {
      const len = memoryRows().length
      if (len === 0) return
      setMemIndex((i) => (i + delta + len) % len)
      return
    }
    const len = snapshot()?.triggers.length ?? 0
    if (len === 0) return
    setTriggerIndex((i) => (i + delta + len) % len)
  }

  useBindings(() => ({
    bindings: [
      { key: "1", desc: "Pulse Activity tab", group: "Dialog", cmd: () => switchTab("activity") },
      { key: "2", desc: "Pulse Memory tab", group: "Dialog", cmd: () => switchTab("memory") },
      { key: "3", desc: "Pulse Controls tab", group: "Dialog", cmd: () => switchTab("controls") },
      { key: "left", desc: "Previous Pulse tab", group: "Dialog", cmd: () => stepTab(-1) },
      { key: "right", desc: "Next Pulse tab", group: "Dialog", cmd: () => stepTab(1) },
      { key: "tab", desc: "Next Pulse tab", group: "Dialog", cmd: () => stepTab(1) },
      { key: "up", desc: "Select previous item", group: "Dialog", cmd: () => moveSelection(-1) },
      { key: "k", desc: "Select previous item", group: "Dialog", cmd: () => moveSelection(-1) },
      { key: "down", desc: "Select next item", group: "Dialog", cmd: () => moveSelection(1) },
      { key: "j", desc: "Select next item", group: "Dialog", cmd: () => moveSelection(1) },
      {
        key: "return",
        desc: "Primary Pulse action",
        group: "Dialog",
        cmd: () => {
          if (tab() === "activity") void toggleRunDiff()
          else if (tab() === "controls") void toggleSelectedTrigger()
        },
      },
      {
        key: "a",
        desc: "Approve branch or pending memory",
        group: "Dialog",
        cmd: () => {
          if (tab() === "activity") void approveSelectedRun()
          else if (tab() === "memory") void approveSelectedMemory()
        },
      },
      {
        key: "d",
        desc: "Discard branch or reject pending memory",
        group: "Dialog",
        cmd: () => {
          if (tab() === "activity") void discardSelectedRun()
          else if (tab() === "memory") void rejectSelectedMemory()
        },
      },
      {
        key: "p",
        desc: "Pin or unpin memory",
        group: "Dialog",
        cmd: () => {
          if (tab() === "memory") void togglePinSelectedMemory()
        },
      },
      {
        key: "x",
        desc: "Forget selected memory",
        group: "Dialog",
        cmd: () => {
          if (tab() === "memory") void forgetSelectedMemory()
        },
      },
      {
        key: "s",
        desc: "Scan runs for memory proposals",
        group: "Dialog",
        cmd: () => {
          if (tab() === "memory") void scanRunsForMemory()
        },
      },
      {
        key: "b",
        desc: "Cycle daily budget cap",
        group: "Dialog",
        cmd: () => {
          if (tab() === "controls") void cycleBudgetCap()
        },
      },
      {
        key: "t",
        desc: "Toggle selected trigger",
        group: "Dialog",
        cmd: () => {
          if (tab() === "controls") void toggleSelectedTrigger()
        },
      },
      {
        key: "r",
        desc: "Refresh Pulse snapshot",
        group: "Dialog",
        cmd: () => {
          void refresh(true)
        },
      },
    ],
  }))

  const listHeight = createMemo(() => {
    const h = dimensions().height
    const topPad = h <= 28 ? 1 : h >= 30 ? 5 : Math.max(2, Math.min(4, Math.floor(h / 10)))
    const panelMax = Math.max(8, h - topPad - 6)
    return Math.max(4, panelMax - 10)
  })

  const resultColor = (result: string) => {
    if (result === "ok") return theme.success
    if (result === "failed" || result === "timeout") return theme.error
    if (result === "skipped") return theme.warning
    return theme.textMuted
  }

  const approvalColor = (status: PulseRunItem["approvalStatus"]) => {
    if (status === "pending") return theme.primary
    if (status === "merged") return theme.success
    return theme.textMuted
  }

  const noticeColor = (tone: NoticeTone) => {
    if (tone === "success") return theme.success
    if (tone === "error") return theme.error
    return theme.primary
  }

  const diffLines = createMemo(() => {
    const raw = diffData()?.diff ?? ""
    if (!raw) return { shown: [] as string[], remaining: 0 }
    const all = raw.split(/\r?\n/)
    return {
      shown: all.slice(0, MAX_INLINE_DIFF_LINES),
      remaining: Math.max(0, all.length - MAX_INLINE_DIFF_LINES),
    }
  })

  const diffLineColor = (line: string) => {
    if (line.startsWith("+") && !line.startsWith("+++")) return theme.success
    if (line.startsWith("-") && !line.startsWith("---")) return theme.error
    if (line.startsWith("@@")) return theme.primary
    if (line.startsWith("diff ") || line.startsWith("+++") || line.startsWith("---")) return theme.text
    return theme.textMuted
  }

  const keyHint = createMemo(() => {
    if (tab() === "activity") return "↑/↓ select · enter diff · a approve · d discard · r refresh"
    if (tab() === "memory") return "↑/↓ select · a approve · d reject · p pin · x forget · s scan runs · r refresh"
    return "b cycle budget · ↑/↓ trigger · t toggle trigger · r refresh"
  })

  const pendingCount = createMemo(() => snapshot()?.pendingMemories.length ?? 0)

  return (
    <box
      width="100%"
      paddingLeft={2}
      paddingRight={2}
      paddingBottom={1}
      gap={1}
      backgroundColor={theme.backgroundPanel}
    >
      {/* Header and tab bar */}
      <box flexDirection="row" justifyContent="space-between">
        <box flexDirection="row" gap={1}>
          <text attributes={TextAttributes.BOLD} fg={theme.text}>
            Pulse
          </text>
          <For each={TABS}>
            {(item) => {
              const active = () => tab() === item.id
              const suffix = () => (item.id === "memory" && pendingCount() > 0 ? ` (${pendingCount()})` : "")
              return (
                <box
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={active() ? theme.primary : undefined}
                  onMouseUp={() => switchTab(item.id)}
                >
                  <text fg={active() ? selectedForeground(theme, theme.primary) : theme.textMuted}>
                    {item.key} {item.label}
                    {suffix()}
                  </text>
                </box>
              )
            }}
          </For>
        </box>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>

      <Show
        when={!loading() && snapshot()}
        fallback={
          <box paddingTop={1} paddingBottom={1}>
            <text fg={theme.textMuted}>Loading Pulse status...</text>
          </box>
        }
      >
        {(snap) => {
          const daemonColor = () => {
            if (snap().daemon.running) return theme.success
            if (snap().daemon.stale) return theme.warning
            return theme.textMuted
          }
          const daemonLabel = () => {
            if (snap().daemon.running) {
              return `● Daemon running${snap().daemon.pid ? ` (pid ${snap().daemon.pid})` : ""}`
            }
            if (snap().daemon.stale) return "● Daemon stale"
            return `○ Daemon stopped${snap().daemon.installed ? " (installed)" : ""}`
          }
          const hardOverBudget = () => {
            const t = snap().today
            const b = snap().budget
            if (!t.overBudget) return false
            if (b.dailyBudgetUsd === 0 && t.costUsd === 0 && (b.maxRunsPerDay === null || t.runs < b.maxRunsPerDay)) {
              return false
            }
            return true
          }

          return (
            <>
              {/* Compact daemon and today budget bar */}
              <box
                flexDirection="row"
                justifyContent="space-between"
                gap={2}
                paddingBottom={0}
              >
                <text fg={daemonColor()} wrapMode="none">
                  {daemonLabel()}
                </text>
                <text fg={hardOverBudget() ? theme.error : theme.textMuted} wrapMode="none">
                  Today: <span style={{ fg: hardOverBudget() ? theme.error : theme.text }}>{formatCost(snap().today.costUsd)}</span>
                  {" / "}
                  {formatBudgetCap(snap().budget.dailyBudgetUsd)}
                  {" · "}
                  {snap().today.runs}
                  {snap().budget.maxRunsPerDay !== null ? `/${snap().budget.maxRunsPerDay}` : ""} runs
                  {snap().today.skipped > 0 ? ` · ${snap().today.skipped} skipped` : ""}
                </text>
              </box>

              <scrollbox ref={(r) => (scroll = r)} flexShrink={1} maxHeight={listHeight()}>
                {/* Tab 1: Activity */}
                <Show when={tab() === "activity"}>
                  <box flexDirection="column" gap={0}>
                    <Show
                      when={snap().runs.length > 0}
                      fallback={
                        <text fg={theme.textMuted} wrapMode="word">
                          No Pulse or scheduled runs yet. Configure a trigger or schedule to see background activity.
                        </text>
                      }
                    >
                      <For each={snap().runs}>
                        {(run, idx) => {
                          const selected = () => idx() === runIndex()
                          const diffOpen = () => openDiffKey() === runKey(run)
                          return (
                            <box flexDirection="column">
                              <box
                                flexDirection="row"
                                justifyContent="space-between"
                                gap={1}
                                backgroundColor={selected() ? theme.backgroundElement : undefined}
                                paddingLeft={1}
                                paddingRight={1}
                                onMouseUp={() => setRunIndex(idx())}
                              >
                                <box flexDirection="row" gap={1} flexShrink={1} minWidth={0}>
                                  <text fg={selected() ? theme.primary : theme.textMuted} wrapMode="none">
                                    {selected() ? "▸" : " "}
                                  </text>
                                  <text fg={resultColor(run.result)} wrapMode="none">
                                    {run.result}
                                  </text>
                                  <text
                                    fg={theme.text}
                                    attributes={selected() ? TextAttributes.BOLD : undefined}
                                    wrapMode="none"
                                    overflow="hidden"
                                  >
                                    {run.name}
                                  </text>
                                  <Show when={run.model}>
                                    <text fg={theme.textMuted} wrapMode="none" overflow="hidden">
                                      {clip(run.model!, 22)}
                                    </text>
                                  </Show>
                                </box>
                                <box flexDirection="row" gap={1} flexShrink={0}>
                                  <text fg={theme.textMuted} wrapMode="none">
                                    {formatCost(run.costUsd)}
                                  </text>
                                  <text fg={theme.textMuted} wrapMode="none">
                                    {run.filesChanged}f
                                  </text>
                                  <Show when={run.approvalStatus !== "none"}>
                                    <text fg={approvalColor(run.approvalStatus)} wrapMode="none">
                                      [{run.approvalStatus}]
                                    </text>
                                  </Show>
                                </box>
                              </box>

                              <Show when={selected()}>
                                <box paddingLeft={3} paddingRight={1} flexDirection="column">
                                  <text fg={theme.textMuted} wrapMode="none" overflow="hidden">
                                    {formatTime(run.started)}
                                    {run.source ? ` · ${run.source}` : ""}
                                    {run.branch ? ` · ${run.branch}` : ""}
                                  </text>
                                  <Show when={run.summary || run.reason}>
                                    <text fg={theme.textMuted} wrapMode="word">
                                      {clip(run.reason || run.summary, 140)}
                                    </text>
                                  </Show>
                                </box>
                              </Show>

                              <Show when={diffOpen()}>
                                <box
                                  marginLeft={2}
                                  marginTop={0}
                                  marginBottom={1}
                                  paddingLeft={1}
                                  border={["left"]}
                                  customBorderChars={HairlineGutter}
                                  borderColor={theme.border}
                                  flexDirection="column"
                                >
                                  <Show
                                    when={!diffLoading() && diffData()}
                                    fallback={<text fg={theme.textMuted}>Loading diff...</text>}
                                  >
                                    {(d) => (
                                      <>
                                        <text fg={theme.text} wrapMode="none">
                                          {d().baseBranch} {"->"} {run.branch} · {d().files.length} file(s)
                                          {d().truncated ? " (truncated)" : ""}
                                        </text>
                                        <Show when={d().stat}>
                                          <text fg={theme.textMuted} wrapMode="word">
                                            {d().stat}
                                          </text>
                                        </Show>
                                        <Show
                                          when={diffLines().shown.length > 0}
                                          fallback={<text fg={theme.textMuted}>No diff lines to display.</text>}
                                        >
                                          <For each={diffLines().shown}>
                                            {(line) => (
                                              <text fg={diffLineColor(line)} wrapMode="none" overflow="hidden">
                                                {line}
                                              </text>
                                            )}
                                          </For>
                                        </Show>
                                        <Show when={diffLines().remaining > 0}>
                                          <text fg={theme.textMuted}>
                                            ... ({diffLines().remaining} more lines; run praex pulse diff {run.branch})
                                          </text>
                                        </Show>
                                      </>
                                    )}
                                  </Show>
                                </box>
                              </Show>
                            </box>
                          )
                        }}
                      </For>
                    </Show>
                  </box>
                </Show>

                {/* Tab 2: Memory */}
                <Show when={tab() === "memory"}>
                  <box flexDirection="column" gap={1}>
                    <box flexDirection="column">
                      <text attributes={TextAttributes.BOLD} fg={theme.text}>
                        Pending proposals ({snap().pendingMemories.length})
                      </text>
                      <Show
                        when={snap().pendingMemories.length > 0}
                        fallback={
                          <text fg={theme.textMuted}>
                            No pending proposals. Press s to scan recent runs for recurring observations.
                          </text>
                        }
                      >
                        <For each={snap().pendingMemories}>
                          {(item, idx) => {
                            const selected = () => idx() === memIndex()
                            return (
                              <box
                                flexDirection="column"
                                backgroundColor={selected() ? theme.backgroundElement : undefined}
                                paddingLeft={1}
                                paddingRight={1}
                                onMouseUp={() => setMemIndex(idx())}
                              >
                                <box flexDirection="row" justifyContent="space-between" gap={1}>
                                  <box flexDirection="row" gap={1} flexShrink={1} minWidth={0}>
                                    <text fg={selected() ? theme.primary : theme.textMuted} wrapMode="none">
                                      {selected() ? "▸" : " "}
                                    </text>
                                    <text fg={theme.primary} wrapMode="none">
                                      [pending]
                                    </text>
                                    <text
                                      fg={theme.text}
                                      attributes={selected() ? TextAttributes.BOLD : undefined}
                                      wrapMode="none"
                                      overflow="hidden"
                                    >
                                      {item.title}
                                    </text>
                                  </box>
                                  <text fg={theme.textMuted} wrapMode="none" flexShrink={0}>
                                    {item.source}
                                  </text>
                                </box>
                                <Show when={selected()}>
                                  <box paddingLeft={2} flexDirection="column">
                                    <text fg={theme.textMuted} wrapMode="word">
                                      {clip(item.content, 140)}
                                    </text>
                                    <Show when={item.reason}>
                                      <text fg={theme.textMuted} wrapMode="word">
                                        {item.reason}
                                      </text>
                                    </Show>
                                  </box>
                                </Show>
                              </box>
                            )
                          }}
                        </For>
                      </Show>
                    </box>

                    <box flexDirection="column">
                      <text attributes={TextAttributes.BOLD} fg={theme.text}>
                        Live memories ({snap().memories.length})
                      </text>
                      <Show
                        when={snap().memories.length > 0}
                        fallback={<text fg={theme.textMuted}>No live memories saved yet.</text>}
                      >
                        <For each={snap().memories}>
                          {(item, idx) => {
                            const globalIdx = () => snap().pendingMemories.length + idx()
                            const selected = () => globalIdx() === memIndex()
                            return (
                              <box
                                flexDirection="column"
                                backgroundColor={selected() ? theme.backgroundElement : undefined}
                                paddingLeft={1}
                                paddingRight={1}
                                onMouseUp={() => setMemIndex(globalIdx())}
                              >
                                <box flexDirection="row" justifyContent="space-between" gap={1}>
                                  <box flexDirection="row" gap={1} flexShrink={1} minWidth={0}>
                                    <text fg={selected() ? theme.primary : theme.textMuted} wrapMode="none">
                                      {selected() ? "▸" : " "}
                                    </text>
                                    <Show when={item.pinned}>
                                      <text fg={theme.success} wrapMode="none">
                                        [pinned]
                                      </text>
                                    </Show>
                                    <text
                                      fg={theme.text}
                                      attributes={selected() ? TextAttributes.BOLD : undefined}
                                      wrapMode="none"
                                      overflow="hidden"
                                    >
                                      {item.title}
                                    </text>
                                  </box>
                                  <text fg={theme.textMuted} wrapMode="none" flexShrink={0}>
                                    {item.slug}
                                    {item.source ? ` · ${item.source}` : ""}
                                  </text>
                                </box>
                                <Show when={selected()}>
                                  <box paddingLeft={2}>
                                    <text fg={theme.textMuted} wrapMode="word">
                                      {clip(item.content, 160)}
                                    </text>
                                  </box>
                                </Show>
                              </box>
                            )
                          }}
                        </For>
                      </Show>
                    </box>
                  </box>
                </Show>

                {/* Tab 3: Controls */}
                <Show when={tab() === "controls"}>
                  <box flexDirection="column" gap={1}>
                    {/* Budget policy */}
                    <box flexDirection="column" gap={0}>
                      <text attributes={TextAttributes.BOLD} fg={theme.text}>
                        Daily budget cap
                      </text>
                      <box flexDirection="row" gap={1} paddingTop={0}>
                        <For each={BUDGET_PRESETS}>
                          {(preset) => {
                            const isCurrent = () => snap().budget.dailyBudgetUsd === preset.value
                            return (
                              <box
                                paddingLeft={1}
                                paddingRight={1}
                                backgroundColor={isCurrent() ? theme.primary : theme.backgroundElement}
                                onMouseUp={() => void setBudgetCap(preset.value, preset.label)}
                              >
                                <text fg={isCurrent() ? selectedForeground(theme, theme.primary) : theme.textMuted}>
                                  {preset.label}
                                </text>
                              </box>
                            )
                          }}
                        </For>
                      </box>
                      <text fg={theme.textMuted} wrapMode="word">
                        Current: {formatBudgetCap(snap().budget.dailyBudgetUsd)}
                        {" · "}Max runs/day:{" "}
                        {snap().budget.maxRunsPerDay === null ? "Unlimited" : snap().budget.maxRunsPerDay}
                        {" · "}Watcher model: {snap().budget.defaultWatcherModel ?? "default"}
                      </text>
                    </box>

                    {/* Event triggers */}
                    <box flexDirection="column">
                      <text attributes={TextAttributes.BOLD} fg={theme.text}>
                        Event triggers ({snap().triggers.length})
                      </text>
                      <Show
                        when={snap().triggers.length > 0}
                        fallback={
                          <text fg={theme.textMuted}>
                            No event triggers configured. Use praex pulse trigger add in a terminal to add one.
                          </text>
                        }
                      >
                        <For each={snap().triggers}>
                          {(trigger, idx) => {
                            const selected = () => idx() === triggerIndex()
                            return (
                              <box
                                flexDirection="row"
                                justifyContent="space-between"
                                gap={1}
                                backgroundColor={selected() ? theme.backgroundElement : undefined}
                                paddingLeft={1}
                                paddingRight={1}
                                onMouseUp={() => setTriggerIndex(idx())}
                              >
                                <box flexDirection="row" gap={1} flexShrink={1} minWidth={0}>
                                  <text fg={selected() ? theme.primary : theme.textMuted} wrapMode="none">
                                    {selected() ? "▸" : " "}
                                  </text>
                                  <text fg={trigger.enabled ? theme.success : theme.textMuted} wrapMode="none">
                                    {trigger.enabled ? "●" : "○"}
                                  </text>
                                  <text
                                    fg={theme.text}
                                    attributes={selected() ? TextAttributes.BOLD : undefined}
                                    wrapMode="none"
                                    overflow="hidden"
                                  >
                                    {trigger.name}
                                  </text>
                                  <text fg={theme.textMuted} wrapMode="none">
                                    ({trigger.type})
                                  </text>
                                </box>
                                <text fg={theme.textMuted} wrapMode="none" flexShrink={0}>
                                  {trigger.enabled ? "on" : "off"} · {trigger.scope}
                                </text>
                              </box>
                            )
                          }}
                        </For>
                      </Show>
                    </box>

                    {/* Remote bridges (strictly sanitized) */}
                    <box flexDirection="column">
                      <text attributes={TextAttributes.BOLD} fg={theme.text}>
                        Remote bridges
                      </text>
                      <For each={snap().bridges}>
                        {(bridge) => {
                          const dotColor = () => {
                            if (bridge.enabled && bridge.configured) return theme.success
                            if (bridge.enabled && !bridge.configured) return theme.error
                            return theme.textMuted
                          }
                          return (
                            <box flexDirection="row" justifyContent="space-between" gap={1} paddingLeft={1}>
                              <box flexDirection="row" gap={1}>
                                <text fg={dotColor()} wrapMode="none">
                                  {bridge.enabled ? "●" : "○"}
                                </text>
                                <text fg={theme.text} wrapMode="none">
                                  {bridgeTitle(bridge.kind)}
                                </text>
                                <Show when={bridge.target}>
                                  <text fg={theme.textMuted} wrapMode="none">
                                    {bridge.target}
                                  </text>
                                </Show>
                              </box>
                              <text fg={theme.textMuted} wrapMode="none">
                                {bridge.configured ? "ready" : "not configured"} · allowlist {bridge.allowlistCount} ·{" "}
                                {bridge.envVar}
                              </text>
                            </box>
                          )
                        }}
                      </For>
                    </box>
                  </box>
                </Show>
              </scrollbox>
            </>
          )
        }}
      </Show>

      {/* Footer status/error toast and contextual key hints */}
      <box flexShrink={0} flexDirection="column" gap={0}>
        <Show when={notice()}>
          {(n) => (
            <text fg={noticeColor(n().tone)} wrapMode="none" overflow="hidden">
              {n().text}
            </text>
          )}
        </Show>
        <text fg={theme.textMuted} wrapMode="none" overflow="hidden">
          {keyHint()}
        </text>
      </box>
    </box>
  )
}
