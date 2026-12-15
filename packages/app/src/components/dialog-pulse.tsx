import { Button } from "@opencode-ai/ui/button"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Icon } from "@opencode-ai/ui/icon"
import { Spinner } from "@opencode-ai/ui/spinner"
import { Switch } from "@opencode-ai/ui/switch"
import { createMemo, createSignal, For, Match, onMount, Show, Switch as SolidSwitch } from "solid-js"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { showToast } from "@/utils/toast"
import {
  classifyDiffLine,
  countPulsePending,
  countPulsePendingBreakdown,
  createPulseClient,
  formatPulseAge,
  formatPulseBudget,
  formatPulseCost,
  isPulseUnsupportedError,
  PULSE_UPGRADE_MESSAGE,
  pulseAuthHeaders,
  type PulseBridge,
  type PulseDiffResponse,
  type PulseMemory,
  type PulsePendingMemory,
  type PulseRun,
  type PulseSnapshot,
  type PulseTrigger,
} from "./pulse-api"
import { PulseIcon, syncPulsePendingCount } from "./pulse-button"

type PulseTab = "activity" | "memory" | "triggers"

type DiffState =
  | { status: "loading" }
  | { status: "loaded"; data: PulseDiffResponse }
  | { status: "error"; message: string }

const BUDGET_PRESETS: Array<{ label: string; value: number | null }> = [
  { label: "$0 local-only", value: 0 },
  { label: "$2", value: 2 },
  { label: "$10", value: 10 },
  { label: "Unlimited", value: null },
]

const BRIDGE_LABELS: Record<PulseBridge["kind"], string> = {
  telegram: "Telegram",
  slack: "Slack",
  imap: "IMAP",
}

const DEFAULT_BRIDGES: PulseBridge[] = [
  { kind: "telegram", enabled: false, configured: false, allowlistCount: 0, envVar: "PRAEX_TELEGRAM_BOT_TOKEN" },
  { kind: "slack", enabled: false, configured: false, allowlistCount: 0, envVar: "PRAEX_SLACK_BOT_TOKEN" },
  { kind: "imap", enabled: false, configured: false, allowlistCount: 0, envVar: "PRAEX_IMAP_PASSWORD" },
]

function runKey(run: PulseRun): string {
  return `${run.name}:${run.started}:${run.branch ?? ""}`
}

function errorText(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === "string" && err.trim()) return err
  return fallback
}

function daemonStatusInfo(daemon: PulseSnapshot["daemon"]) {
  const tickAge = formatPulseAge(daemon.lastTickAt)
  if (daemon.running && !daemon.stale) {
    return {
      label: tickAge ? `Daemon running · ${tickAge}` : "Daemon running",
      dotClass: "bg-[var(--icon-success-base)]",
    }
  }
  if (daemon.stale) {
    return {
      label: tickAge ? `Daemon stale · ${tickAge}` : "Daemon stale",
      dotClass: "bg-[var(--icon-warning-base)]",
    }
  }
  if (daemon.installed) {
    return {
      label: "Daemon stopped",
      dotClass: "bg-icon-weak",
    }
  }
  return {
    label: "Daemon not installed",
    dotClass: "bg-icon-weaker",
  }
}

function runApprovalBadge(run: PulseRun) {
  if (run.approvalStatus === "pending") {
    return {
      label: "Awaiting review",
      class:
        "border-[color-mix(in_srgb,var(--accent-base)_35%,transparent)] bg-[color-mix(in_srgb,var(--accent-base)_10%,transparent)] text-text-interactive-base",
    }
  }
  if (run.approvalStatus === "merged") {
    return {
      label: "Merged",
      class:
        "border-[color-mix(in_srgb,var(--icon-success-base)_35%,transparent)] bg-[color-mix(in_srgb,var(--icon-success-base)_10%,transparent)] text-[var(--icon-success-base)]",
    }
  }
  if (run.approvalStatus === "discarded") {
    return {
      label: "Discarded",
      class: "border-border-weak-base bg-background-weak text-text-weak",
    }
  }
  if (run.result === "error" || run.result === "failed") {
    return {
      label: run.result,
      class:
        "border-[color-mix(in_srgb,var(--icon-critical-base)_35%,transparent)] bg-[color-mix(in_srgb,var(--icon-critical-base)_10%,transparent)] text-[var(--icon-critical-base)]",
    }
  }
  return {
    label: run.result || "ok",
    class: "border-border-weak-base bg-background-weak text-text-weak",
  }
}

function diffLineClass(line: string): string {
  const kind = classifyDiffLine(line)
  if (kind === "add") return "bg-[var(--surface-diff-add-weaker)] text-[var(--text-diff-add-base)]"
  if (kind === "delete") return "bg-[var(--surface-diff-delete-weaker)] text-[var(--text-diff-delete-base)]"
  if (kind === "hunk") return "bg-[color-mix(in_srgb,var(--accent-base)_8%,transparent)] text-text-interactive-base"
  if (kind === "header") return "bg-background-weak text-text-strong font-medium"
  return "text-text-weak"
}

