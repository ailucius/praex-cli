import { authTokenFromCredentials } from "@/utils/server"

export type PulseRunApprovalStatus = "pending" | "merged" | "discarded" | "none"

export type PulseBudget = {
  dailyBudgetUsd: number | null
  maxRunsPerDay: number | null
  defaultWatcherModel?: string
}

export type PulseToday = {
  runs: number
  costUsd: number
  skipped: number
  overBudget: boolean
  reason?: string
}

export type PulseDaemon = {
  running: boolean
  installed: boolean
  stale: boolean
  pid?: number
  lastTickAt?: number
  pollIntervalSec?: number
}

export type PulseRun = {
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
  approvalStatus: PulseRunApprovalStatus
}

export type PulseTrigger = {
  id: string
  name: string
  enabled: boolean
  type: "git-branch" | "file-pattern" | "ci-failure"
  dir: string
  prompt: string
  scope: "read-only" | "workspace" | "full"
  model?: string
  cooldownSec: number
  branch?: string
  filePath?: string
  pattern?: string
  workflow?: string
  createdAt: number
  lastFiredAt?: number
}

export type PulseBridge = {
  kind: "telegram" | "slack" | "imap"
  enabled: boolean
  configured: boolean
  allowlistCount: number
  envVar: string
  target?: string
}

export type PulseMemory = {
  slug: string
  title: string
  content: string
  pinned: boolean
  source?: string
  updatedAt?: string
}

export type PulsePendingMemory = {
  id: string
  slug: string
  title: string
  content: string
  source: string
  createdAt: number
  reason?: string
}

export type PulseSnapshot = {
  budget: PulseBudget
  today: PulseToday
  daemon: PulseDaemon
  runs: PulseRun[]
  triggers: PulseTrigger[]
  bridges: PulseBridge[]
  memories: PulseMemory[]
  pendingMemories: PulsePendingMemory[]
}

export type PulseDiffResponse = {
  ok: boolean
  stat: string
  diff: string
  files: string[]
  baseBranch: string
  truncated?: boolean
  error?: string
}

export type PulseApproveResponse = {
  ok: boolean
  branch: string
  mergedInto?: string
  commitSha?: string
  conflict?: boolean
  error?: string
}

export type PulseDiscardResponse = {
  ok: boolean
  branch: string
  error?: string
}

export type PulseBudgetUpdate = {
  dailyBudgetUsd?: number | null
  maxRunsPerDay?: number | null
  defaultWatcherModel?: string | null
}

export type PulseBudgetResponse = {
  ok: boolean
  budget?: PulseBudget
  error?: string
}

export type PulseMemorySave = {
  slug?: string
  title: string
  content: string
  pinned?: boolean
  source?: string
}

export type PulseMemoryResponse = {
  ok: boolean
  memory?: PulseMemory
  error?: string
}

export type PulseDreamResponse = {
  ok: boolean
  proposed?: number
  error?: string
}

export type PulseActionResponse = {
  ok: boolean
  error?: string
}

export type PulseFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export type PulseClientOptions = {
  headers?: Record<string, string>
}

export const PULSE_UPGRADE_MESSAGE = "Update Praex CLI to v0.1.99+ for Pulse"

export class PulseApiError extends Error {
  readonly status?: number
  readonly unsupported: boolean

  constructor(message: string, opts?: { status?: number; unsupported?: boolean }) {
    super(message)
    this.name = "PulseApiError"
    this.status = opts?.status
    this.unsupported = opts?.unsupported === true
  }
}

export function isPulseUnsupportedError(err: unknown): boolean {
  return err instanceof PulseApiError && err.unsupported
}

