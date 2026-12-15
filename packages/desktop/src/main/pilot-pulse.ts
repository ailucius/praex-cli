import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import {
  parseSkillMarkdown,
  readActiveSchedules,
  resolvePraexConfigRoot,
  resolvePraexDataRoot,
} from "./pilot-continuity"
import type { PilotMiniScope } from "./pilot-hud"

export const PULSE_TRIGGER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
export const PULSE_WORKTREE_BRANCH_RE = /^praex\/(schedule|pulse)\/[a-z0-9][a-z0-9-]{0,31}\/[a-z0-9][a-z0-9._-]{0,63}$/
export const PULSE_PENDING_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const PULSE_MAX_DIFF_BYTES = 40 * 1024
export const PULSE_MIN_COOLDOWN_SEC = 30
export const PULSE_MAX_COOLDOWN_SEC = 86_400

export type PulseBudgetPolicy = {
  dailyBudgetUsd: number | null
  maxRunsPerDay: number | null
  defaultWatcherModel?: string
}

export type PulseTriggerType = "git-branch" | "file-pattern" | "ci-failure"

export type PulseTrigger = {
  id: string
  name: string
  enabled: boolean
  type: PulseTriggerType
  dir: string
  prompt: string
  scope: PilotMiniScope
  model?: string
  cooldownSec: number
  branch?: string
  filePath?: string
  pattern?: string
  workflow?: string
  createdAt: number
  lastFiredAt?: number
  lastFingerprint?: string
}

export type PulseTelegramBridgeConfig = {
  enabled: boolean
  botTokenEnv: string
  allowedChatIds: string[]
  defaultDir: string
  defaultScope: PilotMiniScope
  defaultModel?: string
  pollIntervalSec: number
}

export type PulseSlackBridgeConfig = {
  enabled: boolean
  botTokenEnv: string
  channelId: string
  allowedUserIds: string[]
  defaultDir: string
  defaultScope: PilotMiniScope
  defaultModel?: string
  pollIntervalSec: number
}

export type PulseImapBridgeConfig = {
  enabled: boolean
  host: string
  port: number
  username: string
  passwordEnv: string
  mailbox: string
  subjectPrefix: string
  allowedSenders: string[]
  defaultDir: string
  defaultScope: PilotMiniScope
  defaultModel?: string
  pollIntervalSec: number
}

export type PulseConfig = {
  version: 1
  budget: PulseBudgetPolicy
  triggers: PulseTrigger[]
  bridges: {
    telegram?: PulseTelegramBridgeConfig
    slack?: PulseSlackBridgeConfig
    imap?: PulseImapBridgeConfig
  }
  daemon: {
    pollIntervalSec: number
    remoteControl: boolean
  }
}

export type PulseBridgeKind = "telegram" | "slack" | "imap"

export type PulseBridgeSummary = {
  kind: PulseBridgeKind
  enabled: boolean
  configured: boolean
  allowlistCount: number
  envVar: string
  target?: string
}

export type PulseApprovalStatus = "pending" | "merged" | "discarded" | "none"

export type PulseApprovalRecord = {
  branch: string
  dir: string
  status: "pending" | "merged" | "discarded"
  updatedAt: number
  mergedInto?: string
  commitSha?: string
}

export type PulseApprovalsStore = {
  version: 1
  records: Record<string, PulseApprovalRecord>
}

export type PulseRunResult = "ok" | "no-changes" | "failed" | "timeout" | "skipped"

export type PulseRunEntry = {
  name: string
  started: number
  ended: number
  result: PulseRunResult
  sessionID: string | null
  branch: string | null
  filesChanged: number
  summary: string
  dir?: string
  model?: string
  costUsd?: number
  source?: string
  triggerId?: string
  scope?: PilotMiniScope
  reason?: string
  approvalStatus: PulseApprovalStatus
}

export type PulseDaemonSummary = {
  running: boolean
  pid?: number
  lastTickAt?: number
  pollIntervalSec?: number
}

export type PulseTodayUsage = {
  runs: number
  costUsd: number
  overBudget: boolean
  reason?: string
}

export type PulseMemoryItem = {
  slug: string
  title: string
  content: string
  pinned: boolean
  source: string
  updatedAt: number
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
  budget: PulseBudgetPolicy
  today: PulseTodayUsage
  daemon: PulseDaemonSummary
  runs: PulseRunEntry[]
  triggers: PulseTrigger[]
  bridges: PulseBridgeSummary[]
  memories: PulseMemoryItem[]
  pendingMemories: PulsePendingMemory[]
}

export type PulseWorktreeRef = {
  dir: string
  branch: string
}

export type PulseUpdateBudgetResult =
  | { ok: true; budget: PulseBudgetPolicy }
  | { ok: false; error: string }

export type PulseRunDiffResult =
  | { ok: true; branch: string; base: string; stat: string; diff: string; truncated: boolean }
  | { ok: false; error: string }

export type PulseApproveWorktreeResult =
  | { ok: true; branch: string; mergedInto: string; commitSha: string }
  | { ok: false; conflict?: boolean; error: string }

export type PulseDiscardWorktreeResult =
  | { ok: true; branch: string }
  | { ok: false; error: string }

export type PulseSaveMemoryInput = {
  slug?: string
  title: string
  content: string
  pinned?: boolean
  source?: string
  overwrite?: boolean
}

export type PulseSaveMemoryResult =
  | { ok: true; memory: PulseMemoryItem }
  | { ok: false; exists?: boolean; slug?: string; error: string }

export type PulseMemoryMutationResult =
  | { ok: true; memory: PulseMemoryItem }
  | { ok: false; error: string }

export type PulseMemoryForgetResult =
  | { ok: true; slug: string }
  | { ok: false; error: string }

export type PulsePendingRejectResult =
  | { ok: true; id: string }
  | { ok: false; error: string }

export type PulseDreamResult =
  | { ok: true; staged: number; skipped: number; proposals: PulsePendingMemory[] }
  | { ok: false; error: string }

export type PulseSaveTriggerInput = {
  id?: string
  name: string
  enabled?: boolean
  type: PulseTriggerType
  dir: string
  prompt: string
  scope?: PilotMiniScope
  model?: string
  cooldownSec?: number
  branch?: string
  filePath?: string
  pattern?: string
  workflow?: string
}

export type PulseSaveTriggerResult =
  | { ok: true; trigger: PulseTrigger }
  | { ok: false; error: string }

export type PulseRemoveTriggerResult =
  | { ok: true; id: string }
  | { ok: false; error: string }

export type PulsePathOpts = {
  env?: Record<string, string | undefined>
  home?: string
  configRoot?: string
  dataRoot?: string
  now?: number
  isPidAlive?: (pid: number) => boolean
}

function resolveRoots(opts?: PulsePathOpts): {
  configRoot: string
  dataRoot: string
  env: Record<string, string | undefined>
} {
  const env = opts?.env ?? process.env
  const home = opts?.home ?? homedir()
  const configRoot = resolve(opts?.configRoot ?? resolvePraexConfigRoot(env, home))
  const dataRoot = resolve(opts?.dataRoot ?? resolvePraexDataRoot(env, home))
  return { configRoot, dataRoot, env }
}

function pulseConfigPath(configRoot: string): string {
  return join(configRoot, "pulse.json")
}

function pulseSecretsPath(configRoot: string): string {
  return join(configRoot, "pulse-secrets.json")
}

function pulseApprovalsPath(dataRoot: string): string {
  return join(dataRoot, "pulse", "approvals.json")
}

function pulseDaemonStatusPath(dataRoot: string): string {
  return join(dataRoot, "pulse", "daemon-status.json")
}

function scheduleRunsPath(dataRoot: string): string {
  return join(dataRoot, "schedule", "runs.jsonl")
}

function memoryRootPath(dataRoot: string): string {
  return join(dataRoot, "memory")
}

function memoryPendingPath(dataRoot: string): string {
  return join(dataRoot, "memory", "pending")
}