export function DialogPulse(props: { folder?: string }) {
  const server = useServer()
  const platform = usePlatform()

  const [tab, setTab] = createSignal<PulseTab>("activity")
  const [snapshot, setSnapshot] = createSignal<PulseSnapshot>()
  const [loading, setLoading] = createSignal(true)
  const [refreshing, setRefreshing] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [unsupported, setUnsupported] = createSignal(false)

  // Budget form state
  const [budgetOpen, setBudgetOpen] = createSignal(false)
  const [budgetUsdInput, setBudgetUsdInput] = createSignal("")
  const [maxRunsInput, setMaxRunsInput] = createSignal("")
  const [watcherModelInput, setWatcherModelInput] = createSignal("")
  const [budgetSaving, setBudgetSaving] = createSignal(false)
  const [budgetError, setBudgetError] = createSignal<string>()

  // Run diff and action state
  const [openDiffs, setOpenDiffs] = createSignal<Record<string, boolean>>({})
  const [diffCache, setDiffCache] = createSignal<Record<string, DiffState>>({})
  const [busyRunKey, setBusyRunKey] = createSignal<string>()
  const [runErrors, setRunErrors] = createSignal<Record<string, string>>({})

  // Memory state
  const [dreaming, setDreaming] = createSignal(false)
  const [addingMemory, setAddingMemory] = createSignal(false)
  const [newMemTitle, setNewMemTitle] = createSignal("")
  const [newMemSlug, setNewMemSlug] = createSignal("")
  const [newMemContent, setNewMemContent] = createSignal("")
  const [newMemPinned, setNewMemPinned] = createSignal(false)
  const [savingNewMemory, setSavingNewMemory] = createSignal(false)

  const [editingSlug, setEditingSlug] = createSignal<string>()
  const [editTitle, setEditTitle] = createSignal("")
  const [editContent, setEditContent] = createSignal("")
  const [editPinned, setEditPinned] = createSignal(false)
  const [savingEdit, setSavingEdit] = createSignal(false)

  const [busyMemoryKey, setBusyMemoryKey] = createSignal<string>()
  const [confirmForgetSlug, setConfirmForgetSlug] = createSignal<string>()
  const [overwritePendingId, setOverwritePendingId] = createSignal<string>()

  // Trigger state
  const [busyTriggerId, setBusyTriggerId] = createSignal<string>()

  const getClient = () => {
    const conn = server.current
    if (!conn) return undefined
    return {
      url: conn.http.url,
      client: createPulseClient(conn.http.url, platform.fetch ?? fetch, {
        headers: pulseAuthHeaders(conn.http),
      }),
    }
  }

  const loadSnapshot = async (silent = false) => {
    const ctx = getClient()
    if (!ctx) {
      setLoading(false)
      setError("No Praex server connected")
      return
    }
    if (silent) setRefreshing(true)
    else setLoading(true)

    try {
      const next = await ctx.client.snapshot()
      setSnapshot(next)
      setError(undefined)
      setUnsupported(false)
      syncPulsePendingCount(ctx.url, countPulsePending(next))
    } catch (err) {
      if (isPulseUnsupportedError(err)) {
        setUnsupported(true)
        setError(PULSE_UPGRADE_MESSAGE)
      } else {
        setUnsupported(false)
        setError(errorText(err, "Failed to load Pulse status"))
      }
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }

  onMount(() => {
    void loadSnapshot(false)
  })

  const pendingCounts = createMemo(() => countPulsePendingBreakdown(snapshot()))
  const sortedMemories = createMemo(() => {
    const list = snapshot()?.memories ?? []
    return [...list].sort((a, b) => Number(b.pinned) - Number(a.pinned))
  })
  const triggersSummary = createMemo(() => {
    const list = snapshot()?.triggers ?? []
    const enabled = list.filter((item) => item.enabled).length
    return { enabled, total: list.length }
  })
  const displayedBridges = createMemo(() => {
    const list = snapshot()?.bridges ?? []
    return list.length > 0 ? list : DEFAULT_BRIDGES
  })

  const openBudgetEditor = () => {
    const current = snapshot()?.budget
    setBudgetUsdInput(current?.dailyBudgetUsd == null ? "" : String(current.dailyBudgetUsd))
    setMaxRunsInput(current?.maxRunsPerDay == null ? "" : String(current.maxRunsPerDay))
    setWatcherModelInput(current?.defaultWatcherModel ?? "")
    setBudgetError(undefined)
    setBudgetOpen(true)
  }

  const toggleBudgetEditor = () => {
    if (budgetOpen()) setBudgetOpen(false)
    else openBudgetEditor()
  }

  const activePresetValue = createMemo<number | null | "custom">(() => {
    const trimmed = budgetUsdInput().trim()
    if (trimmed === "") return null
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) return "custom"
    if (parsed === 0 || parsed === 2 || parsed === 10) return parsed
    return "custom"
  })

  const saveBudget = async (e: SubmitEvent) => {
    e.preventDefault()
    const ctx = getClient()
    if (!ctx || budgetSaving()) return

    const usdRaw = budgetUsdInput().trim()
    let dailyBudgetUsd: number | null = null
    if (usdRaw !== "") {
      const parsed = Number(usdRaw)
      if (!Number.isFinite(parsed) || parsed < 0) {
        setBudgetError("Daily budget must be 0 or greater, or blank for Unlimited.")
        return
      }
      dailyBudgetUsd = parsed
    }

    const runsRaw = maxRunsInput().trim()
    let maxRunsPerDay: number | null = null
    if (runsRaw !== "") {
      const parsed = Number(runsRaw)
      if (!Number.isInteger(parsed) || parsed < 0) {
        setBudgetError("Max runs per day must be a whole number, or blank for Unlimited.")
        return
      }
      maxRunsPerDay = parsed
    }

    const modelRaw = watcherModelInput().trim()
    const defaultWatcherModel = modelRaw.length > 0 ? modelRaw : null

    setBudgetError(undefined)
    setBudgetSaving(true)
    try {
      const res = await ctx.client.updateBudget({
        dailyBudgetUsd,
        maxRunsPerDay,
        defaultWatcherModel,
      })
      if (!res.ok) {
        setBudgetError(res.error || "Failed to update budget")
        return
      }
      setBudgetOpen(false)
      showToast({ variant: "success", title: "Pulse budget updated" })
      await loadSnapshot(true)
    } catch (err) {
      setBudgetError(errorText(err, "Failed to update budget"))
    } finally {
      setBudgetSaving(false)
    }
  }

  const runDirectory = (run: PulseRun) => run.dir || props.folder || ""

  const fetchRunDiff = async (run: PulseRun) => {
    const ctx = getClient()
    const dir = runDirectory(run)
    const branch = run.branch
    if (!ctx || !dir || !branch) return
    const key = runKey(run)
    setDiffCache((prev) => ({ ...prev, [key]: { status: "loading" } }))
    try {
      const res = await ctx.client.diff(dir, branch)
      if (!res.ok) {
        setDiffCache((prev) => ({
          ...prev,
          [key]: { status: "error", message: res.error || "Could not load diff" },
        }))
        return
      }
      setDiffCache((prev) => ({ ...prev, [key]: { status: "loaded", data: res } }))
    } catch (err) {
      setDiffCache((prev) => ({
        ...prev,
        [key]: { status: "error", message: errorText(err, "Could not load diff") },
      }))
    }
  }

  const toggleRunDiff = (run: PulseRun) => {
    const key = runKey(run)
    const nextOpen = !openDiffs()[key]
    setOpenDiffs((prev) => ({ ...prev, [key]: nextOpen }))
    if (nextOpen && diffCache()[key]?.status !== "loaded") {
      void fetchRunDiff(run)
    }
  }

  const mergeRun = async (run: PulseRun) => {
    const ctx = getClient()
    const dir = runDirectory(run)
    const branch = run.branch
    if (!ctx || !dir || !branch || busyRunKey()) return
    const key = runKey(run)
    setBusyRunKey(key)
    setRunErrors((prev) => {
      const copy = { ...prev }
      delete copy[key]
      return copy
    })
    try {
      const res = await ctx.client.approve(dir, branch)
      if (!res.ok) {
        const msg = res.conflict
          ? res.error || `Merge conflict on ${branch}. Resolve locally in git.`
          : res.error || `Could not merge ${branch}`
        setRunErrors((prev) => ({ ...prev, [key]: msg }))
        showToast({ variant: "error", title: res.conflict ? "Merge conflict" : "Merge failed", description: msg })
        return
      }
      setOpenDiffs((prev) => ({ ...prev, [key]: false }))
      const sha = res.commitSha ? ` (${res.commitSha.slice(0, 7)})` : ""
      const target = res.mergedInto ? ` into ${res.mergedInto}` : ""
      showToast({
        variant: "success",
        title: "Branch merged",
        description: `${branch}${target}${sha}`,
      })
      await loadSnapshot(true)
    } catch (err) {
      const msg = errorText(err, `Could not merge ${branch}`)
      setRunErrors((prev) => ({ ...prev, [key]: msg }))
      showToast({ variant: "error", title: "Merge failed", description: msg })
    } finally {
      setBusyRunKey(undefined)
    }
  }

  const discardRun = async (run: PulseRun) => {
    const ctx = getClient()
    const dir = runDirectory(run)
    const branch = run.branch
    if (!ctx || !dir || !branch || busyRunKey()) return
    const key = runKey(run)
    setBusyRunKey(key)
    setRunErrors((prev) => {
      const copy = { ...prev }
      delete copy[key]
      return copy
    })
    try {
      const res = await ctx.client.discard(dir, branch)
      if (!res.ok) {
        const msg = res.error || `Could not discard ${branch}`
        setRunErrors((prev) => ({ ...prev, [key]: msg }))
        showToast({ variant: "error", title: "Discard failed", description: msg })
        return
      }
      setOpenDiffs((prev) => ({ ...prev, [key]: false }))
      showToast({ variant: "default", title: "Branch discarded", description: branch })
      await loadSnapshot(true)
    } catch (err) {
      const msg = errorText(err, `Could not discard ${branch}`)
      setRunErrors((prev) => ({ ...prev, [key]: msg }))
      showToast({ variant: "error", title: "Discard failed", description: msg })
    } finally {
      setBusyRunKey(undefined)
    }
  }

  const scanRunsForMemories = async () => {
    const ctx = getClient()
    if (!ctx || dreaming()) return
    setDreaming(true)
    try {
      const res = await ctx.client.dreamMemories()
      if (!res.ok) {
        showToast({ variant: "error", title: "Scan failed", description: res.error || "Could not scan runs" })
        return
      }
      const proposed = res.proposed ?? 0
      showToast({
        variant: proposed > 0 ? "success" : "default",
        title: proposed > 0 ? `Proposed ${proposed} ${proposed === 1 ? "memory" : "memories"}` : "No new memories proposed",
      })
      await loadSnapshot(true)
    } catch (err) {
      showToast({ variant: "error", title: "Scan failed", description: errorText(err, "Could not scan runs") })
    } finally {
      setDreaming(false)
    }
  }

  const submitNewMemory = async (e: SubmitEvent) => {
    e.preventDefault()
    const ctx = getClient()
    const title = newMemTitle().trim()
    const content = newMemContent().trim()
    if (!ctx || !title || !content || savingNewMemory()) return

    setSavingNewMemory(true)
    try {
      const slug = newMemSlug().trim()
      const res = await ctx.client.saveMemory({
        ...(slug ? { slug } : {}),
        title,
        content,
        pinned: newMemPinned(),
        source: "ui",
      })
      if (!res.ok) {
        showToast({ variant: "error", title: "Could not save memory", description: res.error })
        return
      }
      setAddingMemory(false)
      setNewMemTitle("")
      setNewMemSlug("")
      setNewMemContent("")
      setNewMemPinned(false)
      showToast({ variant: "success", title: "Memory saved" })
      await loadSnapshot(true)
    } catch (err) {
      showToast({
        variant: "error",
        title: "Could not save memory",
        description: errorText(err, "Save request failed"),
      })
    } finally {
      setSavingNewMemory(false)
    }
  }

  const startEditMemory = (memory: PulseMemory) => {
    setConfirmForgetSlug(undefined)
    setEditingSlug(memory.slug)
    setEditTitle(memory.title)
    setEditContent(memory.content)
    setEditPinned(memory.pinned)
  }

  const submitEditMemory = async (e: SubmitEvent, memory: PulseMemory) => {
    e.preventDefault()
    const ctx = getClient()
    const title = editTitle().trim()
    const content = editContent().trim()
    if (!ctx || !title || !content || savingEdit()) return

    setSavingEdit(true)
    try {
      const res = await ctx.client.saveMemory({
        slug: memory.slug,
        title,
        content,
        pinned: editPinned(),
        source: memory.source,
      })
      if (!res.ok) {
        showToast({ variant: "error", title: "Could not update memory", description: res.error })
        return
      }
      setEditingSlug(undefined)
      showToast({ variant: "success", title: "Memory updated" })
      await loadSnapshot(true)
    } catch (err) {
      showToast({
        variant: "error",
        title: "Could not update memory",
        description: errorText(err, "Update request failed"),
      })
    } finally {
      setSavingEdit(false)
    }
  }

  const togglePinMemory = async (memory: PulseMemory) => {
    const ctx = getClient()
    if (!ctx || busyMemoryKey()) return
    const key = `pin:${memory.slug}`
    setBusyMemoryKey(key)
    try {
      const res = await ctx.client.pinMemory(memory.slug, !memory.pinned)
      if (!res.ok) {
        showToast({ variant: "error", title: "Could not update pin", description: res.error })
        return
      }
      await loadSnapshot(true)
    } catch (err) {
      showToast({ variant: "error", title: "Could not update pin", description: errorText(err, "Pin update failed") })
    } finally {
      setBusyMemoryKey(undefined)
    }
  }

  const forgetMemory = async (memory: PulseMemory) => {
    const ctx = getClient()
    if (!ctx || busyMemoryKey()) return
    const key = `forget:${memory.slug}`
    setBusyMemoryKey(key)
    try {
      const res = await ctx.client.forgetMemory(memory.slug)
      if (!res.ok) {
        showToast({ variant: "error", title: "Could not forget memory", description: res.error })
        return
      }
      setConfirmForgetSlug(undefined)
      showToast({ variant: "default", title: "Memory forgotten", description: memory.title || memory.slug })
      await loadSnapshot(true)
    } catch (err) {
      showToast({
        variant: "error",
        title: "Could not forget memory",
        description: errorText(err, "Forget request failed"),
      })
    } finally {
      setBusyMemoryKey(undefined)
    }
  }

  const approvePending = async (item: PulsePendingMemory, overwrite = false) => {
    const ctx = getClient()
    if (!ctx || busyMemoryKey()) return
    const key = `pending:${item.id}`
    setBusyMemoryKey(key)
    try {
      const res = await ctx.client.approvePendingMemory(item.id, overwrite ? true : undefined)
      if (!res.ok) {
        if (!overwrite && res.error && /exist|overwrite|conflict/i.test(res.error)) {
          setOverwritePendingId(item.id)
        }
        showToast({ variant: "error", title: "Could not approve proposal", description: res.error })
        return
      }
      setOverwritePendingId(undefined)
      showToast({ variant: "success", title: "Memory approved", description: item.title })
      await loadSnapshot(true)
    } catch (err) {
      showToast({
        variant: "error",
        title: "Could not approve proposal",
        description: errorText(err, "Approval failed"),
      })
    } finally {
      setBusyMemoryKey(undefined)
    }
  }

  const rejectPending = async (item: PulsePendingMemory) => {
    const ctx = getClient()
    if (!ctx || busyMemoryKey()) return
    const key = `pending:${item.id}`
    setBusyMemoryKey(key)
    try {
      const res = await ctx.client.rejectPendingMemory(item.id)
      if (!res.ok) {
        showToast({ variant: "error", title: "Could not reject proposal", description: res.error })
        return
      }
      if (overwritePendingId() === item.id) setOverwritePendingId(undefined)
      showToast({ variant: "default", title: "Proposal rejected", description: item.title })
      await loadSnapshot(true)
    } catch (err) {
      showToast({
        variant: "error",
        title: "Could not reject proposal",
        description: errorText(err, "Rejection failed"),
      })
    } finally {
      setBusyMemoryKey(undefined)
    }
  }

  const toggleTrigger = async (trigger: PulseTrigger, enabled: boolean) => {
    const ctx = getClient()
    if (!ctx || busyTriggerId()) return
    setBusyTriggerId(trigger.id)
    try {
      const res = await ctx.client.toggleTrigger(trigger.id, enabled)
      if (!res.ok) {
        showToast({ variant: "error", title: "Could not update trigger", description: res.error })
        return
      }
      await loadSnapshot(true)
    } catch (err) {
      showToast({
        variant: "error",
        title: "Could not update trigger",
        description: errorText(err, "Trigger update failed"),
      })
    } finally {
      setBusyTriggerId(undefined)
    }
  }

  return (
    <Dialog
      size="large"
      title={
        <span class="inline-flex items-center gap-2">
          <PulseIcon class="size-4 text-text-interactive-base shrink-0" />
          <span>Pulse</span>
        </span>
      }
      class="h-full"
    >
      <div class="flex flex-1 min-h-0 flex-col" data-component="dialog-pulse">
        <Show when={!loading() && !error() && snapshot()}>
          <div class="flex items-center justify-between gap-2 px-4 sm:px-5 border-b border-border-weak-base shrink-0">
            <div class="flex items-center gap-1 min-w-0 overflow-x-auto no-scrollbar" role="tablist" aria-label="Pulse sections">
              <button
                type="button"
                role="tab"
                aria-selected={tab() === "activity"}
                onClick={() => setTab("activity")}
                class="inline-flex items-center gap-1.5 min-h-[38px] px-2.5 sm:px-3 text-13-medium border-b-2 transition-colors cursor-pointer whitespace-nowrap bg-transparent outline-none focus-visible:shadow-[var(--focus-ring)]"
                classList={{
                  "border-[var(--accent-base)] text-text-strong": tab() === "activity",
                  "border-transparent text-text-weak hover:text-text-strong": tab() !== "activity",
                }}
              >
                <span>Activity</span>
                <Show when={pendingCounts().runs > 0}>
                  <span class="min-w-[16px] h-[16px] px-1 rounded-full bg-[var(--accent-base)] text-[var(--text-on-accent,#ffffff)] font-mono text-[10px] leading-[16px] text-center tabular-nums">
                    {pendingCounts().runs}
                  </span>
                </Show>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={tab() === "memory"}
                onClick={() => setTab("memory")}
                class="inline-flex items-center gap-1.5 min-h-[38px] px-2.5 sm:px-3 text-13-medium border-b-2 transition-colors cursor-pointer whitespace-nowrap bg-transparent outline-none focus-visible:shadow-[var(--focus-ring)]"
                classList={{
                  "border-[var(--accent-base)] text-text-strong": tab() === "memory",
                  "border-transparent text-text-weak hover:text-text-strong": tab() !== "memory",
                }}
              >
                <span>Memory</span>
                <Show when={pendingCounts().memories > 0}>
                  <span class="min-w-[16px] h-[16px] px-1 rounded-full bg-[var(--accent-base)] text-[var(--text-on-accent,#ffffff)] font-mono text-[10px] leading-[16px] text-center tabular-nums">
                    {pendingCounts().memories}
                  </span>
                </Show>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={tab() === "triggers"}
                onClick={() => setTab("triggers")}
                class="inline-flex items-center gap-1.5 min-h-[38px] px-2.5 sm:px-3 text-13-medium border-b-2 transition-colors cursor-pointer whitespace-nowrap bg-transparent outline-none focus-visible:shadow-[var(--focus-ring)]"
                classList={{
                  "border-[var(--accent-base)] text-text-strong": tab() === "triggers",
                  "border-transparent text-text-weak hover:text-text-strong": tab() !== "triggers",
                }}
              >
                <span>Triggers</span>
                <Show when={triggersSummary().total > 0}>
                  <span class="font-mono text-[11px] text-text-weaker tabular-nums">
                    {triggersSummary().enabled}/{triggersSummary().total}
                  </span>
                </Show>
              </button>
            </div>

            <Button
              type="button"
              variant="ghost"
              size="small"
              disabled={refreshing()}
              onClick={() => void loadSnapshot(true)}
              aria-label="Refresh Pulse"
              class="shrink-0 text-text-weak"
            >
              <Show when={refreshing()} fallback={<Icon name="reset" size="small" />}>
                <Spinner class="size-3.5" />
              </Show>
              <span class="hidden sm:inline">Refresh</span>
            </Button>
          </div>
        </Show>

        <div class="flex-1 min-h-0 overflow-y-auto px-4 sm:px-5 py-4">
          <SolidSwitch>
            <Match when={loading()}>
              <div class="flex items-center justify-center gap-2 py-16 text-13-regular text-text-weak" role="status">
                <Spinner class="size-4" />
                <span>Loading Pulse...</span>
              </div>
            </Match>

            <Match when={error()}>
              <div class="flex flex-col items-start gap-3 rounded-lg border border-border-weak-base bg-background-base p-4">
                <div class="flex items-center gap-2 text-14-medium text-text-strong">
                  <PulseIcon class="size-4 text-text-interactive-base shrink-0" />
                  <span>{unsupported() ? PULSE_UPGRADE_MESSAGE : "Could not load Pulse"}</span>
                </div>
                <p class="text-12-regular text-text-weak">
                  {unsupported()
                    ? "The connected server does not expose Pulse endpoints yet. Upgrade Praex CLI to review background runs, diffs, memories, and triggers here."
                    : error()}
                </p>
                <Button type="button" variant="secondary" size="small" onClick={() => void loadSnapshot(false)}>
                  Retry
                </Button>
              </div>
            </Match>

            <Match when={snapshot()}>
              {(snapAccessor) => {
                const snap = () => snapAccessor()
                const daemonInfo = createMemo(() => daemonStatusInfo(snap().daemon))

                return (
                  <SolidSwitch>
                    <Match when={tab() === "activity"}>
                      <div class="flex flex-col gap-4" role="tabpanel">
                        {/* Compact status strip */}
                        <div class="flex flex-col gap-3 rounded-lg border border-border-weak-base bg-background-base p-3">
                          <div class="flex flex-wrap items-center justify-between gap-2">
                            <div class="flex flex-wrap items-center gap-2 min-w-0">
                              <span class="inline-flex items-center gap-1.5 rounded-full border border-border-weak-base bg-surface-panel px-2.5 py-0.5 text-12-medium text-text-strong">
                                <span class={`size-1.5 rounded-full shrink-0 ${daemonInfo().dotClass}`} />
                                <span>{daemonInfo().label}</span>
                              </span>

                              <span class="font-mono text-12-regular text-text-base tabular-nums">
                                {formatPulseBudget(snap().today, snap().budget)}
                              </span>

                              <Show when={snap().today.overBudget}>
                                <span class="inline-flex items-center rounded-full border border-[color-mix(in_srgb,var(--icon-critical-base)_35%,transparent)] bg-[color-mix(in_srgb,var(--icon-critical-base)_10%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--icon-critical-base)]">
                                  Over budget
                                </span>
                              </Show>

                              <Show when={snap().today.skipped > 0}>
                                <span class="font-mono text-[11px] text-text-weaker">
                                  {snap().today.skipped} skipped
                                </span>
                              </Show>

                              <Show when={snap().budget.defaultWatcherModel}>
                                {(model) => (
                                  <span class="inline-flex items-center rounded border border-border-weak-base bg-background-weak px-1.5 py-0.5 font-mono text-[11px] text-text-weak truncate max-w-[220px]">
                                    {model()}
                                  </span>
                                )}
                              </Show>
                            </div>

                            <Button
                              type="button"
                              variant="secondary"
                              size="small"
                              onClick={toggleBudgetEditor}
                              aria-expanded={budgetOpen()}
                              class="shrink-0"
                            >
                              {budgetOpen() ? "Close Budget" : "Edit Budget"}
                            </Button>
                          </div>

                          <Show when={snap().today.overBudget && snap().today.reason}>
                            <div class="text-12-regular text-text-weak">{snap().today.reason}</div>
                          </Show>

                          <Show when={budgetOpen()}>
                            <form
                              onSubmit={saveBudget}
                              class="flex flex-col gap-3 border-t border-border-weak-base pt-3"
                            >
                              <div class="flex flex-wrap items-center gap-1.5">
                                <span class="text-12-medium text-text-weak mr-1">Presets:</span>
                                <For each={BUDGET_PRESETS}>
                                  {(preset) => {
                                    const active = () => activePresetValue() === preset.value
                                    return (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setBudgetUsdInput(preset.value == null ? "" : String(preset.value))
                                          setBudgetError(undefined)
                                        }}
                                        class="h-7 px-2.5 rounded-md border text-12-medium transition-colors cursor-pointer outline-none focus-visible:shadow-[var(--focus-ring)]"
                                        classList={{
                                          "border-[var(--accent-base)] bg-[color-mix(in_srgb,var(--accent-base)_10%,transparent)] text-text-interactive-base":
                                            active(),
                                          "border-border-weak-base bg-surface-panel text-text-base hover:border-border-hover":
                                            !active(),
                                        }}
                                      >
                                        {preset.label}
                                      </button>
                                    )
                                  }}
                                </For>
                              </div>

                              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                                <label class="flex flex-col gap-1">
                                  <span class="text-11-medium text-text-weak">Daily budget (USD)</span>
                                  <input
                                    type="text"
                                    inputMode="decimal"
                                    value={budgetUsdInput()}
                                    onInput={(e) => setBudgetUsdInput(e.currentTarget.value)}
                                    placeholder="Unlimited"
                                    class="h-8 rounded-md border border-border-base bg-surface-panel px-2.5 font-mono text-12-regular text-text-strong outline-none focus:border-[var(--accent-base)]"
                                  />
                                </label>

                                <label class="flex flex-col gap-1">
                                  <span class="text-11-medium text-text-weak">Max runs / day</span>
                                  <input
                                    type="text"
                                    inputMode="numeric"
                                    value={maxRunsInput()}
                                    onInput={(e) => setMaxRunsInput(e.currentTarget.value)}
                                    placeholder="Unlimited"
                                    class="h-8 rounded-md border border-border-base bg-surface-panel px-2.5 font-mono text-12-regular text-text-strong outline-none focus:border-[var(--accent-base)]"
                                  />
                                </label>

                                <label class="flex flex-col gap-1">
                                  <span class="text-11-medium text-text-weak">Default watcher model</span>
                                  <input
                                    type="text"
                                    value={watcherModelInput()}
                                    onInput={(e) => setWatcherModelInput(e.currentTarget.value)}
                                    placeholder="Server default"
                                    class="h-8 rounded-md border border-border-base bg-surface-panel px-2.5 font-mono text-12-regular text-text-strong outline-none focus:border-[var(--accent-base)]"
                                  />
                                </label>
                              </div>

                              <Show when={budgetError()}>
                                {(msg) => (
                                  <div class="text-12-regular text-[var(--icon-critical-base)]" role="alert">
                                    {msg()}
                                  </div>
                                )}
                              </Show>

                              <div class="flex items-center justify-end gap-2">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="small"
                                  onClick={() => setBudgetOpen(false)}
                                >
                                  Cancel
                                </Button>
                                <Button type="submit" variant="primary" size="small" disabled={budgetSaving()}>
                                  {budgetSaving() ? "Saving..." : "Save Budget"}
                                </Button>
                              </div>
                            </form>
                          </Show>
                        </div>

                        {/* Recent runs */}
                        <Show
                          when={snap().runs.length > 0}
                          fallback={
                            <div class="rounded-lg border border-border-weak-base bg-background-base px-4 py-8 text-center">
                              <div class="text-13-medium text-text-strong">No Pulse runs yet</div>
                              <div class="mt-1 text-12-regular text-text-weak">
                                Background runs and worktree branches will appear here once triggers fire.
                              </div>
                            </div>
                          }
                        >
                          <div class="flex flex-col gap-2.5">
                            <For each={snap().runs}>
                              {(run) => {
                                const key = runKey(run)
                                const badge = runApprovalBadge(run)
                                const age = formatPulseAge(run.ended || run.started)
                                const dir = () => runDirectory(run)
                                const isDiffOpen = () => Boolean(openDiffs()[key])
                                const diffState = () => diffCache()[key]
                                const isBusy = () => busyRunKey() === key
                                const runErr = () => runErrors()[key]
                                const canInspectDiff = () =>
                                  Boolean(run.branch && dir() && run.approvalStatus !== "discarded")

                                return (
                                  <div class="flex flex-col gap-2.5 rounded-lg border border-border-weak-base bg-background-base p-3">
                                    <div class="flex flex-wrap items-start justify-between gap-2">
                                      <div class="flex flex-wrap items-center gap-2 min-w-0">
                                        <span class="text-13-medium text-text-strong break-words">{run.name}</span>
                                        <span
                                          class={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${badge.class}`}
                                        >
                                          {badge.label}
                                        </span>
                                      </div>
                                      <Show when={age}>
                                        <span class="font-mono text-[11px] text-text-weaker shrink-0">{age}</span>
                                      </Show>
                                    </div>

                                    <div class="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-text-weak">
                                      <Show when={run.model}>
                                        <span class="rounded border border-border-weak-base bg-background-weak px-1.5 py-0.5 max-w-full truncate">
                                          {run.model}
                                        </span>
                                      </Show>
                                      <Show when={run.costUsd !== undefined}>
                                        <span class="rounded border border-border-weak-base bg-background-weak px-1.5 py-0.5 tabular-nums">
                                          {formatPulseCost(run.costUsd)}
                                        </span>
                                      </Show>
                                      <Show when={run.filesChanged > 0 || run.branch}>
                                        <span class="rounded border border-border-weak-base bg-background-weak px-1.5 py-0.5 tabular-nums">
                                          {run.filesChanged} {run.filesChanged === 1 ? "file" : "files"}
                                        </span>
                                      </Show>
                                      <Show when={run.branch}>
                                        <span class="inline-flex items-center gap-1 rounded border border-border-weak-base bg-background-weak px-1.5 py-0.5 max-w-full truncate">
                                          <Icon name="branch" size="small" class="size-3 shrink-0 text-icon-weak" />
                                          <span class="truncate">{run.branch}</span>
                                        </span>
                                      </Show>
                                      <Show when={run.scope}>
                                        <span class="rounded border border-border-weak-base bg-background-weak px-1.5 py-0.5">
                                          {run.scope}
                                        </span>
                                      </Show>
                                      <Show when={run.source}>
                                        <span class="rounded border border-border-weak-base bg-background-weak px-1.5 py-0.5">
                                          {run.source}
                                        </span>
                                      </Show>
                                    </div>

                                    <Show when={run.summary}>
                                      <p class="text-12-regular text-text-base whitespace-pre-wrap break-words">
                                        {run.summary}
                                      </p>
                                    </Show>

                                    <Show when={run.reason}>
                                      <p class="text-12-regular text-text-weak break-words">{run.reason}</p>
                                    </Show>

                                    <Show when={runErr()}>
                                      {(msg) => (
                                        <div
                                          class="rounded-md border border-[color-mix(in_srgb,var(--icon-critical-base)_30%,transparent)] bg-[color-mix(in_srgb,var(--icon-critical-base)_8%,transparent)] px-2.5 py-1.5 text-12-regular text-[var(--icon-critical-base)]"
                                          role="alert"
                                        >
                                          {msg()}
                                        </div>
                                      )}
                                    </Show>

                                    <Show when={run.branch}>
                                      <div class="flex flex-wrap items-center gap-2 pt-0.5">
                                        <Show when={canInspectDiff()}>
                                          <Button
                                            type="button"
                                            variant="secondary"
                                            size="small"
                                            onClick={() => toggleRunDiff(run)}
                                          >
                                            {isDiffOpen() ? "Hide Diff" : "Diff"}
                                          </Button>
                                        </Show>

                                        <Show when={run.approvalStatus === "pending"}>
                                          <Show
                                            when={dir()}
                                            fallback={
                                              <span class="text-11-regular text-text-weaker">
                                                Open repository to inspect or merge branch
                                              </span>
                                            }
                                          >
                                            <Button
                                              type="button"
                                              variant="primary"
                                              size="small"
                                              disabled={Boolean(busyRunKey())}
                                              onClick={() => void mergeRun(run)}
                                            >
                                              {isBusy() ? "Working..." : "Merge"}
                                            </Button>
                                            <Button
                                              type="button"
                                              variant="ghost"
                                              size="small"
                                              disabled={Boolean(busyRunKey())}
                                              onClick={() => void discardRun(run)}
                                            >
                                              Discard
                                            </Button>
                                          </Show>
                                        </Show>
                                      </div>
                                    </Show>

                                    <Show when={isDiffOpen()}>
                                      <div class="flex flex-col gap-2 rounded-md border border-border-weak-base bg-surface-panel overflow-hidden">
                                        <SolidSwitch>
                                          <Match when={!diffState() || diffState()?.status === "loading"}>
                                            <div class="flex items-center gap-2 px-3 py-4 text-12-regular text-text-weak">
                                              <Spinner class="size-3.5" />
                                              <span>Loading diff...</span>
                                            </div>
                                          </Match>

                                          <Match when={diffState()?.status === "error"}>
                                            <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-3 text-12-regular text-[var(--icon-critical-base)]">
                                              <span>
                                                {(diffState() as { status: "error"; message: string }).message}
                                              </span>
                                              <Button
                                                type="button"
                                                variant="ghost"
                                                size="small"
                                                onClick={() => void fetchRunDiff(run)}
                                              >
                                                Retry
                                              </Button>
                                            </div>
                                          </Match>

                                          <Match when={diffState()?.status === "loaded"}>
                                            {(() => {
                                              const data = () =>
                                                (diffState() as { status: "loaded"; data: PulseDiffResponse }).data
                                              const lines = () => (data().diff ? data().diff.split("\n") : [])
                                              return (
                                                <>
                                                  <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-weak-base bg-background-weak px-3 py-1.5 font-mono text-[11px] text-text-weak">
                                                    <span class="truncate">
                                                      {data().baseBranch} .. {run.branch} ({data().files.length}{" "}
                                                      {data().files.length === 1 ? "file" : "files"})
                                                    </span>
                                                    <Show when={data().truncated}>
                                                      <span class="text-[var(--icon-warning-base)]">Truncated</span>
                                                    </Show>
                                                  </div>

                                                  <Show when={data().stat}>
                                                    <pre class="m-0 border-b border-border-weak-base px-3 py-2 font-mono text-[11px] leading-[1.45] text-text-weak overflow-x-auto whitespace-pre">
                                                      {data().stat}
                                                    </pre>
                                                  </Show>

                                                  <Show
                                                    when={lines().length > 0}
                                                    fallback={
                                                      <div class="px-3 py-3 font-mono text-[11px] text-text-weaker">
                                                        No diff content.
                                                      </div>
                                                    }
                                                  >
                                                    <div class="max-h-72 overflow-auto py-1 font-mono text-[11px] leading-[1.5]">
                                                      <For each={lines()}>
                                                        {(line) => (
                                                          <div
                                                            class={`px-3 whitespace-pre min-w-max ${diffLineClass(line)}`}
                                                          >
                                                            {line || " "}
                                                          </div>
                                                        )}
                                                      </For>
                                                    </div>
                                                  </Show>
                                                </>
                                              )
                                            })()}
                                          </Match>
                                        </SolidSwitch>
                                      </div>
                                    </Show>
                                  </div>
                                )
                              }}
                            </For>
                          </div>
                        </Show>
                      </div>
                    </Match>

                    <Match when={tab() === "memory"}>
                      <div class="flex flex-col gap-4" role="tabpanel">
                        {/* Top actions */}
                        <div class="flex flex-wrap items-center justify-between gap-2">
                          <span class="text-12-regular text-text-weak">
                            Persistent notes Pulse shares with background runs.
                          </span>
                          <div class="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              variant="secondary"
                              size="small"
                              disabled={dreaming()}
                              onClick={() => void scanRunsForMemories()}
                            >
                              <Show when={dreaming()}>
                                <Spinner class="size-3" />
                              </Show>
                              <span>{dreaming() ? "Scanning..." : "Scan Runs"}</span>
                            </Button>
                            <Button
                              type="button"
                              variant="primary"
                              size="small"
                              onClick={() => {
                                setEditingSlug(undefined)
                                setAddingMemory((open) => !open)
                              }}
                            >
                              {addingMemory() ? "Close Form" : "+ Add Memory"}
                            </Button>
                          </div>
                        </div>

                        {/* Inline Add Memory form */}
                        <Show when={addingMemory()}>
                          <form
                            onSubmit={submitNewMemory}
                            class="flex flex-col gap-2.5 rounded-lg border border-[color-mix(in_srgb,var(--accent-base)_35%,transparent)] bg-background-base p-3"
                          >
                            <div class="text-13-medium text-text-strong">New Memory</div>
                            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                              <label class="flex flex-col gap-1">
                                <span class="text-11-medium text-text-weak">Title</span>
                                <input
                                  type="text"
                                  required
                                  value={newMemTitle()}
                                  onInput={(e) => setNewMemTitle(e.currentTarget.value)}
                                  placeholder="e.g. Deploy checklist"
                                  class="h-8 rounded-md border border-border-base bg-surface-panel px-2.5 text-12-regular text-text-strong outline-none focus:border-[var(--accent-base)]"
                                />
                              </label>
                              <label class="flex flex-col gap-1">
                                <span class="text-11-medium text-text-weak">Slug (optional)</span>
                                <input
                                  type="text"
                                  value={newMemSlug()}
                                  onInput={(e) => setNewMemSlug(e.currentTarget.value)}
                                  placeholder="Auto-generated from title"
                                  class="h-8 rounded-md border border-border-base bg-surface-panel px-2.5 font-mono text-12-regular text-text-strong outline-none focus:border-[var(--accent-base)]"
                                />
                              </label>
                            </div>
                            <label class="flex flex-col gap-1">
                              <span class="text-11-medium text-text-weak">Content</span>
                              <textarea
                                required
                                rows={3}
                                value={newMemContent()}
                                onInput={(e) => setNewMemContent(e.currentTarget.value)}
                                placeholder="Write concise context, conventions, or lessons learned."
                                class="rounded-md border border-border-base bg-surface-panel px-2.5 py-2 text-12-regular text-text-strong outline-none focus:border-[var(--accent-base)] resize-y"
                              />
                            </label>
                            <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
                              <Switch checked={newMemPinned()} onChange={setNewMemPinned}>
                                Pin to always include
                              </Switch>
                              <div class="flex items-center gap-2">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="small"
                                  onClick={() => setAddingMemory(false)}
                                >
                                  Cancel
                                </Button>
                                <Button
                                  type="submit"
                                  variant="primary"
                                  size="small"
                                  disabled={savingNewMemory() || !newMemTitle().trim() || !newMemContent().trim()}
                                >
                                  {savingNewMemory() ? "Saving..." : "Save Memory"}
                                </Button>
                              </div>
                            </div>
                          </form>
                        </Show>

                        {/* Pending Proposals */}
                        <Show when={snap().pendingMemories.length > 0}>
                          <div class="flex flex-col gap-2">
                            <div class="flex items-center gap-2">
                              <h3 class="text-12-medium text-text-strong uppercase tracking-wider">
                                Pending Proposals
                              </h3>
                              <span class="min-w-[18px] h-[18px] px-1.5 rounded-full bg-[var(--accent-base)] text-[var(--text-on-accent,#ffffff)] font-mono text-[10px] leading-[18px] text-center tabular-nums">
                                {snap().pendingMemories.length}
                              </span>
                            </div>

                            <For each={snap().pendingMemories}>
                              {(item) => {
                                const busy = () => busyMemoryKey() === `pending:${item.id}`
                                const age = formatPulseAge(item.createdAt)
                                const needsOverwrite = () => overwritePendingId() === item.id

                                return (
                                  <div class="flex flex-col gap-2 rounded-lg border border-[color-mix(in_srgb,var(--accent-base)_35%,transparent)] bg-[color-mix(in_srgb,var(--accent-base)_4%,var(--background-base))] p-3">
                                    <div class="flex flex-wrap items-start justify-between gap-2">
                                      <div class="flex flex-wrap items-center gap-1.5 min-w-0">
                                        <span class="text-13-medium text-text-strong break-words">{item.title}</span>
                                        <span class="rounded border border-border-weak-base bg-surface-panel px-1.5 py-0.5 font-mono text-[11px] text-text-weak">
                                          {item.slug}
                                        </span>
                                      </div>
                                      <Show when={age}>
                                        <span class="font-mono text-[11px] text-text-weaker shrink-0">{age}</span>
                                      </Show>
                                    </div>

                                    <div class="flex flex-wrap items-center gap-2 text-11-regular text-text-weak">
                                      <span class="font-mono">source: {item.source}</span>
                                      <Show when={item.reason}>
                                        <span>· {item.reason}</span>
                                      </Show>
                                    </div>

                                    <p class="text-12-regular text-text-base whitespace-pre-wrap break-words">
                                      {item.content}
                                    </p>

                                    <div class="flex flex-wrap items-center gap-2 pt-0.5">
                                      <Button
                                        type="button"
                                        variant="primary"
                                        size="small"
                                        disabled={Boolean(busyMemoryKey())}
                                        onClick={() => void approvePending(item, needsOverwrite())}
                                      >
                                        {busy() ? "Working..." : needsOverwrite() ? "Approve (Overwrite)" : "Approve"}
                                      </Button>
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="small"
                                        disabled={Boolean(busyMemoryKey())}
                                        onClick={() => void rejectPending(item)}
                                      >
                                        Reject
                                      </Button>
                                    </div>
                                  </div>
                                )
                              }}
                            </For>
                          </div>
                        </Show>

                        {/* Saved Memories */}
                        <div class="flex flex-col gap-2">
                          <div class="flex items-center justify-between gap-2">
                            <h3 class="text-12-medium text-text-weak uppercase tracking-wider">Saved Memories</h3>
                            <span class="font-mono text-[11px] text-text-weaker tabular-nums">
                              {sortedMemories().length}
                            </span>
                          </div>

                          <Show
                            when={sortedMemories().length > 0}
                            fallback={
                              <div class="rounded-lg border border-border-weak-base bg-background-base px-4 py-8 text-center">
                                <div class="text-13-medium text-text-strong">No saved memories yet</div>
                                <div class="mt-1 text-12-regular text-text-weak">
                                  Add a memory manually or click Scan Runs to propose notes from recent work.
                                </div>
                              </div>
                            }
                          >
                            <For each={sortedMemories()}>
                              {(memory) => {
                                const isEditing = () => editingSlug() === memory.slug
                                const isConfirmingForget = () => confirmForgetSlug() === memory.slug
                                const updatedAge = formatPulseAge(memory.updatedAt)

                                return (
                                  <div class="flex flex-col gap-2 rounded-lg border border-border-weak-base bg-background-base p-3">
                                    <Show
                                      when={isEditing()}
                                      fallback={
                                        <>
                                          <div class="flex flex-wrap items-start justify-between gap-2">
                                            <div class="flex flex-wrap items-center gap-1.5 min-w-0">
                                              <span class="text-13-medium text-text-strong break-words">
                                                {memory.title || memory.slug}
                                              </span>
                                              <span class="rounded border border-border-weak-base bg-background-weak px-1.5 py-0.5 font-mono text-[11px] text-text-weak">
                                                {memory.slug}
                                              </span>
                                              <Show when={memory.pinned}>
                                                <span class="inline-flex items-center rounded-full border border-[color-mix(in_srgb,var(--accent-base)_35%,transparent)] bg-[color-mix(in_srgb,var(--accent-base)_10%,transparent)] px-2 py-0.5 text-[11px] font-medium text-text-interactive-base">
                                                  Pinned
                                                </span>
                                              </Show>
                                            </div>
                                            <Show when={updatedAge}>
                                              <span class="font-mono text-[11px] text-text-weaker shrink-0">
                                                {updatedAge}
                                              </span>
                                            </Show>
                                          </div>

                                          <Show when={memory.source}>
                                            <div class="font-mono text-[11px] text-text-weaker">
                                              source: {memory.source}
                                            </div>
                                          </Show>

                                          <p class="text-12-regular text-text-base whitespace-pre-wrap break-words">
                                            {memory.content}
                                          </p>

                                          <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
                                            <Button
                                              type="button"
                                              variant="ghost"
                                              size="small"
                                              disabled={Boolean(busyMemoryKey())}
                                              onClick={() => startEditMemory(memory)}
                                            >
                                              Edit
                                            </Button>
                                            <Button
                                              type="button"
                                              variant="ghost"
                                              size="small"
                                              disabled={Boolean(busyMemoryKey())}
                                              onClick={() => void togglePinMemory(memory)}
                                            >
                                              {memory.pinned ? "Unpin" : "Pin"}
                                            </Button>
                                            <Show
                                              when={isConfirmingForget()}
                                              fallback={
                                                <Button
                                                  type="button"
                                                  variant="ghost"
                                                  size="small"
                                                  disabled={Boolean(busyMemoryKey())}
                                                  onClick={() => setConfirmForgetSlug(memory.slug)}
                                                >
                                                  Forget
                                                </Button>
                                              }
                                            >
                                              <Button
                                                type="button"
                                                variant="primary"
                                                size="small"
                                                disabled={Boolean(busyMemoryKey())}
                                                onClick={() => void forgetMemory(memory)}
                                              >
                                                Confirm Forget
                                              </Button>
                                              <Button
                                                type="button"
                                                variant="ghost"
                                                size="small"
                                                onClick={() => setConfirmForgetSlug(undefined)}
                                              >
                                                Cancel
                                              </Button>
                                            </Show>
                                          </div>
                                        </>
                                      }
                                    >
                                      <form onSubmit={(e) => void submitEditMemory(e, memory)} class="flex flex-col gap-2.5">
                                        <div class="flex items-center justify-between gap-2">
                                          <span class="text-12-medium text-text-strong">Editing {memory.slug}</span>
                                        </div>
                                        <label class="flex flex-col gap-1">
                                          <span class="text-11-medium text-text-weak">Title</span>
                                          <input
                                            type="text"
                                            required
                                            value={editTitle()}
                                            onInput={(e) => setEditTitle(e.currentTarget.value)}
                                            class="h-8 rounded-md border border-border-base bg-surface-panel px-2.5 text-12-regular text-text-strong outline-none focus:border-[var(--accent-base)]"
                                          />
                                        </label>
                                        <label class="flex flex-col gap-1">
                                          <span class="text-11-medium text-text-weak">Content</span>
                                          <textarea
                                            required
                                            rows={4}
                                            value={editContent()}
                                            onInput={(e) => setEditContent(e.currentTarget.value)}
                                            class="rounded-md border border-border-base bg-surface-panel px-2.5 py-2 text-12-regular text-text-strong outline-none focus:border-[var(--accent-base)] resize-y"
                                          />
                                        </label>
                                        <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                                          <Switch checked={editPinned()} onChange={setEditPinned}>
                                            Pinned
                                          </Switch>
                                          <div class="flex items-center gap-2">
                                            <Button
                                              type="button"
                                              variant="ghost"
                                              size="small"
                                              onClick={() => setEditingSlug(undefined)}
                                            >
                                              Cancel
                                            </Button>
                                            <Button
                                              type="submit"
                                              variant="primary"
                                              size="small"
                                              disabled={savingEdit() || !editTitle().trim() || !editContent().trim()}
                                            >
                                              {savingEdit() ? "Saving..." : "Save"}
                                            </Button>
                                          </div>
                                        </div>
                                      </form>
                                    </Show>
                                  </div>
                                )
                              }}
                            </For>
                          </Show>
                        </div>
                      </div>
                    </Match>

                    <Match when={tab() === "triggers"}>
                      <div class="flex flex-col gap-5" role="tabpanel">
                        {/* Configured Triggers */}
                        <div class="flex flex-col gap-2">
                          <div class="flex items-center justify-between gap-2">
                            <h3 class="text-12-medium text-text-weak uppercase tracking-wider">Triggers</h3>
                            <span class="font-mono text-[11px] text-text-weaker tabular-nums">
                              {triggersSummary().enabled} active / {triggersSummary().total}
                            </span>
                          </div>

                          <Show
                            when={snap().triggers.length > 0}
                            fallback={
                              <div class="rounded-lg border border-border-weak-base bg-background-base px-4 py-6 text-center">
                                <div class="text-13-medium text-text-strong">No triggers configured</div>
                                <div class="mt-1 text-12-regular text-text-weak">
                                  Add one from your terminal with{" "}
                                  <code class="rounded bg-background-weak px-1.5 py-0.5 font-mono text-[11px] text-text-strong">
                                    praex pulse trigger add
                                  </code>
                                  .
                                </div>
                              </div>
                            }
                          >
                            <For each={snap().triggers}>
                              {(trigger) => {
                                const firedAge = formatPulseAge(trigger.lastFiredAt)
                                const busy = () => busyTriggerId() === trigger.id

                                return (
                                  <div class="flex flex-col gap-2 rounded-lg border border-border-weak-base bg-background-base p-3">
                                    <div class="flex items-start justify-between gap-3">
                                      <div class="flex flex-wrap items-center gap-1.5 min-w-0">
                                        <span class="text-13-medium text-text-strong break-words">{trigger.name}</span>
                                        <span class="rounded border border-border-weak-base bg-background-weak px-1.5 py-0.5 font-mono text-[11px] text-text-weak">
                                          {trigger.type}
                                        </span>
                                        <span class="rounded border border-border-weak-base bg-background-weak px-1.5 py-0.5 font-mono text-[11px] text-text-weak">
                                          {trigger.scope}
                                        </span>
                                      </div>

                                      <div class="shrink-0">
                                        <Switch
                                          checked={trigger.enabled}
                                          disabled={busy()}
                                          hideLabel
                                          onChange={(next) => void toggleTrigger(trigger, next)}
                                        >
                                          Toggle {trigger.name}
                                        </Switch>
                                      </div>
                                    </div>

                                    <div class="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-text-weak">
                                      <Show when={trigger.dir}>
                                        <span class="rounded border border-border-weak-base bg-surface-panel px-1.5 py-0.5 max-w-full truncate">
                                          {trigger.dir}
                                        </span>
                                      </Show>
                                      <Show when={trigger.branch}>
                                        <span class="rounded border border-border-weak-base bg-surface-panel px-1.5 py-0.5">
                                          branch: {trigger.branch}
                                        </span>
                                      </Show>
                                      <Show when={trigger.filePath}>
                                        <span class="rounded border border-border-weak-base bg-surface-panel px-1.5 py-0.5">
                                          file: {trigger.filePath}
                                        </span>
                                      </Show>
                                      <Show when={trigger.pattern}>
                                        <span class="rounded border border-border-weak-base bg-surface-panel px-1.5 py-0.5">
                                          pattern: {trigger.pattern}
                                        </span>
                                      </Show>
                                      <Show when={trigger.workflow}>
                                        <span class="rounded border border-border-weak-base bg-surface-panel px-1.5 py-0.5">
                                          workflow: {trigger.workflow}
                                        </span>
                                      </Show>
                                      <Show when={trigger.model}>
                                        <span class="rounded border border-border-weak-base bg-surface-panel px-1.5 py-0.5">
                                          {trigger.model}
                                        </span>
                                      </Show>
                                      <span class="text-text-weaker">cooldown {trigger.cooldownSec}s</span>
                                      <span class="text-text-weaker">
                                        · {firedAge ? `last fired ${firedAge}` : "never fired"}
                                      </span>
                                    </div>

                                    <Show when={trigger.prompt}>
                                      <p class="text-12-regular text-text-base whitespace-pre-wrap break-words">
                                        {trigger.prompt}
                                      </p>
                                    </Show>
                                  </div>
                                )
                              }}
                            </For>
                          </Show>
                        </div>

                        {/* Bridges Summary */}
                        <div class="flex flex-col gap-2">
                          <div class="flex flex-wrap items-center justify-between gap-2">
                            <h3 class="text-12-medium text-text-weak uppercase tracking-wider">Bridges</h3>
                            <span class="text-11-regular text-text-weaker">
                              Configure via{" "}
                              <code class="rounded bg-background-weak px-1.5 py-0.5 font-mono text-[11px] text-text-base">
                                praex pulse bridge
                              </code>
                            </span>
                          </div>

                          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                            <For each={displayedBridges()}>
                              {(bridge) => {
                                const statusLabel = () => {
                                  if (bridge.enabled && bridge.configured) return "Active"
                                  if (bridge.configured) return "Disabled"
                                  return "Not configured"
                                }
                                const dotClass = () => {
                                  if (bridge.enabled && bridge.configured) return "bg-[var(--icon-success-base)]"
                                  if (bridge.configured) return "bg-[var(--icon-warning-base)]"
                                  return "bg-icon-weaker"
                                }

                                return (
                                  <div class="flex flex-col gap-1.5 rounded-lg border border-border-weak-base bg-background-base p-3">
                                    <div class="flex items-center justify-between gap-2">
                                      <span class="text-13-medium text-text-strong">
                                        {BRIDGE_LABELS[bridge.kind] ?? bridge.kind}
                                      </span>
                                      <span class="inline-flex items-center gap-1.5 text-11-medium text-text-weak">
                                        <span class={`size-1.5 rounded-full shrink-0 ${dotClass()}`} />
                                        <span>{statusLabel()}</span>
                                      </span>
                                    </div>
                                    <Show when={bridge.envVar}>
                                      <div class="font-mono text-[11px] text-text-weaker truncate" title={bridge.envVar}>
                                        {bridge.envVar}
                                      </div>
                                    </Show>
                                    <div class="flex flex-wrap items-center gap-2 font-mono text-[11px] text-text-weak">
                                      <Show when={bridge.configured}>
                                        <span>{bridge.allowlistCount} allowed</span>
                                      </Show>
                                      <Show when={bridge.target}>
                                        <span class="truncate">{bridge.target}</span>
                                      </Show>
                                    </div>
                                  </div>
                                )
                              }}
                            </For>
                          </div>
                        </div>
                      </div>
                    </Match>
                  </SolidSwitch>
                )
              }}
            </Match>
          </SolidSwitch>
        </div>
      </div>
    </Dialog>
  )
}