export function pulseAuthHeaders(http?: { username?: string; password?: string }): Record<string, string> {
  if (!http?.password) return {}
  return {
    Authorization: `Basic ${authTokenFromCredentials({ username: http.username, password: http.password })}`,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function approvalStatusOf(value: unknown): PulseRunApprovalStatus {
  if (value === "pending" || value === "merged" || value === "discarded" || value === "none") return value
  return "none"
}

export function parsePulseSnapshot(raw: unknown): PulseSnapshot {
  if (!isRecord(raw) || !isRecord(raw.budget) || !isRecord(raw.today) || !isRecord(raw.daemon)) {
    throw new PulseApiError(PULSE_UPGRADE_MESSAGE, { unsupported: true })
  }

  const budget: PulseBudget = {
    dailyBudgetUsd: nullableNumber(raw.budget.dailyBudgetUsd),
    maxRunsPerDay: nullableNumber(raw.budget.maxRunsPerDay),
    defaultWatcherModel: optionalString(raw.budget.defaultWatcherModel),
  }

  const today: PulseToday = {
    runs: finiteNumber(raw.today.runs, 0),
    costUsd: finiteNumber(raw.today.costUsd, 0),
    skipped: finiteNumber(raw.today.skipped, 0),
    overBudget: raw.today.overBudget === true,
    reason: optionalString(raw.today.reason),
  }

  const daemon: PulseDaemon = {
    running: raw.daemon.running === true,
    installed: raw.daemon.installed === true,
    stale: raw.daemon.stale === true,
    pid: typeof raw.daemon.pid === "number" ? raw.daemon.pid : undefined,
    lastTickAt: typeof raw.daemon.lastTickAt === "number" ? raw.daemon.lastTickAt : undefined,
    pollIntervalSec: typeof raw.daemon.pollIntervalSec === "number" ? raw.daemon.pollIntervalSec : undefined,
  }

  const runs: PulseRun[] = Array.isArray(raw.runs)
    ? raw.runs.filter(isRecord).map((item) => ({
        name: typeof item.name === "string" ? item.name : "pulse",
        started: finiteNumber(item.started, 0),
        ended: finiteNumber(item.ended, 0),
        result: typeof item.result === "string" ? item.result : "unknown",
        sessionID: typeof item.sessionID === "string" ? item.sessionID : null,
        branch: typeof item.branch === "string" ? item.branch : null,
        filesChanged: finiteNumber(item.filesChanged, 0),
        summary: typeof item.summary === "string" ? item.summary : "",
        dir: optionalString(item.dir),
        model: optionalString(item.model),
        costUsd: typeof item.costUsd === "number" && Number.isFinite(item.costUsd) ? item.costUsd : undefined,
        source: optionalString(item.source),
        scope: optionalString(item.scope),
        reason: optionalString(item.reason),
        approvalStatus: approvalStatusOf(item.approvalStatus),
      }))
    : []

  const triggers: PulseTrigger[] = Array.isArray(raw.triggers)
    ? raw.triggers.filter(isRecord).map((item) => ({
        id: typeof item.id === "string" ? item.id : "",
        name: typeof item.name === "string" ? item.name : "Trigger",
        enabled: item.enabled === true,
        type:
          item.type === "git-branch" || item.type === "file-pattern" || item.type === "ci-failure"
            ? item.type
            : "git-branch",
        dir: typeof item.dir === "string" ? item.dir : "",
        prompt: typeof item.prompt === "string" ? item.prompt : "",
        scope:
          item.scope === "read-only" || item.scope === "workspace" || item.scope === "full"
            ? item.scope
            : "workspace",
        model: optionalString(item.model),
        cooldownSec: finiteNumber(item.cooldownSec, 0),
        branch: optionalString(item.branch),
        filePath: optionalString(item.filePath),
        pattern: optionalString(item.pattern),
        workflow: optionalString(item.workflow),
        createdAt: finiteNumber(item.createdAt, 0),
        lastFiredAt: typeof item.lastFiredAt === "number" ? item.lastFiredAt : undefined,
      }))
    : []

  const bridges: PulseBridge[] = Array.isArray(raw.bridges)
    ? raw.bridges.filter(isRecord).map((item) => ({
        kind: item.kind === "telegram" || item.kind === "slack" || item.kind === "imap" ? item.kind : "telegram",
        enabled: item.enabled === true,
        configured: item.configured === true,
        allowlistCount: finiteNumber(item.allowlistCount, 0),
        envVar: typeof item.envVar === "string" ? item.envVar : "",
        target: optionalString(item.target),
      }))
    : []

  const memories: PulseMemory[] = Array.isArray(raw.memories)
    ? raw.memories.filter(isRecord).map((item) => ({
        slug: typeof item.slug === "string" ? item.slug : "",
        title: typeof item.title === "string" ? item.title : "",
        content: typeof item.content === "string" ? item.content : "",
        pinned: item.pinned === true,
        source: optionalString(item.source),
        updatedAt: optionalString(item.updatedAt),
      }))
    : []

  const pendingMemories: PulsePendingMemory[] = Array.isArray(raw.pendingMemories)
    ? raw.pendingMemories.filter(isRecord).map((item) => ({
        id: typeof item.id === "string" ? item.id : "",
        slug: typeof item.slug === "string" ? item.slug : "",
        title: typeof item.title === "string" ? item.title : "",
        content: typeof item.content === "string" ? item.content : "",
        source: typeof item.source === "string" ? item.source : "",
        createdAt: finiteNumber(item.createdAt, 0),
        reason: optionalString(item.reason),
      }))
    : []

  return { budget, today, daemon, runs, triggers, bridges, memories, pendingMemories }
}

export function countPulsePendingBreakdown(
  snapshot: Pick<PulseSnapshot, "runs" | "pendingMemories"> | null | undefined,
): { runs: number; memories: number; total: number } {
  if (!snapshot) return { runs: 0, memories: 0, total: 0 }
  const runs = snapshot.runs.filter((run) => run.approvalStatus === "pending").length
  const memories = snapshot.pendingMemories.length
  return { runs, memories, total: runs + memories }
}

export function countPulsePending(
  snapshot: Pick<PulseSnapshot, "runs" | "pendingMemories"> | null | undefined,
): number {
  return countPulsePendingBreakdown(snapshot).total
}

export function formatPulseCost(costUsd: number | null | undefined): string {
  if (costUsd == null || !Number.isFinite(costUsd) || costUsd <= 0) return "$0.00"
  if (costUsd < 0.01) return "<$0.01"
  return `$${costUsd.toFixed(2)}`
}

function formatBudgetCap(dailyBudgetUsd: number | null): string {
  if (dailyBudgetUsd == null || !Number.isFinite(dailyBudgetUsd)) return "Unlimited"
  if (dailyBudgetUsd <= 0) return "$0 local-only"
  const formatted = Number.isInteger(dailyBudgetUsd) ? String(dailyBudgetUsd) : dailyBudgetUsd.toFixed(2)
  return `$${formatted}`
}

export function formatPulseBudget(today: PulseToday, budget: PulseBudget): string {
  const spend = `${formatPulseCost(today.costUsd)} / ${formatBudgetCap(budget.dailyBudgetUsd)}`
  const runsLabel =
    budget.maxRunsPerDay != null && Number.isFinite(budget.maxRunsPerDay)
      ? `${today.runs}/${budget.maxRunsPerDay} runs`
      : `${today.runs} ${today.runs === 1 ? "run" : "runs"}`
  return `${spend} · ${runsLabel}`
}

export function formatPulseAge(timestamp: number | string | null | undefined, nowMs = Date.now()): string {
  if (timestamp == null || timestamp === "") return ""
  const ms = typeof timestamp === "number" ? timestamp : Date.parse(timestamp)
  if (!Number.isFinite(ms) || ms <= 0) return ""
  const diff = nowMs - ms
  if (diff < 45_000) return "just now"
  if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))}m ago`
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)}h ago`
  return `${Math.round(diff / 86_400_000)}d ago`
}

