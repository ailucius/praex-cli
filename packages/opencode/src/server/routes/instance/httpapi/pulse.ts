import path from "node:path"
import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { evaluatePulseBudget, summarizeTodayUsage } from "@/pulse/budget"
import { getPulseDaemonStatus } from "@/pulse/daemon"
import {
  approvePendingMemory,
  dreamPendingMemories,
  forgetMemory,
  listMemories,
  listPendingMemories,
  rejectPendingMemory,
  setMemoryPinned,
  upsertMemory,
  type MemoryEntry,
  type PendingMemory,
} from "@/pulse/memory"
import {
  loadApprovals,
  loadPulseConfig,
  PulseError,
  resolveSecret,
  savePulseConfig,
  validateBudgetPolicy,
  type PulseBudgetPolicy,
  type PulseTrigger,
} from "@/pulse/store"
import {
  discardWorktreeBranch,
  getWorktreeDiff,
  isPulseBranch,
  mergeWorktreeBranch,
} from "@/pulse/worktree"
import { REMOTE_HEADER } from "@/remote/tunnel"
import { loadSchedules, readRuns, type Schedule } from "@/schedule/store"

export type PulseHttpDeps = {
  configFile?: string
  secretsFile?: string
  runsFile?: string
  schedulesFile?: string
  approvalsFile?: string
  daemonStatusFile?: string
  memoryDir?: string
  env?: Record<string, string | undefined>
  now?: () => number
  isDaemonAlive?: (pid: number) => boolean
  daemonPlatform?: NodeJS.Platform
  daemonHome?: string
}

export type PulseSnapshotBridge = {
  kind: "telegram" | "slack" | "imap"
  enabled: boolean
  configured: boolean
  allowlistCount: number
  envVar: string
  target?: string
}