function writeAtomic(file: string, content: string, mode = 0o600): void {
  mkdirSync(resolve(file, ".."), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode })
    if (process.platform !== "win32") chmodSync(tmp, mode)
    renameSync(tmp, file)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function parseScope(value: unknown, fallback: PilotMiniScope = "read-only"): PilotMiniScope {
  if (value === "read-only" || value === "workspace" || value === "full") return value
  return fallback
}

function parseTriggerType(value: unknown): PulseTriggerType | null {
  if (value === "git-branch" || value === "file-pattern" || value === "ci-failure") return value
  return null
}

function parseRunResult(value: unknown): PulseRunResult {
  if (
    value === "ok" ||
    value === "no-changes" ||
    value === "failed" ||
    value === "timeout" ||
    value === "skipped"
  ) {
    return value
  }
  return "ok"
}

function roundUsd(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

export function defaultPulseConfig(): PulseConfig {
  return {
    version: 1,
    budget: {
      dailyBudgetUsd: null,
      maxRunsPerDay: null,
    },
    triggers: [],
    bridges: {},
    daemon: {
      pollIntervalSec: 30,
      remoteControl: false,
    },
  }
}

export function readPulseConfig(opts?: PulsePathOpts): PulseConfig {
  const { configRoot } = resolveRoots(opts)
  const file = pulseConfigPath(configRoot)
  if (!existsSync(file)) return defaultPulseConfig()

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return defaultPulseConfig()
  }

  const root = asRecord(raw)
  if (!root) return defaultPulseConfig()

  const budgetRaw = asRecord(root.budget)
  const dailyBudgetUsd =
    typeof budgetRaw?.dailyBudgetUsd === "number" &&
    Number.isFinite(budgetRaw.dailyBudgetUsd) &&
    budgetRaw.dailyBudgetUsd >= 0
      ? roundUsd(budgetRaw.dailyBudgetUsd)
      : null
  const maxRunsPerDay =
    typeof budgetRaw?.maxRunsPerDay === "number" &&
    Number.isFinite(budgetRaw.maxRunsPerDay) &&
    Number.isInteger(budgetRaw.maxRunsPerDay) &&
    budgetRaw.maxRunsPerDay >= 0
      ? budgetRaw.maxRunsPerDay
      : null
  const defaultWatcherModel =
    typeof budgetRaw?.defaultWatcherModel === "string" && budgetRaw.defaultWatcherModel.trim()
      ? budgetRaw.defaultWatcherModel.trim()
      : undefined

  const triggers: PulseTrigger[] = []
  if (Array.isArray(root.triggers)) {
    for (const item of root.triggers) {
      const rec = asRecord(item)
      if (!rec) continue
      const id = typeof rec.id === "string" ? rec.id.trim() : ""
      const name = typeof rec.name === "string" ? rec.name.trim() : ""
      const type = parseTriggerType(rec.type)
      const dir = typeof rec.dir === "string" ? rec.dir.trim() : ""
      const prompt = typeof rec.prompt === "string" ? rec.prompt.trim() : ""
      if (!id || !PULSE_TRIGGER_ID_RE.test(id) || !name || !type || !dir || !prompt) continue
      const cooldownRaw = typeof rec.cooldownSec === "number" && Number.isFinite(rec.cooldownSec) ? rec.cooldownSec : 300
      const cooldownSec = Math.min(PULSE_MAX_COOLDOWN_SEC, Math.max(PULSE_MIN_COOLDOWN_SEC, Math.round(cooldownRaw)))
      triggers.push({
        id,
        name,
        enabled: rec.enabled !== false,
        type,
        dir,
        prompt,
        scope: parseScope(rec.scope, "read-only"),
        ...(typeof rec.model === "string" && rec.model.trim() ? { model: rec.model.trim() } : {}),
        cooldownSec,
        ...(typeof rec.branch === "string" && rec.branch.trim() ? { branch: rec.branch.trim() } : {}),
        ...(typeof rec.filePath === "string" && rec.filePath.trim() ? { filePath: rec.filePath.trim() } : {}),
        ...(typeof rec.pattern === "string" && rec.pattern.trim() ? { pattern: rec.pattern.trim() } : {}),
        ...(typeof rec.workflow === "string" && rec.workflow.trim() ? { workflow: rec.workflow.trim() } : {}),
        createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
        ...(typeof rec.lastFiredAt === "number" && Number.isFinite(rec.lastFiredAt)
          ? { lastFiredAt: rec.lastFiredAt }
          : {}),
        ...(typeof rec.lastFingerprint === "string" && rec.lastFingerprint
          ? { lastFingerprint: rec.lastFingerprint }
          : {}),
      })
    }
  }

  const bridgesRaw = asRecord(root.bridges)
  const bridges: PulseConfig["bridges"] = {}

  const tg = asRecord(bridgesRaw?.telegram)
  if (tg) {
    bridges.telegram = {
      enabled: Boolean(tg.enabled),
      botTokenEnv: typeof tg.botTokenEnv === "string" && tg.botTokenEnv.trim() ? tg.botTokenEnv.trim() : "PRAEX_TELEGRAM_BOT_TOKEN",
      allowedChatIds: Array.isArray(tg.allowedChatIds)
        ? tg.allowedChatIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [],
      defaultDir: typeof tg.defaultDir === "string" ? tg.defaultDir : "",
      defaultScope: parseScope(tg.defaultScope, "read-only"),
      ...(typeof tg.defaultModel === "string" && tg.defaultModel.trim() ? { defaultModel: tg.defaultModel.trim() } : {}),
      pollIntervalSec:
        typeof tg.pollIntervalSec === "number" && Number.isFinite(tg.pollIntervalSec) && tg.pollIntervalSec > 0
          ? Math.round(tg.pollIntervalSec)
          : 15,
    }
  }

  const sl = asRecord(bridgesRaw?.slack)
  if (sl) {
    bridges.slack = {
      enabled: Boolean(sl.enabled),
      botTokenEnv: typeof sl.botTokenEnv === "string" && sl.botTokenEnv.trim() ? sl.botTokenEnv.trim() : "PRAEX_SLACK_BOT_TOKEN",
      channelId: typeof sl.channelId === "string" ? sl.channelId.trim() : "",
      allowedUserIds: Array.isArray(sl.allowedUserIds)
        ? sl.allowedUserIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [],
      defaultDir: typeof sl.defaultDir === "string" ? sl.defaultDir : "",
      defaultScope: parseScope(sl.defaultScope, "read-only"),
      ...(typeof sl.defaultModel === "string" && sl.defaultModel.trim() ? { defaultModel: sl.defaultModel.trim() } : {}),
      pollIntervalSec:
        typeof sl.pollIntervalSec === "number" && Number.isFinite(sl.pollIntervalSec) && sl.pollIntervalSec > 0
          ? Math.round(sl.pollIntervalSec)
          : 15,
    }
  }

  const im = asRecord(bridgesRaw?.imap)
  if (im) {
    bridges.imap = {
      enabled: Boolean(im.enabled),
      host: typeof im.host === "string" ? im.host.trim() : "",
      port: typeof im.port === "number" && Number.isFinite(im.port) && im.port > 0 ? Math.round(im.port) : 993,
      username: typeof im.username === "string" ? im.username.trim() : "",
      passwordEnv: typeof im.passwordEnv === "string" && im.passwordEnv.trim() ? im.passwordEnv.trim() : "PRAEX_IMAP_PASSWORD",
      mailbox: typeof im.mailbox === "string" && im.mailbox.trim() ? im.mailbox.trim() : "INBOX",
      subjectPrefix: typeof im.subjectPrefix === "string" ? im.subjectPrefix : "[praex]",
      allowedSenders: Array.isArray(im.allowedSenders)
        ? im.allowedSenders.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [],
      defaultDir: typeof im.defaultDir === "string" ? im.defaultDir : "",
      defaultScope: parseScope(im.defaultScope, "read-only"),
      ...(typeof im.defaultModel === "string" && im.defaultModel.trim() ? { defaultModel: im.defaultModel.trim() } : {}),
      pollIntervalSec:
        typeof im.pollIntervalSec === "number" && Number.isFinite(im.pollIntervalSec) && im.pollIntervalSec > 0
          ? Math.round(im.pollIntervalSec)
          : 60,
    }
  }

  const daemonRaw = asRecord(root.daemon)
  const daemon = {
    pollIntervalSec:
      typeof daemonRaw?.pollIntervalSec === "number" &&
      Number.isFinite(daemonRaw.pollIntervalSec) &&
      daemonRaw.pollIntervalSec > 0
        ? Math.round(daemonRaw.pollIntervalSec)
        : 30,
    remoteControl: Boolean(daemonRaw?.remoteControl),
  }

  return {
    version: 1,
    budget: {
      dailyBudgetUsd,
      maxRunsPerDay,
      ...(defaultWatcherModel ? { defaultWatcherModel } : {}),
    },
    triggers,
    bridges,
    daemon,
  }
}