export type DiffLineKind = "add" | "delete" | "hunk" | "header" | "context"

export function classifyDiffLine(line: string): DiffLineKind {
  if (
    line.startsWith("diff --git") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("new file mode") ||
    line.startsWith("deleted file mode") ||
    line.startsWith("rename ")
  ) {
    return "header"
  }
  if (line.startsWith("@@")) return "hunk"
  if (line.startsWith("+")) return "add"
  if (line.startsWith("-")) return "delete"
  return "context"
}

async function readJsonSafe(res: Response): Promise<{ parsed: unknown; isJson: boolean }> {
  const contentType = res.headers?.get?.("content-type") ?? ""
  const text = await res.text()
  if (!text.trim()) return { parsed: undefined, isJson: false }
  if (contentType.includes("text/html") || text.trimStart().startsWith("<")) {
    return { parsed: undefined, isJson: false }
  }
  try {
    return { parsed: JSON.parse(text), isJson: true }
  } catch {
    return { parsed: undefined, isJson: false }
  }
}

function errorMessageFrom(parsed: unknown, status: number): string {
  if (isRecord(parsed) && typeof parsed.error === "string" && parsed.error.trim()) {
    return parsed.error
  }
  if (isRecord(parsed) && typeof parsed.message === "string" && parsed.message.trim()) {
    return parsed.message
  }
  return `Pulse request failed (${status})`
}