export type PulseSnapshotRun = {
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

export type PulseSnapshotMemory = {
  slug: string
  title: string
  content: string
  pinned: boolean
  source?: string
  updatedAt?: string
}

export type PulseSnapshotPendingMemory = {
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
  runs: PulseSnapshotRun[]
  triggers: PulseTrigger[]
  bridges: PulseSnapshotBridge[]
  memories: PulseSnapshotMemory[]
  pendingMemories: PulseSnapshotPendingMemory[]
}

export type PulseJsonResult = {
  status: 200 | 400 | 403 | 404
  body: unknown
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function sanitizeMemory(entry: MemoryEntry): PulseSnapshotMemory {
  return {
    slug: entry.slug,
    title: entry.title,
    content: entry.content,
    pinned: entry.pinned,
    source: entry.source,
    ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
  }
}

function sanitizePendingMemory(entry: PendingMemory): PulseSnapshotPendingMemory {
  return {
    id: entry.id,
    slug: entry.slug,
    title: entry.title,
    content: entry.content,
    source: entry.source,
    createdAt: entry.createdAt,
    ...(entry.reason ? { reason: entry.reason } : {}),
  }
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message
  return fallback
}

function pulseErrorStatus(err: unknown): 400 | 404 {
  const msg = errorMessage(err, "")
  return /not found/i.test(msg) ? 404 : 400
}

function safeLoadSchedules(file?: string): Schedule[] {
  try {
    return loadSchedules(file)
  } catch {
    return []
  }
}

function safeLoadApprovals(file?: string) {
  try {
    return loadApprovals(file)
  } catch {
    return { version: 1 as const, records: {} }
  }
}

export function buildPulseSnapshot(deps: PulseHttpDeps = {}): PulseSnapshot {
  const now = (deps.now ?? Date.now)()
  const cfg = loadPulseConfig(deps.configFile)
  const allRuns = readRuns({ file: deps.runsFile, limit: 1000 })
  const usage = summarizeTodayUsage(allRuns, now)
  const decision = evaluatePulseBudget(allRuns, cfg.budget, cfg.budget.defaultWatcherModel, now)
  const approvals = safeLoadApprovals(deps.approvalsFile)
  const schedules = safeLoadSchedules(deps.schedulesFile)

  const triggerById = new Map<string, PulseTrigger>()
  const triggerByName = new Map<string, PulseTrigger>()
  for (const t of cfg.triggers) {
    triggerById.set(t.id, t)
    if (!triggerByName.has(t.name)) triggerByName.set(t.name, t)
  }

  const scheduleByName = new Map<string, Schedule>()
  for (const s of schedules) {
    if (!scheduleByName.has(s.name)) scheduleByName.set(s.name, s)
  }

  const sortedRuns = [...allRuns].sort((a, b) => b.started - a.started)
  const runs: PulseSnapshotRun[] = sortedRuns.slice(0, 20).map((r) => {
    const dir =
      r.dir ||
      (r.branch ? approvals.records[r.branch]?.dir : undefined) ||
      (r.triggerId ? triggerById.get(r.triggerId)?.dir : undefined) ||
      triggerById.get(r.name)?.dir ||
      triggerByName.get(r.name)?.dir ||
      scheduleByName.get(r.name)?.dir

    const approvalStatus: PulseSnapshotRun["approvalStatus"] = r.branch
      ? (approvals.records[r.branch]?.status ?? (isPulseBranch(r.branch) ? "pending" : "none"))
      : "none"

    return {
      name: r.name,
      started: r.started,
      ended: r.ended,
      result: r.result,
      sessionID: r.sessionID,
      branch: r.branch,
      filesChanged: r.filesChanged,
      summary: r.summary,
      ...(dir ? { dir } : {}),
      ...(r.model ? { model: r.model } : {}),
      ...(typeof r.costUsd === "number" ? { costUsd: r.costUsd } : {}),
      ...(r.source ? { source: r.source } : {}),
      ...(r.scope ? { scope: r.scope } : {}),
      ...(r.reason ? { reason: r.reason } : {}),
      approvalStatus,
    }
  })

  const daemonInfo = getPulseDaemonStatus({
    statusFile: deps.daemonStatusFile,
    now: () => now,
    isAlive: deps.isDaemonAlive,
    platform: deps.daemonPlatform,
    home: deps.daemonHome,
  })

  const daemon: PulseSnapshot["daemon"] = {
    running: daemonInfo.running,
    installed: daemonInfo.installed,
    stale: daemonInfo.stale,
    ...(daemonInfo.status
      ? {
          pid: daemonInfo.status.pid,
          lastTickAt: daemonInfo.status.lastTickAt,
          pollIntervalSec: daemonInfo.status.pollIntervalSec,
        }
      : {}),
  }

  const secretSet = (envVar: string) =>
    Boolean(resolveSecret(envVar, { env: deps.env, secretsFile: deps.secretsFile }))

  const tg = cfg.bridges.telegram
  const tgEnv = tg?.botTokenEnv ?? "PRAEX_TELEGRAM_BOT_TOKEN"
  const sl = cfg.bridges.slack
  const slEnv = sl?.botTokenEnv ?? "PRAEX_SLACK_BOT_TOKEN"
  const im = cfg.bridges.imap
  const imEnv = im?.passwordEnv ?? "PRAEX_IMAP_PASSWORD"

  const bridges: PulseSnapshotBridge[] = [
    {
      kind: "telegram",
      enabled: Boolean(tg?.enabled),
      configured: Boolean(tg && secretSet(tgEnv)),
      allowlistCount: tg?.allowedChatIds.length ?? 0,
      envVar: tgEnv,
    },
    {
      kind: "slack",
      enabled: Boolean(sl?.enabled),
      configured: Boolean(sl && sl.channelId && secretSet(slEnv)),
      allowlistCount: sl?.allowedUserIds.length ?? 0,
      envVar: slEnv,
      ...(sl?.channelId ? { target: sl.channelId } : {}),
    },
    {
      kind: "imap",
      enabled: Boolean(im?.enabled),
      configured: Boolean(im && im.host && im.username && secretSet(imEnv)),
      allowlistCount: im?.allowedSenders.length ?? 0,
      envVar: imEnv,
      ...(im?.host ? { target: `${im.host}:${im.port}` } : {}),
    },
  ]

  const memories = listMemories({ dir: deps.memoryDir }).map(sanitizeMemory)
  const pendingMemories = listPendingMemories({ dir: deps.memoryDir }).map(sanitizePendingMemory)

  return {
    budget: cfg.budget,
    today: {
      runs: usage.todayRuns,
      costUsd: usage.todayCostUsd,
      skipped: usage.skippedToday,
      overBudget: !decision.allowed,
      ...(decision.reason ? { reason: decision.reason } : {}),
    },
    daemon,
    runs,
    triggers: cfg.triggers,
    bridges,
    memories,
    pendingMemories,
  }
}

export function handlePulseSnapshot(deps: PulseHttpDeps = {}): PulseJsonResult {
  try {
    return { status: 200, body: buildPulseSnapshot(deps) }
  } catch (err) {
    return { status: 400, body: { ok: false, error: errorMessage(err, "Failed to load Pulse snapshot.") } }
  }
}

export function handlePulseDiff(
  url: URL,
  deps: PulseHttpDeps = {},
  opts: { remote?: boolean } = {},
): PulseJsonResult {
  const dir = url.searchParams.get("dir")?.trim() ?? ""
  const branch = url.searchParams.get("branch")?.trim() ?? ""
  if (opts.remote && (!dir || !path.isAbsolute(dir))) {
    return {
      status: 403,
      body: { ok: false, error: "A valid workspace directory is required over Remote Control." },
    }
  }
  if (!dir || !branch) {
    return { status: 400, body: { ok: false, error: "Both dir and branch query parameters are required." } }
  }
  const result = getWorktreeDiff(dir, branch)
  return { status: result.ok ? 200 : 400, body: result }
}

export function handlePulseApprove(
  body: unknown,
  deps: PulseHttpDeps = {},
  opts: { remote?: boolean } = {},
): PulseJsonResult {
  if (!isPlainObject(body)) {
    return { status: 400, body: { ok: false, error: "Invalid JSON request body." } }
  }
  const dir = typeof body.dir === "string" ? body.dir.trim() : ""
  const branch = typeof body.branch === "string" ? body.branch.trim() : ""
  if (opts.remote && (!dir || !path.isAbsolute(dir))) {
    return {
      status: 403,
      body: { ok: false, error: "A valid workspace directory is required over Remote Control." },
    }
  }
  if (!dir || !branch) {
    return { status: 400, body: { ok: false, error: "Both dir and branch are required." } }
  }
  let targetBranch: string | undefined
  if (body.targetBranch !== undefined) {
    if (typeof body.targetBranch !== "string" || !body.targetBranch.trim()) {
      return { status: 400, body: { ok: false, error: "targetBranch must be a non-empty string." } }
    }
    targetBranch = body.targetBranch.trim()
  }
  const result = mergeWorktreeBranch(dir, branch, {
    approvalsFile: deps.approvalsFile,
    ...(targetBranch ? { targetBranch } : {}),
    now: deps.now,
  })
  return { status: result.ok ? 200 : 400, body: result }
}

export function handlePulseDiscard(
  body: unknown,
  deps: PulseHttpDeps = {},
  opts: { remote?: boolean } = {},
): PulseJsonResult {
  if (!isPlainObject(body)) {
    return { status: 400, body: { ok: false, error: "Invalid JSON request body." } }
  }
  const dir = typeof body.dir === "string" ? body.dir.trim() : ""
  const branch = typeof body.branch === "string" ? body.branch.trim() : ""
  if (opts.remote && (!dir || !path.isAbsolute(dir))) {
    return {
      status: 403,
      body: { ok: false, error: "A valid workspace directory is required over Remote Control." },
    }
  }
  if (!dir || !branch) {
    return { status: 400, body: { ok: false, error: "Both dir and branch are required." } }
  }
  const result = discardWorktreeBranch(dir, branch, {
    approvalsFile: deps.approvalsFile,
    now: deps.now,
  })
  return { status: result.ok ? 200 : 400, body: result }
}

export function handlePulseBudget(body: unknown, deps: PulseHttpDeps = {}): PulseJsonResult {
  if (!isPlainObject(body)) {
    return { status: 400, body: { ok: false, error: "Invalid JSON request body." } }
  }
  try {
    const cfg = loadPulseConfig(deps.configFile)
    const nextRaw: Record<string, unknown> = {
      dailyBudgetUsd: cfg.budget.dailyBudgetUsd,
      maxRunsPerDay: cfg.budget.maxRunsPerDay,
      ...(cfg.budget.defaultWatcherModel !== undefined ? { defaultWatcherModel: cfg.budget.defaultWatcherModel } : {}),
    }

    if ("dailyBudgetUsd" in body) {
      nextRaw.dailyBudgetUsd = body.dailyBudgetUsd
    }
    if ("maxRunsPerDay" in body) {
      nextRaw.maxRunsPerDay = body.maxRunsPerDay
    }
    if ("defaultWatcherModel" in body) {
      if (body.defaultWatcherModel === null || body.defaultWatcherModel === "") {
        delete nextRaw.defaultWatcherModel
      } else {
        nextRaw.defaultWatcherModel = body.defaultWatcherModel
      }
    }

    const budget = validateBudgetPolicy(nextRaw)
    cfg.budget = budget
    savePulseConfig(cfg, deps.configFile)
    return { status: 200, body: { ok: true, budget: cfg.budget } }
  } catch (err) {
    return { status: 400, body: { ok: false, error: errorMessage(err, "Failed to update Pulse budget.") } }
  }
}

export function handlePulseMemoryUpsert(body: unknown, deps: PulseHttpDeps = {}): PulseJsonResult {
  if (!isPlainObject(body)) {
    return { status: 400, body: { ok: false, error: "Invalid JSON request body." } }
  }
  if (typeof body.title !== "string" || !body.title.trim()) {
    return { status: 400, body: { ok: false, error: "Memory title is required." } }
  }
  if (typeof body.content !== "string" || !body.content.trim()) {
    return { status: 400, body: { ok: false, error: "Memory content is required." } }
  }
  if (body.slug !== undefined && typeof body.slug !== "string") {
    return { status: 400, body: { ok: false, error: "Memory slug must be a string." } }
  }
  if (body.pinned !== undefined && typeof body.pinned !== "boolean") {
    return { status: 400, body: { ok: false, error: "Memory pinned must be a boolean." } }
  }
  if (body.source !== undefined && typeof body.source !== "string") {
    return { status: 400, body: { ok: false, error: "Memory source must be a string." } }
  }
  if (body.overwrite !== undefined && typeof body.overwrite !== "boolean") {
    return { status: 400, body: { ok: false, error: "Memory overwrite must be a boolean." } }
  }

  try {
    const entry = upsertMemory(
      {
        ...(body.slug !== undefined ? { slug: body.slug } : {}),
        title: body.title,
        content: body.content,
        ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
        ...(body.source !== undefined ? { source: body.source } : {}),
        ...(body.overwrite !== undefined ? { overwrite: body.overwrite } : {}),
      },
      { dir: deps.memoryDir },
    )
    return { status: 200, body: { ok: true, memory: sanitizeMemory(entry) } }
  } catch (err) {
    return { status: 400, body: { ok: false, error: errorMessage(err, "Failed to save memory.") } }
  }
}

export function handlePulseMemoryPin(body: unknown, deps: PulseHttpDeps = {}): PulseJsonResult {
  if (!isPlainObject(body)) {
    return { status: 400, body: { ok: false, error: "Invalid JSON request body." } }
  }
  if (typeof body.slug !== "string" || !body.slug.trim()) {
    return { status: 400, body: { ok: false, error: "Memory slug is required." } }
  }
  if (typeof body.pinned !== "boolean") {
    return { status: 400, body: { ok: false, error: "Memory pinned must be a boolean." } }
  }
  try {
    const entry = setMemoryPinned(body.slug, body.pinned, { dir: deps.memoryDir })
    return { status: 200, body: { ok: true, memory: sanitizeMemory(entry) } }
  } catch (err) {
    return {
      status: err instanceof PulseError ? pulseErrorStatus(err) : 400,
      body: { ok: false, error: errorMessage(err, "Failed to update memory pin.") },
    }
  }
}

export function handlePulseMemoryForget(body: unknown, deps: PulseHttpDeps = {}): PulseJsonResult {
  if (!isPlainObject(body)) {
    return { status: 400, body: { ok: false, error: "Invalid JSON request body." } }
  }
  if (typeof body.slug !== "string" || !body.slug.trim()) {
    return { status: 400, body: { ok: false, error: "Memory slug is required." } }
  }
  try {
    const removed = forgetMemory(body.slug, { dir: deps.memoryDir })
    if (!removed) {
      return { status: 404, body: { ok: false, error: `Memory "${body.slug}" not found.` } }
    }
    return { status: 200, body: { ok: true } }
  } catch (err) {
    return { status: 400, body: { ok: false, error: errorMessage(err, "Failed to forget memory.") } }
  }
}

export function handlePulseMemoryPendingApprove(body: unknown, deps: PulseHttpDeps = {}): PulseJsonResult {
  if (!isPlainObject(body)) {
    return { status: 400, body: { ok: false, error: "Invalid JSON request body." } }
  }
  if (typeof body.id !== "string" || !body.id.trim()) {
    return { status: 400, body: { ok: false, error: "Pending memory id is required." } }
  }
  if (body.overwrite !== undefined && typeof body.overwrite !== "boolean") {
    return { status: 400, body: { ok: false, error: "overwrite must be a boolean." } }
  }
  try {
    const entry = approvePendingMemory(body.id.trim(), {
      dir: deps.memoryDir,
      overwrite: body.overwrite,
    })
    return { status: 200, body: { ok: true, memory: sanitizeMemory(entry) } }
  } catch (err) {
    return {
      status: err instanceof PulseError ? pulseErrorStatus(err) : 400,
      body: { ok: false, error: errorMessage(err, "Failed to approve pending memory.") },
    }
  }
}

export function handlePulseMemoryPendingReject(body: unknown, deps: PulseHttpDeps = {}): PulseJsonResult {
  if (!isPlainObject(body)) {
    return { status: 400, body: { ok: false, error: "Invalid JSON request body." } }
  }
  if (typeof body.id !== "string" || !body.id.trim()) {
    return { status: 400, body: { ok: false, error: "Pending memory id is required." } }
  }
  try {
    const removed = rejectPendingMemory(body.id.trim(), { dir: deps.memoryDir })
    if (!removed) {
      return { status: 404, body: { ok: false, error: `Pending memory "${body.id.trim()}" not found.` } }
    }
    return { status: 200, body: { ok: true } }
  } catch (err) {
    return { status: 400, body: { ok: false, error: errorMessage(err, "Failed to reject pending memory.") } }
  }
}

export function handlePulseMemoryDream(body: unknown, deps: PulseHttpDeps = {}): PulseJsonResult {
  if (body !== undefined && !isPlainObject(body)) {
    return { status: 400, body: { ok: false, error: "Invalid JSON request body." } }
  }
  const input = isPlainObject(body) ? body : {}
  let limit = 200
  if (input.limit !== undefined) {
    if (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1) {
      return { status: 400, body: { ok: false, error: "limit must be a positive integer." } }
    }
    limit = Math.min(1000, input.limit)
  }
  let minOccurrences = 2
  if (input.minOccurrences !== undefined) {
    if (
      typeof input.minOccurrences !== "number" ||
      !Number.isInteger(input.minOccurrences) ||
      input.minOccurrences < 2
    ) {
      return { status: 400, body: { ok: false, error: "minOccurrences must be an integer >= 2." } }
    }
    minOccurrences = input.minOccurrences
  }

  try {
    const runs = readRuns({ file: deps.runsFile, limit })
    const proposed = dreamPendingMemories(runs, {
      dir: deps.memoryDir,
      now: deps.now,
      minOccurrences,
    }).map(sanitizePendingMemory)
    return { status: 200, body: { ok: true, proposed } }
  } catch (err) {
    return { status: 400, body: { ok: false, error: errorMessage(err, "Failed to scan runs for memory proposals.") } }
  }
}

export function handlePulseTriggerToggle(body: unknown, deps: PulseHttpDeps = {}): PulseJsonResult {
  if (!isPlainObject(body)) {
    return { status: 400, body: { ok: false, error: "Invalid JSON request body." } }
  }
  if (typeof body.id !== "string" || !body.id.trim()) {
    return { status: 400, body: { ok: false, error: "Trigger id is required." } }
  }
  if (typeof body.enabled !== "boolean") {
    return { status: 400, body: { ok: false, error: "Trigger enabled must be a boolean." } }
  }
  try {
    const cfg = loadPulseConfig(deps.configFile)
    const id = body.id.trim()
    const trigger = cfg.triggers.find((t) => t.id === id)
    if (!trigger) {
      return { status: 404, body: { ok: false, error: `Trigger "${id}" not found.` } }
    }
    trigger.enabled = body.enabled
    savePulseConfig(cfg, deps.configFile)
    return { status: 200, body: { ok: true, trigger } }
  } catch (err) {
    return { status: 400, body: { ok: false, error: errorMessage(err, "Failed to toggle trigger.") } }
  }
}

function readJsonBody(request: HttpServerRequest.HttpServerRequest): Effect.Effect<unknown> {
  return request.text.pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map((text) => {
      const trimmed = text.trim()
      if (!trimmed) return {}
      try {
        return JSON.parse(trimmed)
      } catch {
        return null
      }
    }),
  )
}

function isRemoteRequest(request: HttpServerRequest.HttpServerRequest): boolean {
  return request.headers[REMOTE_HEADER] === "1"
}

function respond(result: PulseJsonResult): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(result.body, { status: result.status })
}