export function writePulseConfig(config: PulseConfig, opts?: PulsePathOpts): void {
  const { configRoot } = resolveRoots(opts)
  writeAtomic(pulseConfigPath(configRoot), JSON.stringify(config, null, 2) + "\n", 0o600)
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

type RawDaemonStatus = {
  pid: number
  startedAt: number
  lastTickAt: number
  pollIntervalSec: number
  todayRuns: number
  todayCostUsd: number
}

function readDaemonStatusFile(dataRoot: string): RawDaemonStatus | null {
  const file = pulseDaemonStatusPath(dataRoot)
  if (!existsSync(file)) return null
  try {
    const rec = asRecord(JSON.parse(readFileSync(file, "utf8")))
    if (!rec) return null
    const pid = typeof rec.pid === "number" && Number.isInteger(rec.pid) ? rec.pid : 0
    const startedAt = typeof rec.startedAt === "number" && Number.isFinite(rec.startedAt) ? rec.startedAt : 0
    const lastTickAt = typeof rec.lastTickAt === "number" && Number.isFinite(rec.lastTickAt) ? rec.lastTickAt : 0
    const pollIntervalSec =
      typeof rec.pollIntervalSec === "number" && Number.isFinite(rec.pollIntervalSec) && rec.pollIntervalSec > 0
        ? rec.pollIntervalSec
        : 30
    const todayRuns =
      typeof rec.todayRuns === "number" && Number.isFinite(rec.todayRuns) && rec.todayRuns >= 0
        ? Math.round(rec.todayRuns)
        : 0
    const todayCostUsd =
      typeof rec.todayCostUsd === "number" && Number.isFinite(rec.todayCostUsd) && rec.todayCostUsd >= 0
        ? roundUsd(rec.todayCostUsd)
        : 0
    if (pid <= 0 || lastTickAt <= 0) return null
    return { pid, startedAt, lastTickAt, pollIntervalSec, todayRuns, todayCostUsd }
  } catch {
    return null
  }
}

export function readPulseApprovals(opts?: PulsePathOpts): PulseApprovalsStore {
  const { dataRoot } = resolveRoots(opts)
  const file = pulseApprovalsPath(dataRoot)
  if (!existsSync(file)) return { version: 1, records: {} }
  try {
    const root = asRecord(JSON.parse(readFileSync(file, "utf8")))
    const rawRecords = asRecord(root?.records)
    if (!rawRecords) return { version: 1, records: {} }
    const records: Record<string, PulseApprovalRecord> = {}
    for (const [key, val] of Object.entries(rawRecords)) {
      const rec = asRecord(val)
      if (!rec) continue
      const branch = typeof rec.branch === "string" && rec.branch.trim() ? rec.branch.trim() : key
      const dir = typeof rec.dir === "string" ? rec.dir.trim() : ""
      const status =
        rec.status === "pending" || rec.status === "merged" || rec.status === "discarded" ? rec.status : "pending"
      const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0
      records[branch] = {
        branch,
        dir,
        status,
        updatedAt,
        ...(typeof rec.mergedInto === "string" && rec.mergedInto ? { mergedInto: rec.mergedInto } : {}),
        ...(typeof rec.commitSha === "string" && rec.commitSha ? { commitSha: rec.commitSha } : {}),
      }
    }
    return { version: 1, records }
  } catch {
    return { version: 1, records: {} }
  }
}

function writePulseApprovals(store: PulseApprovalsStore, opts?: PulsePathOpts): void {
  const { dataRoot } = resolveRoots(opts)
  writeAtomic(pulseApprovalsPath(dataRoot), JSON.stringify(store, null, 2) + "\n", 0o600)
}

/**
 * Checks whether a bridge secret is available in env or pulse-secrets.json.
 * Returns strictly a boolean so raw tokens and passwords never cross process or IPC boundaries.
 */
function hasBridgeSecret(
  kind: PulseBridgeKind,
  envVar: string,
  env: Record<string, string | undefined>,
  secretsFile: string,
): boolean {
  if (envVar && typeof env[envVar] === "string" && env[envVar]!.trim().length > 0) {
    return true
  }
  if (!existsSync(secretsFile)) return false
  try {
    const parsed = asRecord(JSON.parse(readFileSync(secretsFile, "utf8")))
    if (!parsed) return false
    if (envVar && typeof parsed[envVar] === "string" && parsed[envVar].trim().length > 0) {
      return true
    }
    const nestedSecrets = asRecord(parsed.secrets)
    if (envVar && typeof nestedSecrets?.[envVar] === "string" && nestedSecrets[envVar].trim().length > 0) {
      return true
    }
    const byKind = asRecord(parsed[kind])
    for (const field of ["botToken", "token", "password"]) {
      if (typeof byKind?.[field] === "string" && byKind[field].trim().length > 0) {
        return true
      }
    }
    return false
  } catch {
    return false
  }
}

function buildSanitizedBridges(
  config: PulseConfig,
  env: Record<string, string | undefined>,
  configRoot: string,
): PulseBridgeSummary[] {
  const secretsFile = pulseSecretsPath(configRoot)
  const tg = config.bridges.telegram
  const sl = config.bridges.slack
  const im = config.bridges.imap

  const tgEnv = tg?.botTokenEnv || "PRAEX_TELEGRAM_BOT_TOKEN"
  const slEnv = sl?.botTokenEnv || "PRAEX_SLACK_BOT_TOKEN"
  const imEnv = im?.passwordEnv || "PRAEX_IMAP_PASSWORD"

  const tgConfigured = Boolean(tg && hasBridgeSecret("telegram", tgEnv, env, secretsFile))
  const slConfigured = Boolean(sl && sl.channelId && hasBridgeSecret("slack", slEnv, env, secretsFile))
  const imConfigured = Boolean(im && im.host && im.username && hasBridgeSecret("imap", imEnv, env, secretsFile))

  return [
    {
      kind: "telegram",
      enabled: Boolean(tg?.enabled),
      configured: tgConfigured,
      allowlistCount: tg?.allowedChatIds.length ?? 0,
      envVar: tgEnv,
      ...(tg && tg.allowedChatIds.length > 0
        ? { target: `${tg.allowedChatIds.length} allowed` }
        : {}),
    },
    {
      kind: "slack",
      enabled: Boolean(sl?.enabled),
      configured: slConfigured,
      allowlistCount: sl?.allowedUserIds.length ?? 0,
      envVar: slEnv,
      ...(sl?.channelId ? { target: sl.channelId } : {}),
    },
    {
      kind: "imap",
      enabled: Boolean(im?.enabled),
      configured: imConfigured,
      allowlistCount: im?.allowedSenders.length ?? 0,
      envVar: imEnv,
      ...(im?.host ? { target: `${im.host}/${im.mailbox || "INBOX"}` } : {}),
    },
  ]
}

export function isPulseWorktreeBranch(branch: string | null | undefined): branch is string {
  if (!branch) return false
  if (branch.includes("..") || branch.endsWith(".lock")) return false
  return PULSE_WORKTREE_BRANCH_RE.test(branch)
}

function runGit(dir: string, args: string[]): { ok: true; stdout: string } | { ok: false; stderr: string; stdout: string } {
  try {
    const stdout = execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 4 * 1024 * 1024,
      timeout: 15_000,
    })
    return { ok: true, stdout }
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: string }
    const stdout = typeof e.stdout === "string" ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString("utf8") : ""
    const stderr =
      typeof e.stderr === "string"
        ? e.stderr
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString("utf8")
          : e.message || "Git command failed."
    return { ok: false, stderr: stderr.trim(), stdout }
  }
}