export function createPulseClient(baseUrl: string, fetcher: PulseFetch = fetch, options?: PulseClientOptions) {
  const root = baseUrl.replace(/\/+$/, "")
  const baseHeaders = options?.headers ?? {}

  async function requestRaw(path: string, init?: RequestInit): Promise<Response> {
    try {
      return await fetcher(`${root}${path}`, {
        ...init,
        headers: {
          ...baseHeaders,
          ...(init?.headers instanceof Headers
            ? Object.fromEntries(init.headers.entries())
            : (init?.headers as Record<string, string> | undefined)),
        },
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new PulseApiError(msg || "Could not reach Praex server")
    }
  }

  async function requestAction<T extends { ok: boolean; error?: string }>(path: string, init?: RequestInit): Promise<T> {
    const res = await requestRaw(path, init)
    if (res.status === 404) {
      throw new PulseApiError(PULSE_UPGRADE_MESSAGE, { status: 404, unsupported: true })
    }
    const { parsed, isJson } = await readJsonSafe(res)
    if (isJson && isRecord(parsed) && typeof parsed.ok === "boolean") {
      return parsed as T
    }
    if (!res.ok) {
      throw new PulseApiError(errorMessageFrom(parsed, res.status), { status: res.status })
    }
    if (!isJson) {
      throw new PulseApiError(PULSE_UPGRADE_MESSAGE, { status: res.status, unsupported: true })
    }
    return parsed as T
  }

  async function postAction<T extends { ok: boolean; error?: string }>(path: string, body?: unknown): Promise<T> {
    return requestAction<T>(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? "{}" : JSON.stringify(body),
    })
  }

  return {
    async snapshot(): Promise<PulseSnapshot> {
      const res = await requestRaw("/praex/pulse/snapshot", { method: "GET" })
      if (res.status === 404) {
        throw new PulseApiError(PULSE_UPGRADE_MESSAGE, { status: 404, unsupported: true })
      }
      const { parsed, isJson } = await readJsonSafe(res)
      if (!res.ok) {
        throw new PulseApiError(errorMessageFrom(parsed, res.status), { status: res.status })
      }
      if (!isJson) {
        throw new PulseApiError(PULSE_UPGRADE_MESSAGE, { status: res.status, unsupported: true })
      }
      return parsePulseSnapshot(parsed)
    },

    async diff(dir: string, branch: string): Promise<PulseDiffResponse> {
      const query = `dir=${encodeURIComponent(dir)}&branch=${encodeURIComponent(branch)}`
      return requestAction<PulseDiffResponse>(`/praex/pulse/diff?${query}`, { method: "GET" })
    },

    async approve(dir: string, branch: string): Promise<PulseApproveResponse> {
      return postAction<PulseApproveResponse>("/praex/pulse/approve", { dir, branch })
    },

    async discard(dir: string, branch: string): Promise<PulseDiscardResponse> {
      return postAction<PulseDiscardResponse>("/praex/pulse/discard", { dir, branch })
    },

    async updateBudget(input: PulseBudgetUpdate): Promise<PulseBudgetResponse> {
      return postAction<PulseBudgetResponse>("/praex/pulse/budget", input)
    },

    async saveMemory(input: PulseMemorySave): Promise<PulseMemoryResponse> {
      return postAction<PulseMemoryResponse>("/praex/pulse/memory", input)
    },

    async pinMemory(slug: string, pinned: boolean): Promise<PulseActionResponse> {
      return postAction<PulseActionResponse>("/praex/pulse/memory/pin", { slug, pinned })
    },

    async forgetMemory(slug: string): Promise<PulseActionResponse> {
      return postAction<PulseActionResponse>("/praex/pulse/memory/forget", { slug })
    },

    async approvePendingMemory(id: string, overwrite?: boolean): Promise<PulseActionResponse> {
      return postAction<PulseActionResponse>(
        "/praex/pulse/memory/pending/approve",
        overwrite === undefined ? { id } : { id, overwrite },
      )
    },

    async rejectPendingMemory(id: string): Promise<PulseActionResponse> {
      return postAction<PulseActionResponse>("/praex/pulse/memory/pending/reject", { id })
    },

    async dreamMemories(): Promise<PulseDreamResponse> {
      return postAction<PulseDreamResponse>("/praex/pulse/memory/dream")
    },

    async toggleTrigger(id: string, enabled: boolean): Promise<PulseActionResponse> {
      return postAction<PulseActionResponse>("/praex/pulse/trigger/toggle", { id, enabled })
    },
  }
}

export type PulseClient = ReturnType<typeof createPulseClient>