export function createPraexPulseRoute(deps: PulseHttpDeps = {}) {
  return HttpRouter.use((router) =>
    Effect.gen(function* () {
      yield* router.add("GET", "/praex/pulse/snapshot", () => Effect.sync(() => respond(handlePulseSnapshot(deps))))
      yield* router.add("GET", "/praex/pulse/diff", (request) =>
        Effect.sync(() =>
          respond(handlePulseDiff(new URL(request.url, "http://localhost"), deps, { remote: isRemoteRequest(request) })),
        ),
      )
      yield* router.add("POST", "/praex/pulse/approve", (request) =>
        readJsonBody(request).pipe(
          Effect.map((body) => respond(handlePulseApprove(body, deps, { remote: isRemoteRequest(request) }))),
        ),
      )
      yield* router.add("POST", "/praex/pulse/discard", (request) =>
        readJsonBody(request).pipe(
          Effect.map((body) => respond(handlePulseDiscard(body, deps, { remote: isRemoteRequest(request) }))),
        ),
      )
      yield* router.add("POST", "/praex/pulse/budget", (request) =>
        readJsonBody(request).pipe(Effect.map((body) => respond(handlePulseBudget(body, deps)))),
      )
      yield* router.add("POST", "/praex/pulse/memory", (request) =>
        readJsonBody(request).pipe(Effect.map((body) => respond(handlePulseMemoryUpsert(body, deps)))),
      )
      yield* router.add("POST", "/praex/pulse/memory/pin", (request) =>
        readJsonBody(request).pipe(Effect.map((body) => respond(handlePulseMemoryPin(body, deps)))),
      )
      yield* router.add("POST", "/praex/pulse/memory/forget", (request) =>
        readJsonBody(request).pipe(Effect.map((body) => respond(handlePulseMemoryForget(body, deps)))),
      )
      yield* router.add("POST", "/praex/pulse/memory/pending/approve", (request) =>
        readJsonBody(request).pipe(Effect.map((body) => respond(handlePulseMemoryPendingApprove(body, deps)))),
      )
      yield* router.add("POST", "/praex/pulse/memory/pending/reject", (request) =>
        readJsonBody(request).pipe(Effect.map((body) => respond(handlePulseMemoryPendingReject(body, deps)))),
      )
      yield* router.add("POST", "/praex/pulse/memory/dream", (request) =>
        readJsonBody(request).pipe(Effect.map((body) => respond(handlePulseMemoryDream(body, deps)))),
      )
      yield* router.add("POST", "/praex/pulse/trigger/toggle", (request) =>
        readJsonBody(request).pipe(Effect.map((body) => respond(handlePulseTriggerToggle(body, deps)))),
      )
    }),
  )
}

export const praexPulseRoute = createPraexPulseRoute()