/**
 * Lists local `praex/*` branches in a directory if it is an existing git repository.
 * Returns null when the directory does not exist or is not a git repo.
 */
function listGitPraexBranches(dir: string): Set<string> | null {
  if (!dir || !isAbsolute(dir) || !existsSync(dir)) return null
  try {
    if (!statSync(dir).isDirectory()) return null
  } catch {
    return null
  }
  const inside = runGit(dir, ["rev-parse", "--is-inside-work-tree"])
  if (!inside.ok || inside.stdout.trim() !== "true") return null
  const refs = runGit(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/praex/"])
  if (!refs.ok) return new Set()
  const out = new Set<string>()
  for (const line of refs.stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed) out.add(trimmed)
  }
  return out
}

type RawRunLine = Omit<PulseRunEntry, "approvalStatus">

function readAllRunLines(runsFile: string): RawRunLine[] {
  if (!existsSync(runsFile)) return []
  let raw = ""
  try {
    raw = readFileSync(runsFile, "utf8")
  } catch {
    return []
  }

  const out: RawRunLine[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const rec = asRecord(JSON.parse(trimmed))
      if (!rec) continue
      const name = typeof rec.name === "string" ? rec.name.trim() : ""
      if (!name) continue
      const started = typeof rec.started === "number" && Number.isFinite(rec.started) ? rec.started : 0
      const ended = typeof rec.ended === "number" && Number.isFinite(rec.ended) ? rec.ended : 0
      const costUsd =
        typeof rec.costUsd === "number" && Number.isFinite(rec.costUsd) && rec.costUsd >= 0
          ? roundUsd(rec.costUsd)
          : undefined
      out.push({
        name,
        started,
        ended,
        result: parseRunResult(rec.result),
        sessionID: typeof rec.sessionID === "string" && rec.sessionID ? rec.sessionID : null,
        branch: typeof rec.branch === "string" && rec.branch.trim() ? rec.branch.trim() : null,
        filesChanged:
          typeof rec.filesChanged === "number" && Number.isFinite(rec.filesChanged) ? rec.filesChanged : 0,
        summary: typeof rec.summary === "string" ? rec.summary.trim().slice(0, 400) : "",
        ...(typeof rec.dir === "string" && rec.dir.trim() ? { dir: rec.dir.trim() } : {}),
        ...(typeof rec.model === "string" && rec.model.trim() ? { model: rec.model.trim() } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(typeof rec.source === "string" && rec.source.trim() ? { source: rec.source.trim() } : {}),
        ...(typeof rec.triggerId === "string" && rec.triggerId.trim() ? { triggerId: rec.triggerId.trim() } : {}),
        ...(rec.scope === "read-only" || rec.scope === "workspace" || rec.scope === "full"
          ? { scope: rec.scope }
          : {}),
        ...(typeof rec.reason === "string" && rec.reason.trim() ? { reason: rec.reason.trim().slice(0, 240) } : {}),
      })
    } catch {
      // Skip malformed or torn JSONL lines safely.
    }
  }
  return out
}

function startOfLocalDay(nowMs: number): number {
  const date = new Date(nowMs)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

export function readPulseSnapshot(opts?: PulsePathOpts): PulseSnapshot {
  const { configRoot, dataRoot, env } = resolveRoots(opts)
  const now = opts?.now ?? Date.now()
  const checkPid = opts?.isPidAlive ?? defaultIsPidAlive

  const config = readPulseConfig({ configRoot, dataRoot, env })
  const approvals = readPulseApprovals({ configRoot, dataRoot, env })
  const rawDaemon = readDaemonStatusFile(dataRoot)

  let daemon: PulseDaemonSummary = { running: false }
  if (rawDaemon) {
    const maxAgeMs = Math.max(rawDaemon.pollIntervalSec * 3, 90) * 1000
    const ageMs = now - rawDaemon.lastTickAt
    const fresh = ageMs <= maxAgeMs && rawDaemon.lastTickAt <= now + 60_000
    const running = fresh && checkPid(rawDaemon.pid)
    daemon = {
      running,
      pid: rawDaemon.pid,
      lastTickAt: rawDaemon.lastTickAt,
      pollIntervalSec: rawDaemon.pollIntervalSec,
    }
  }

  const allRuns = readAllRunLines(scheduleRunsPath(dataRoot))
  const dayStart = startOfLocalDay(now)
  let todayRuns = 0
  let todayCostUsd = 0
  for (const run of allRuns) {
    if (run.started < dayStart) continue
    if (run.result !== "skipped") todayRuns += 1
    if (run.costUsd !== undefined) todayCostUsd += run.costUsd
  }
  if (daemon.running && rawDaemon && rawDaemon.lastTickAt >= dayStart) {
    todayRuns = Math.max(todayRuns, rawDaemon.todayRuns)
    todayCostUsd = Math.max(todayCostUsd, rawDaemon.todayCostUsd)
  }
  todayCostUsd = roundUsd(todayCostUsd)

  let overBudget = false
  let reason: string | undefined
  if (config.budget.dailyBudgetUsd !== null && config.budget.dailyBudgetUsd > 0 && todayCostUsd >= config.budget.dailyBudgetUsd) {
    overBudget = true
    reason = `Daily USD cap reached ($${todayCostUsd.toFixed(2)} / $${config.budget.dailyBudgetUsd.toFixed(2)})`
  } else if (config.budget.dailyBudgetUsd === 0 && todayCostUsd > 0) {
    overBudget = true
    reason = `Daily USD cap reached ($${todayCostUsd.toFixed(2)} / $0.00)`
  } else if (config.budget.maxRunsPerDay !== null && todayRuns >= config.budget.maxRunsPerDay) {
    overBudget = true
    reason = `Daily run cap reached (${todayRuns} / ${config.budget.maxRunsPerDay})`
  } else if (config.budget.dailyBudgetUsd === 0) {
    reason = "Local or free models only ($0.00 cap)"
  }

  // Resolve missing `dir` on legacy scheduled runs via schedules.json, triggers, and approvals.json.
  const dirByName = new Map<string, string>()
  for (const sched of readActiveSchedules(join(configRoot, "schedules.json"))) {
    if (sched.dir) dirByName.set(sched.name, sched.dir)
  }
  for (const trigger of config.triggers) {
    if (trigger.dir) {
      dirByName.set(trigger.id, trigger.dir)
      dirByName.set(trigger.name, trigger.dir)
    }
  }

  const recentRaw = [...allRuns].sort((a, b) => b.started - a.started).slice(0, 15)
  const branchCache = new Map<string, Set<string> | null>()
  const getRepoBranches = (dir: string) => {
    if (!branchCache.has(dir)) branchCache.set(dir, listGitPraexBranches(dir))
    return branchCache.get(dir) ?? null
  }

  const runs: PulseRunEntry[] = recentRaw.map((run) => {
    const approvalRec = run.branch ? approvals.records[run.branch] : undefined
    const resolvedDir =
      run.dir ||
      approvalRec?.dir ||
      (run.triggerId ? dirByName.get(run.triggerId) : undefined) ||
      dirByName.get(run.name)

    let approvalStatus: PulseApprovalStatus = "none"
    if (isPulseWorktreeBranch(run.branch)) {
      if (approvalRec?.status === "merged" || approvalRec?.status === "discarded") {
        approvalStatus = approvalRec.status
      } else if (resolvedDir) {
        const repoBranches = getRepoBranches(resolvedDir)
        approvalStatus = repoBranches === null ? "pending" : repoBranches.has(run.branch) ? "pending" : "none"
      } else {
        approvalStatus = "pending"
      }
    }

    return {
      ...run,
      ...(resolvedDir ? { dir: resolvedDir } : {}),
      approvalStatus,
    }
  })

  return {
    budget: config.budget,
    today: {
      runs: todayRuns,
      costUsd: todayCostUsd,
      overBudget,
      ...(reason ? { reason } : {}),
    },
    daemon,
    runs,
    triggers: config.triggers,
    bridges: buildSanitizedBridges(config, env, configRoot),
    memories: readPulseMemories(memoryRootPath(dataRoot)),
    pendingMemories: readPendingPulseMemories(memoryRootPath(dataRoot)),
  }
}

export function updatePulseBudget(
  input: PulseBudgetPolicy,
  opts?: PulsePathOpts,
): PulseUpdateBudgetResult {
  const dailyBudgetUsd = input.dailyBudgetUsd
  if (
    dailyBudgetUsd !== null &&
    (typeof dailyBudgetUsd !== "number" || !Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd < 0 || dailyBudgetUsd > 100_000)
  ) {
    return { ok: false, error: "Daily USD budget must be a non-negative number or blank for unlimited." }
  }

  const maxRunsPerDay = input.maxRunsPerDay
  if (
    maxRunsPerDay !== null &&
    (typeof maxRunsPerDay !== "number" ||
      !Number.isFinite(maxRunsPerDay) ||
      !Number.isInteger(maxRunsPerDay) ||
      maxRunsPerDay < 0 ||
      maxRunsPerDay > 10_000)
  ) {
    return { ok: false, error: "Max runs per day must be a non-negative whole number or blank for unlimited." }
  }

  const rawModel = input.defaultWatcherModel?.trim() ?? ""
  if (rawModel && (/[\r\n\0]/.test(rawModel) || rawModel.length > 120)) {
    return { ok: false, error: "Default watcher model must be a single line up to 120 characters." }
  }

  const nextBudget: PulseBudgetPolicy = {
    dailyBudgetUsd: dailyBudgetUsd === null ? null : roundUsd(dailyBudgetUsd),
    maxRunsPerDay,
    ...(rawModel ? { defaultWatcherModel: rawModel } : {}),
  }

  try {
    const config = readPulseConfig(opts)
    config.budget = nextBudget
    writePulseConfig(config, opts)
    return { ok: true, budget: nextBudget }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function validateWorktreeRef(input: PulseWorktreeRef): { ok: true; dir: string; branch: string } | { ok: false; error: string } {
  const dir = input.dir?.trim() ?? ""
  const branch = input.branch?.trim() ?? ""

  if (!isPulseWorktreeBranch(branch)) {
    return {
      ok: false,
      error: 'Only Praex worktree branches matching "praex/schedule/..." or "praex/pulse/..." are allowed.',
    }
  }
  if (!dir || !isAbsolute(dir)) {
    return { ok: false, error: "Repository directory must be an absolute path." }
  }
  if (!existsSync(dir)) {
    return { ok: false, error: `Repository directory does not exist: ${dir}` }
  }
  try {
    if (!statSync(dir).isDirectory()) {
      return { ok: false, error: `Repository path is not a directory: ${dir}` }
    }
  } catch {
    return { ok: false, error: `Could not inspect repository directory: ${dir}` }
  }
  return { ok: true, dir: resolve(dir), branch }
}

function truncateUtf8(text: string, maxBytes: number): { value: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8")
  if (buf.byteLength <= maxBytes) return { value: text, truncated: false }
  let sliced = buf.subarray(0, maxBytes).toString("utf8")
  // Drop any partial trailing replacement character or split line cleanly.
  const lastNewline = sliced.lastIndexOf("\n")
  if (lastNewline > maxBytes * 0.6) {
    sliced = sliced.slice(0, lastNewline + 1)
  }
  return { value: sliced, truncated: true }
}

export function getPulseRunDiff(input: PulseWorktreeRef): PulseRunDiffResult {
  const checked = validateWorktreeRef(input)
  if (!checked.ok) return checked
  const { dir, branch } = checked

  const refCheck = runGit(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
  if (!refCheck.ok) {
    return { ok: false, error: `Branch "${branch}" was not found in ${dir}.` }
  }

  const baseRes = runGit(dir, ["merge-base", "HEAD", branch])
  if (!baseRes.ok || !baseRes.stdout.trim()) {
    return { ok: false, error: baseRes.ok ? "Could not resolve merge-base for branch." : baseRes.stderr }
  }
  const base = baseRes.stdout.trim()

  const statRes = runGit(dir, ["diff", "--stat", `${base}..${branch}`])
  if (!statRes.ok) {
    return { ok: false, error: statRes.stderr || "Could not compute diff summary." }
  }

  const diffRes = runGit(dir, ["diff", `${base}..${branch}`])
  if (!diffRes.ok) {
    return { ok: false, error: diffRes.stderr || "Could not compute unified diff." }
  }

  const capped = truncateUtf8(diffRes.stdout, PULSE_MAX_DIFF_BYTES)
  return {
    ok: true,
    branch,
    base,
    stat: statRes.stdout.trim(),
    diff: capped.value,
    truncated: capped.truncated,
  }
}

export function approvePulseWorktree(
  input: PulseWorktreeRef,
  opts?: PulsePathOpts,
): PulseApproveWorktreeResult {
  const checked = validateWorktreeRef(input)
  if (!checked.ok) return checked
  const { dir, branch } = checked

  const refCheck = runGit(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
  if (!refCheck.ok) {
    return { ok: false, error: `Branch "${branch}" was not found in ${dir}.` }
  }

  const gitDirRes = runGit(dir, ["rev-parse", "--absolute-git-dir"])
  if (gitDirRes.ok && gitDirRes.stdout.trim()) {
    const gitDir = gitDirRes.stdout.trim()
    const inProgressFiles = ["MERGE_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"]
    const activeOp = inProgressFiles.find((f) => existsSync(join(gitDir, f)))
    if (activeOp) {
      return { ok: false, error: `Cannot merge while a git operation is in progress (${activeOp}).` }
    }
  }

  const statusRes = runGit(dir, ["status", "--porcelain"])
  if (!statusRes.ok) {
    return { ok: false, error: statusRes.stderr || "Could not verify working tree status." }
  }
  if (statusRes.stdout.trim().length > 0) {
    return {
      ok: false,
      error: "Working tree has uncommitted changes. Commit or stash them before merging this Pulse branch.",
    }
  }

  const currentRes = runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"])
  if (!currentRes.ok) {
    return { ok: false, error: currentRes.stderr || "Could not determine active branch." }
  }
  const mergedInto = currentRes.stdout.trim()
  if (!mergedInto || mergedInto === "HEAD") {
    return { ok: false, error: "Repository is on a detached HEAD. Check out a target branch before merging." }
  }
  if (mergedInto === branch) {
    return { ok: false, error: `Already checked out on "${branch}". Switch to your target branch first.` }
  }

  const mergeRes = runGit(dir, ["merge", "--no-ff", "-m", `Merge Pulse worktree branch ${branch}`, branch])
  if (!mergeRes.ok) {
    const combined = `${mergeRes.stdout}\n${mergeRes.stderr}`
    const conflict = /CONFLICT|Automatic merge failed/i.test(combined)
    runGit(dir, ["merge", "--abort"])
    if (conflict) {
      return {
        ok: false,
        conflict: true,
        error: `Merge conflict while merging "${branch}". Merge was aborted cleanly with no changes lost.`,
      }
    }
    return { ok: false, error: mergeRes.stderr || mergeRes.stdout || "Merge failed." }
  }

  const shaRes = runGit(dir, ["rev-parse", "HEAD"])
  const commitSha = shaRes.ok ? shaRes.stdout.trim() : ""

  const delRes = runGit(dir, ["branch", "-d", branch])
  if (!delRes.ok) {
    return { ok: false, error: `Merged commit ${commitSha.slice(0, 7)}, but failed to delete branch: ${delRes.stderr}` }
  }

  const approvals = readPulseApprovals(opts)
  approvals.records[branch] = {
    branch,
    dir,
    status: "merged",
    updatedAt: opts?.now ?? Date.now(),
    mergedInto,
    commitSha,
  }
  writePulseApprovals(approvals, opts)

  return { ok: true, branch, mergedInto, commitSha }
}

export function discardPulseWorktree(
  input: PulseWorktreeRef,
  opts?: PulsePathOpts,
): PulseDiscardWorktreeResult {
  const checked = validateWorktreeRef(input)
  if (!checked.ok) return checked
  const { dir, branch } = checked

  const refCheck = runGit(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
  if (!refCheck.ok) {
    return { ok: false, error: `Branch "${branch}" was not found in ${dir}.` }
  }

  const currentRes = runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"])
  if (currentRes.ok && currentRes.stdout.trim() === branch) {
    return { ok: false, error: `Cannot discard "${branch}" while it is checked out.` }
  }

  const delRes = runGit(dir, ["branch", "-D", branch])
  if (!delRes.ok) {
    return { ok: false, error: delRes.stderr || `Could not delete branch "${branch}".` }
  }

  const approvals = readPulseApprovals(opts)
  approvals.records[branch] = {
    branch,
    dir,
    status: "discarded",
    updatedAt: opts?.now ?? Date.now(),
  }
  writePulseApprovals(approvals, opts)

  return { ok: true, branch }
}

function slugifyMemoryName(raw: string): string {
  return raw
    .trim()
    .replace(/\.md$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "")
}

function isForgottenMemory(raw: string): boolean {
  const trimmed = raw.trim()
  return !trimmed || trimmed.endsWith("(forgotten)")
}

function resolveContainedFile(rootDir: string, filename: string): string | null {
  const root = resolve(rootDir)
  const target = resolve(root, filename)
  const rel = relative(root, target)
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) {
    return null
  }
  return target
}

function formatYamlField(value: string): string {
  const cleaned = value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200)
  if (!cleaned) return '""'
  if (/[:#"'\\[\]{}]/.test(cleaned) || cleaned.startsWith("-") || cleaned.startsWith("?")) {
    return JSON.stringify(cleaned)
  }
  return cleaned
}

function formatMemoryIndexLabel(title: string): string {
  return title.replace(/[\r\n]+/g, " ").replace(/\[/g, "(").replace(/\]/g, ")").trim().slice(0, 140)
}

function serializeMemoryFile(item: PulseMemoryItem): string {
  const lines = ["---", `name: ${item.slug}`, `title: ${formatYamlField(item.title)}`]
  if (item.pinned) lines.push("pinned: true")
  if (item.source) lines.push(`source: ${formatYamlField(item.source)}`)
  lines.push(`updatedAt: ${item.updatedAt}`)
  lines.push("---")
  return `${lines.join("\n")}\n\n${item.content.trim()}\n`
}

function upsertMemoryIndex(memoryDir: string, slug: string, title: string): void {
  const indexPath = join(memoryDir, "MEMORY.md")
  const label = formatMemoryIndexLabel(title)
  const entry = `- [${label}](${slug}.md)`
  let current = "# Memory\n"
  if (existsSync(indexPath)) {
    try {
      current = readFileSync(indexPath, "utf8")
    } catch {
      current = "# Memory\n"
    }
  }
  const needle = `(${slug}.md)`
  const lines = current.split(/\r?\n/)
  let replaced = false
  const nextLines = lines.map((line) => {
    if (line.includes(needle)) {
      replaced = true
      return entry
    }
    return line
  })
  if (!replaced) {
    while (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") {
      nextLines.pop()
    }
    if (nextLines.length === 0) nextLines.push("# Memory")
    nextLines.push(entry)
  }
  writeAtomic(indexPath, nextLines.join("\n").replace(/\s*$/, "") + "\n", 0o600)
}

function removeFromMemoryIndex(memoryDir: string, slug: string): void {
  const indexPath = join(memoryDir, "MEMORY.md")
  if (!existsSync(indexPath)) return
  let current = ""
  try {
    current = readFileSync(indexPath, "utf8")
  } catch {
    return
  }
  const needle = `(${slug}.md)`
  const kept = current
    .split(/\r?\n/)
    .filter((line) => !line.includes(needle))
    .join("\n")
    .replace(/\s*$/, "")
  writeAtomic(indexPath, (kept || "# Memory") + "\n", 0o600)
}

export function readPulseMemories(memoryDir: string): PulseMemoryItem[] {
  if (!existsSync(memoryDir)) return []
  let entries: string[] = []
  try {
    entries = readdirSync(memoryDir)
  } catch {
    return []
  }

  const out: PulseMemoryItem[] = []
  for (const file of entries) {
    if (!file.endsWith(".md") || file.startsWith(".") || file.toUpperCase() === "MEMORY.MD") continue
    const fullPath = resolveContainedFile(memoryDir, file)
    if (!fullPath) continue
    let raw = ""
    let mtimeMs = 0
    try {
      const st = statSync(fullPath)
      if (!st.isFile()) continue
      mtimeMs = Math.round(st.mtimeMs)
      raw = readFileSync(fullPath, "utf8")
    } catch {
      continue
    }
    if (isForgottenMemory(raw)) continue

    const slugFromFile = file.slice(0, -3)
    const parsed = parseSkillMarkdown(raw)
    if (parsed) {
      const content = parsed.body.trim()
      if (!content || content === "(forgotten)") continue
      const slug = slugifyMemoryName(slugFromFile) || slugFromFile
      const title = parsed.meta.title?.trim() || slug
      const pinned = parsed.meta.pinned === "true"
      const source = parsed.meta.source?.trim() || "session"
      const parsedNumeric = parsed.meta.updatedAt ? Number(parsed.meta.updatedAt) : Number.NaN
      const parsedIso =
        !Number.isFinite(parsedNumeric) && parsed.meta.updatedAt ? Date.parse(parsed.meta.updatedAt) : Number.NaN
      const updatedAt =
        Number.isFinite(parsedNumeric) && parsedNumeric > 0
          ? parsedNumeric
          : Number.isFinite(parsedIso) && parsedIso > 0
            ? parsedIso
            : mtimeMs
      out.push({ slug, title, content, pinned, source, updatedAt })
    } else {
      const content = raw.trim()
      if (!content) continue
      out.push({
        slug: slugifyMemoryName(slugFromFile) || slugFromFile,
        title: slugFromFile,
        content,
        pinned: false,
        source: "session",
        updatedAt: mtimeMs,
      })
    }
  }

  return out.sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug),
  )
}

export function readPendingPulseMemories(memoryDir: string): PulsePendingMemory[] {
  const pendingDir = join(memoryDir, "pending")
  if (!existsSync(pendingDir)) return []
  let entries: string[] = []
  try {
    entries = readdirSync(pendingDir)
  } catch {
    return []
  }

  const out: PulsePendingMemory[] = []
  for (const file of entries) {
    if (!file.endsWith(".json") || file.startsWith(".")) continue
    const fullPath = resolveContainedFile(pendingDir, file)
    if (!fullPath) continue
    try {
      const rec = asRecord(JSON.parse(readFileSync(fullPath, "utf8")))
      if (!rec) continue
      const idFromFile = file.slice(0, -5)
      const id = typeof rec.id === "string" && PULSE_PENDING_ID_RE.test(rec.id.trim()) ? rec.id.trim() : idFromFile
      if (!PULSE_PENDING_ID_RE.test(id)) continue
      const title = typeof rec.title === "string" ? rec.title.trim() : ""
      const content = typeof rec.content === "string" ? rec.content.trim() : ""
      const slug = slugifyMemoryName(typeof rec.slug === "string" && rec.slug.trim() ? rec.slug : title)
      if (!title || !content || !slug) continue
      const source = typeof rec.source === "string" && rec.source.trim() ? rec.source.trim() : "pulse"
      const createdAt = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : 0
      const reason = typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim() : undefined
      out.push({ id, slug, title, content, source, createdAt, ...(reason ? { reason } : {}) })
    } catch {
      // Skip malformed pending proposal JSON cleanly.
    }
  }

  return out.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
}

export function savePulseMemory(
  input: PulseSaveMemoryInput,
  opts?: PulsePathOpts,
): PulseSaveMemoryResult {
  const { dataRoot } = resolveRoots(opts)
  const memoryDir = memoryRootPath(dataRoot)
  const title = input.title?.trim() ?? ""
  const content = input.content?.trim() ?? ""
  if (!title) return { ok: false, error: "Give the memory a short title." }
  if (!content) return { ok: false, error: "Memory content cannot be empty." }

  const slug = slugifyMemoryName(input.slug?.trim() || title)
  if (!slug || slug === "memory") {
    return { ok: false, error: "Use letters or numbers in the memory title or slug." }
  }

  const target = resolveContainedFile(memoryDir, `${slug}.md`)
  if (!target) {
    return { ok: false, error: "Memory slug resolved outside the memory directory." }
  }

  let existingPinned = false
  let existingSource: string | undefined
  if (existsSync(target)) {
    let existingRaw = ""
    try {
      existingRaw = readFileSync(target, "utf8")
    } catch {}
    if (!isForgottenMemory(existingRaw)) {
      if (!input.overwrite) {
        return {
          ok: false,
          exists: true,
          slug,
          error: `Memory "${slug}" already exists. Edit it directly or confirm overwrite.`,
        }
      }
      const parsed = parseSkillMarkdown(existingRaw)
      if (parsed) {
        existingPinned = parsed.meta.pinned === "true"
        existingSource = parsed.meta.source?.trim() || undefined
      }
    }
  }

  const memory: PulseMemoryItem = {
    slug,
    title: title.slice(0, 140),
    content: content.slice(0, 4000),
    pinned: input.pinned !== undefined ? Boolean(input.pinned) : existingPinned,
    source: input.source?.trim() || existingSource || "pilot",
    updatedAt: opts?.now ?? Date.now(),
  }

  try {
    mkdirSync(memoryDir, { recursive: true })
    writeAtomic(target, serializeMemoryFile(memory), 0o600)
    upsertMemoryIndex(memoryDir, memory.slug, memory.title)
    return { ok: true, memory }
  } catch (err) {
    return { ok: false, slug, error: err instanceof Error ? err.message : String(err) }
  }
}

export function togglePulseMemoryPin(
  input: { slug: string; pinned: boolean },
  opts?: PulsePathOpts,
): PulseMemoryMutationResult {
  const { dataRoot } = resolveRoots(opts)
  const memoryDir = memoryRootPath(dataRoot)
  const slug = slugifyMemoryName(input.slug ?? "")
  if (!slug || slug === "memory") {
    return { ok: false, error: "Invalid memory slug." }
  }
  const target = resolveContainedFile(memoryDir, `${slug}.md`)
  if (!target || !existsSync(target)) {
    return { ok: false, error: `Memory "${slug}" was not found.` }
  }

  const existing = readPulseMemories(memoryDir).find((item) => item.slug === slug)
  if (!existing) {
    return { ok: false, error: `Memory "${slug}" was not found.` }
  }

  const updated: PulseMemoryItem = {
    ...existing,
    pinned: Boolean(input.pinned),
    updatedAt: opts?.now ?? Date.now(),
  }
  try {
    writeAtomic(target, serializeMemoryFile(updated), 0o600)
    return { ok: true, memory: updated }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function forgetPulseMemory(
  rawSlug: string,
  opts?: PulsePathOpts,
): PulseMemoryForgetResult {
  const { dataRoot } = resolveRoots(opts)
  const memoryDir = memoryRootPath(dataRoot)
  const slug = slugifyMemoryName(rawSlug ?? "")
  if (!slug || slug === "memory") {
    return { ok: false, error: "Invalid memory slug." }
  }
  const target = resolveContainedFile(memoryDir, `${slug}.md`)
  if (!target) {
    return { ok: false, error: "Memory slug resolved outside the memory directory." }
  }

  try {
    mkdirSync(memoryDir, { recursive: true })
    removeFromMemoryIndex(memoryDir, slug)
    writeAtomic(target, `---\nname: ${slug}\n---\n\n(forgotten)\n`, 0o600)
    return { ok: true, slug }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function approvePendingPulseMemory(
  id: string,
  opts?: PulsePathOpts,
): PulseSaveMemoryResult {
  const cleanId = id?.trim() ?? ""
  if (!PULSE_PENDING_ID_RE.test(cleanId)) {
    return { ok: false, error: "Invalid pending memory ID." }
  }
  const { dataRoot } = resolveRoots(opts)
  const pendingDir = memoryPendingPath(dataRoot)
  const pendingFile = resolveContainedFile(pendingDir, `${cleanId}.json`)
  if (!pendingFile || !existsSync(pendingFile)) {
    return { ok: false, error: `Pending memory "${cleanId}" was not found.` }
  }

  let proposal: PulsePendingMemory | undefined
  try {
    const rec = asRecord(JSON.parse(readFileSync(pendingFile, "utf8")))
    if (rec && typeof rec.title === "string" && typeof rec.content === "string") {
      proposal = {
        id: cleanId,
        slug: slugifyMemoryName(typeof rec.slug === "string" && rec.slug.trim() ? rec.slug : rec.title),
        title: rec.title.trim(),
        content: rec.content.trim(),
        source: typeof rec.source === "string" && rec.source.trim() ? rec.source.trim() : "pulse",
        createdAt: typeof rec.createdAt === "number" ? rec.createdAt : 0,
      }
    }
  } catch {
    return { ok: false, error: `Pending memory "${cleanId}" is corrupted.` }
  }

  if (!proposal || !proposal.title || !proposal.content) {
    return { ok: false, error: `Pending memory "${cleanId}" is incomplete.` }
  }

  const saved = savePulseMemory(
    {
      slug: proposal.slug,
      title: proposal.title,
      content: proposal.content,
      source: proposal.source,
      overwrite: true,
    },
    opts,
  )
  if (!saved.ok) return saved

  rmSync(pendingFile, { force: true })
  return saved
}

export function rejectPendingPulseMemory(
  id: string,
  opts?: PulsePathOpts,
): PulsePendingRejectResult {
  const cleanId = id?.trim() ?? ""
  if (!PULSE_PENDING_ID_RE.test(cleanId)) {
    return { ok: false, error: "Invalid pending memory ID." }
  }
  const { dataRoot } = resolveRoots(opts)
  const pendingDir = memoryPendingPath(dataRoot)
  const pendingFile = resolveContainedFile(pendingDir, `${cleanId}.json`)
  if (!pendingFile || !existsSync(pendingFile)) {
    return { ok: false, error: `Pending memory "${cleanId}" was not found.` }
  }

  try {
    rmSync(pendingFile, { force: true })
    return { ok: true, id: cleanId }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function normalizeFingerprintText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
}

const SECRET_LIKE_RE =
  /\b(sk-[a-z0-9]{16,}|ghp_[a-z0-9]{16,}|gho_[a-z0-9]{16,}|xox[baprs]-[a-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{16,})\b|(?:password|secret|api[_-]?key|token)\s*[:=]\s*\S{6,}/i

/**
 * Scans recent background Pulse/schedule runs and stages deduplicated memory proposals into
 * `<dataRoot>/memory/pending/` ONLY. Never creates or overwrites live memories silently.
 */
export function dreamPulseMemories(opts?: PulsePathOpts): PulseDreamResult {
  const { dataRoot } = resolveRoots(opts)
  const now = opts?.now ?? Date.now()
  const memoryDir = memoryRootPath(dataRoot)
  const pendingDir = memoryPendingPath(dataRoot)

  const live = readPulseMemories(memoryDir)
  const pending = readPendingPulseMemories(memoryDir)
  const seenSlugs = new Set<string>([...live.map((m) => m.slug), ...pending.map((p) => p.slug)])
  const seenContent = new Set<string>([
    ...live.map((m) => normalizeFingerprintText(m.content)),
    ...pending.map((p) => normalizeFingerprintText(p.content)),
  ])
  const seenIds = new Set<string>(pending.map((p) => p.id))

  const runs = readAllRunLines(scheduleRunsPath(dataRoot))
    .sort((a, b) => b.started - a.started)
    .slice(0, 20)

  const proposals: PulsePendingMemory[] = []
  let skipped = 0

  try {
    for (const run of runs) {
      if (proposals.length >= 5) break
      if (run.result === "skipped") continue
      const summary = run.summary.replace(/\s+/g, " ").trim()
      if (summary.length < 16 || SECRET_LIKE_RE.test(summary)) {
        skipped += 1
        continue
      }

      const normContent = normalizeFingerprintText(summary)
      if (!normContent || seenContent.has(normContent)) {
        skipped += 1
        continue
      }

      const hash = createHash("sha256").update(`${run.name}:${normContent}`).digest("hex").slice(0, 8)
      const baseSlug = slugifyMemoryName(run.name) || "pulse"
      const slug = `${baseSlug.slice(0, 32)}-${hash}`.replace(/^-+/, "")
      const id = `dream-${slug}`.slice(0, 60)

      if (seenSlugs.has(slug) || seenIds.has(id)) {
        skipped += 1
        continue
      }

      const firstSentence = summary.split(/(?<=[.!?])\s+/)[0] || summary
      const shortHeadline = firstSentence.slice(0, 52).trim()
      const title = `${run.name}: ${shortHeadline}`.slice(0, 96)
      const proposal: PulsePendingMemory = {
        id,
        slug,
        title,
        content: summary.slice(0, 600),
        source: `run:${run.name}`,
        createdAt: now,
        reason: `Extracted from ${run.result} Pulse run "${run.name}"`,
      }

      const target = resolveContainedFile(pendingDir, `${id}.json`)
      if (!target) continue
      writeAtomic(target, JSON.stringify(proposal, null, 2) + "\n", 0o600)

      seenSlugs.add(slug)
      seenContent.add(normContent)
      seenIds.add(id)
      proposals.push(proposal)
    }

    return { ok: true, staged: proposals.length, skipped, proposals }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function slugifyTriggerId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "")
}

function validateContainedFilePath(dir: string, rawFilePath: string): { ok: true; filePath: string } | { ok: false; error: string } {
  const trimmed = rawFilePath.trim()
  if (!trimmed) {
    return { ok: false, error: "File-pattern triggers require a relative file path inside the watched folder." }
  }
  if (trimmed.includes("\0")) {
    return { ok: false, error: "File path contains invalid characters." }
  }
  const baseDir = resolve(dir)
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed)
  const rel = relative(baseDir, candidate)
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, error: "Watched file path must stay inside the trigger folder." }
  }
  // If both paths exist on disk, also guard against symlink escapes.
  if (existsSync(baseDir) && existsSync(candidate)) {
    try {
      const realBase = realpathSync(baseDir)
      const realCandidate = realpathSync(candidate)
      const realRel = relative(realBase, realCandidate)
      if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
        return { ok: false, error: "Watched file symlink points outside the trigger folder." }
      }
    } catch {
      return { ok: false, error: "Could not verify watched file path inside the trigger folder." }
    }
  }
  return { ok: true, filePath: rel.split(sep).join("/") }
}

export function savePulseTrigger(
  input: PulseSaveTriggerInput,
  opts?: PulsePathOpts,
): PulseSaveTriggerResult {
  const name = input.name?.trim() ?? ""
  if (!name || name.length > 80) {
    return { ok: false, error: "Give the trigger a concise name (1 to 80 characters)." }
  }

  const id = input.id?.trim() ? input.id.trim() : slugifyTriggerId(name)
  if (!id || !PULSE_TRIGGER_ID_RE.test(id)) {
    return {
      ok: false,
      error: "Trigger ID must use 1 to 32 lowercase letters, digits, or hyphens, starting with a letter or digit.",
    }
  }

  const type = parseTriggerType(input.type)
  if (!type) {
    return { ok: false, error: 'Trigger type must be "git-branch", "file-pattern", or "ci-failure".' }
  }

  const dir = input.dir?.trim() ?? ""
  if (!dir || !isAbsolute(dir)) {
    return { ok: false, error: "Trigger folder must be an absolute path." }
  }

  const prompt = input.prompt?.trim() ?? ""
  if (!prompt) {
    return { ok: false, error: "Trigger prompt cannot be empty." }
  }

  const scope = parseScope(input.scope, "read-only")
  const cooldownRaw = input.cooldownSec ?? 300
  if (
    typeof cooldownRaw !== "number" ||
    !Number.isFinite(cooldownRaw) ||
    cooldownRaw < PULSE_MIN_COOLDOWN_SEC ||
    cooldownRaw > PULSE_MAX_COOLDOWN_SEC
  ) {
    return {
      ok: false,
      error: `Cooldown must be between ${PULSE_MIN_COOLDOWN_SEC} and ${PULSE_MAX_COOLDOWN_SEC} seconds.`,
    }
  }
  const cooldownSec = Math.round(cooldownRaw)

  const model = input.model?.trim() || undefined
  if (model && (/[\r\n\0]/.test(model) || model.length > 120)) {
    return { ok: false, error: "Model name must be a single line up to 120 characters." }
  }

  let branch: string | undefined
  let filePath: string | undefined
  let pattern: string | undefined
  let workflow: string | undefined

  if (type === "git-branch") {
    const b = input.branch?.trim()
    if (b) {
      if (/\s|\.\.|[\r\n\0]/.test(b) || b.length > 120) {
        return { ok: false, error: "Git branch filter contains invalid characters." }
      }
      branch = b
    }
  } else if (type === "file-pattern") {
    const fp = validateContainedFilePath(dir, input.filePath ?? "")
    if (!fp.ok) return fp
    filePath = fp.filePath

    const pat = input.pattern?.trim()
    if (pat) {
      if (pat.length > 200) {
        return { ok: false, error: "File pattern regex must be 200 characters or shorter." }
      }
      try {
        new RegExp(pat)
      } catch {
        return { ok: false, error: "File pattern is not a valid regular expression." }
      }
      pattern = pat
    }
  } else if (type === "ci-failure") {
    const wf = input.workflow?.trim()
    if (wf) {
      if (/[\r\n\0]/.test(wf) || wf.length > 120) {
        return { ok: false, error: "Workflow name contains invalid characters." }
      }
      workflow = wf
    }
  }

  try {
    const config = readPulseConfig(opts)
    const existingIdx = config.triggers.findIndex((t) => t.id === id)
    const prev = existingIdx >= 0 ? config.triggers[existingIdx] : undefined
    const trigger: PulseTrigger = {
      id,
      name,
      enabled: input.enabled ?? prev?.enabled ?? true,
      type,
      dir: resolve(dir),
      prompt,
      scope,
      ...(model ? { model } : {}),
      cooldownSec,
      ...(branch ? { branch } : {}),
      ...(filePath ? { filePath } : {}),
      ...(pattern ? { pattern } : {}),
      ...(workflow ? { workflow } : {}),
      createdAt: prev?.createdAt || (opts?.now ?? Date.now()),
      ...(prev?.lastFiredAt !== undefined ? { lastFiredAt: prev.lastFiredAt } : {}),
      ...(prev?.lastFingerprint !== undefined ? { lastFingerprint: prev.lastFingerprint } : {}),
    }

    if (existingIdx >= 0) {
      config.triggers[existingIdx] = trigger
    } else {
      config.triggers.push(trigger)
    }

    writePulseConfig(config, opts)
    return { ok: true, trigger }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function togglePulseTrigger(
  input: { id: string; enabled: boolean },
  opts?: PulsePathOpts,
): PulseSaveTriggerResult {
  const id = input.id?.trim() ?? ""
  if (!PULSE_TRIGGER_ID_RE.test(id)) {
    return { ok: false, error: "Invalid trigger ID." }
  }
  try {
    const config = readPulseConfig(opts)
    const target = config.triggers.find((t) => t.id === id)
    if (!target) {
      return { ok: false, error: `Trigger "${id}" was not found.` }
    }
    target.enabled = Boolean(input.enabled)
    writePulseConfig(config, opts)
    return { ok: true, trigger: target }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function removePulseTrigger(
  id: string,
  opts?: PulsePathOpts,
): PulseRemoveTriggerResult {
  const cleanId = id?.trim() ?? ""
  if (!PULSE_TRIGGER_ID_RE.test(cleanId)) {
    return { ok: false, error: "Invalid trigger ID." }
  }
  try {
    const config = readPulseConfig(opts)
    const before = config.triggers.length
    config.triggers = config.triggers.filter((t) => t.id !== cleanId)
    if (config.triggers.length === before) {
      return { ok: false, error: `Trigger "${cleanId}" was not found.` }
    }
    writePulseConfig(config, opts)
    return { ok: true, id: cleanId }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
