import fs from "node:fs"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"

export class PulseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PulseError"
  }
}

export type PulseBudgetPolicy = {
  dailyBudgetUsd: number | null // 0 = free/local-only models allowed, null = unlimited
  maxRunsPerDay: number | null // null = unlimited
  defaultWatcherModel?: string
}

export type PulseTriggerType = "git-branch" | "file-pattern" | "ci-failure"
export type PulseMiniScope = "read-only" | "workspace" | "full"

export type PulseTrigger = {
  id: string // ^[a-z0-9][a-z0-9-]{0,31}$
  name: string
  enabled: boolean
  type: PulseTriggerType
  dir: string
  prompt: string
  scope: PulseMiniScope
  model?: string
  cooldownSec: number // default 300
  branch?: string // git-branch
  filePath?: string // file-pattern (must be strictly contained inside dir)
  pattern?: string // file-pattern (max 200 chars, safe substring or bounded regex)
  workflow?: string // ci-failure optional workflow filter
  createdAt: number
  lastFiredAt?: number
  lastFingerprint?: string
}

export type PulseTelegramBridge = {
  enabled: boolean
  botTokenEnv: string // e.g. "PRAEX_TELEGRAM_BOT_TOKEN"
  allowedChatIds: string[] // STRICT fail-closed allowlist (empty = deny all)
  defaultDir: string
  defaultScope: PulseMiniScope
  defaultModel?: string
  pollIntervalSec: number // default 5
}

export type PulseSlackBridge = {
  enabled: boolean
  botTokenEnv: string // e.g. "PRAEX_SLACK_BOT_TOKEN"
  channelId: string
  allowedUserIds: string[] // STRICT fail-closed allowlist (empty = deny all)
  defaultDir: string
  defaultScope: PulseMiniScope
  defaultModel?: string
  pollIntervalSec: number // default 15
}

export type PulseImapBridge = {
  enabled: boolean
  host: string
  port: number // default 993
  username: string
  passwordEnv: string // e.g. "PRAEX_IMAP_PASSWORD"
  mailbox: string // default "INBOX"
  subjectPrefix: string // default "[praex]"
  allowedSenders: string[] // STRICT fail-closed allowlist (empty = deny all)
  defaultDir: string
  defaultScope: PulseMiniScope
  defaultModel?: string
  pollIntervalSec: number // default 60
}

export type PulseConfig = {
  version: 1
  budget: PulseBudgetPolicy
  triggers: PulseTrigger[]
  bridges: {
    telegram?: PulseTelegramBridge
    slack?: PulseSlackBridge
    imap?: PulseImapBridge
  }
  daemon: {
    pollIntervalSec: number // default 30
    remoteControl: boolean
  }
}

export type PulseApprovalStatus = "pending" | "merged" | "discarded"

export type PulseApprovalRecord = {
  branch: string
  dir: string
  status: PulseApprovalStatus
  updatedAt: number
  mergedInto?: string
  commitSha?: string
}

export type PulseApprovalsFile = {
  version: 1
  records: Record<string, PulseApprovalRecord>
}

export type PulseDaemonStatus = {
  pid: number
  startedAt: number
  lastTickAt: number
  pollIntervalSec: number
  activeTriggers: number
  activeBridges: string[]
  todayRuns: number
  todayCostUsd: number
}

export type PulseSecrets = Record<string, string>

export const TRIGGER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
export const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/

const VALID_TRIGGER_TYPES = new Set<string>(["git-branch", "file-pattern", "ci-failure"])
const VALID_SCOPES = new Set<string>(["read-only", "workspace", "full"])
const VALID_APPROVAL_STATUSES = new Set<string>(["pending", "merged", "discarded"])

export const PulsePaths = {
  config: () => path.join(Global.Path.config, "pulse.json"),
  secrets: () => path.join(Global.Path.config, "pulse-secrets.json"),
  dir: () => path.join(Global.Path.data, "pulse"),
  approvals: () => path.join(Global.Path.data, "pulse", "approvals.json"),
  daemonStatus: () => path.join(Global.Path.data, "pulse", "daemon-status.json"),
  logs: () => path.join(Global.Path.data, "pulse", "logs"),
  worktrees: () => path.join(Global.Path.data, "pulse", "worktrees"),
  locks: () => path.join(Global.Path.state, "pulse"),
  memoryDir: () => path.join(Global.Path.data, "memory"),
  memoryIndex: () => path.join(Global.Path.data, "memory", "MEMORY.md"),
  memoryPendingDir: () => path.join(Global.Path.data, "memory", "pending"),
}

export function writeFileAtomic(file: string, text: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  const tmp = `${file}.${nonce}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode })
    if (process.platform !== "win32") fs.chmodSync(tmp, mode)
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

export function isPulseMiniScope(v: unknown): v is PulseMiniScope {
  return typeof v === "string" && VALID_SCOPES.has(v)
}

export function isPulseTriggerType(v: unknown): v is PulseTriggerType {
  return typeof v === "string" && VALID_TRIGGER_TYPES.has(v)
}

function normalizeStringList(v: unknown, label: string): string[] {
  if (!Array.isArray(v)) throw new PulseError(`${label} must be an array of strings.`)
  const out: string[] = []
  for (const item of v) {
    if (typeof item !== "string") throw new PulseError(`${label} must contain only strings.`)
    const trimmed = item.trim()
    if (trimmed) out.push(trimmed)
  }
  return out
}

function parsePositiveInt(v: unknown, fallback: number, label: string): number {
  if (v === undefined) return fallback
  if (typeof v !== "number" || !Number.isFinite(v) || v < 1) {
    throw new PulseError(`${label} must be a positive number.`)
  }
  return Math.floor(v)
}

export function validateBudgetPolicy(raw: unknown): PulseBudgetPolicy {
  if (raw === undefined) return { dailyBudgetUsd: null, maxRunsPerDay: null }
  if (!isPlainObject(raw)) throw new PulseError("budget must be an object.")

  let dailyBudgetUsd: number | null = null
  if (raw.dailyBudgetUsd !== undefined && raw.dailyBudgetUsd !== null) {
    if (typeof raw.dailyBudgetUsd !== "number" || !Number.isFinite(raw.dailyBudgetUsd) || raw.dailyBudgetUsd < 0) {
      throw new PulseError("budget.dailyBudgetUsd must be a non-negative number or null.")
    }
    dailyBudgetUsd = raw.dailyBudgetUsd
  }

  let maxRunsPerDay: number | null = null
  if (raw.maxRunsPerDay !== undefined && raw.maxRunsPerDay !== null) {
    if (
      typeof raw.maxRunsPerDay !== "number" ||
      !Number.isFinite(raw.maxRunsPerDay) ||
      !Number.isInteger(raw.maxRunsPerDay) ||
      raw.maxRunsPerDay < 0
    ) {
      throw new PulseError("budget.maxRunsPerDay must be a non-negative integer or null.")
    }
    maxRunsPerDay = raw.maxRunsPerDay
  }

  let defaultWatcherModel: string | undefined
  if (raw.defaultWatcherModel !== undefined) {
    if (typeof raw.defaultWatcherModel !== "string") {
      throw new PulseError("budget.defaultWatcherModel must be a string.")
    }
    const trimmed = raw.defaultWatcherModel.trim()
    if (trimmed) defaultWatcherModel = trimmed
  }

  return {
    dailyBudgetUsd,
    maxRunsPerDay,
    ...(defaultWatcherModel ? { defaultWatcherModel } : {}),
  }
}

export function validateTrigger(raw: unknown): PulseTrigger {
  if (!isPlainObject(raw)) throw new PulseError("Trigger entry must be an object.")
  if (typeof raw.id !== "string" || !TRIGGER_ID_RE.test(raw.id)) {
    throw new PulseError(
      `Invalid trigger id (${typeof raw.id === "string" ? raw.id.slice(0, 40) : "missing"}). Use 1 to 32 lowercase letters, digits, and hyphens.`,
    )
  }
  if (typeof raw.name !== "string" || !raw.name.trim()) {
    throw new PulseError(`Trigger "${raw.id}" must have a non-empty name.`)
  }
  if (typeof raw.enabled !== "boolean") {
    throw new PulseError(`Trigger "${raw.id}" must have a boolean enabled flag.`)
  }
  if (!isPulseTriggerType(raw.type)) {
    throw new PulseError(`Trigger "${raw.id}" has invalid type "${String(raw.type)}".`)
  }
  if (typeof raw.dir !== "string" || !raw.dir.trim()) {
    throw new PulseError(`Trigger "${raw.id}" must specify a workspace directory.`)
  }
  if (typeof raw.prompt !== "string" || !raw.prompt.trim()) {
    throw new PulseError(`Trigger "${raw.id}" must specify a non-empty prompt.`)
  }
  if (!isPulseMiniScope(raw.scope)) {
    throw new PulseError(`Trigger "${raw.id}" has invalid scope "${String(raw.scope)}".`)
  }
  const cooldownSec =
    raw.cooldownSec === undefined
      ? 300
      : typeof raw.cooldownSec === "number" && Number.isFinite(raw.cooldownSec) && raw.cooldownSec >= 0
        ? Math.floor(raw.cooldownSec)
        : (() => {
            throw new PulseError(`Trigger "${raw.id}" cooldownSec must be a non-negative number.`)
          })()

  if (raw.pattern !== undefined && (typeof raw.pattern !== "string" || raw.pattern.length > 200)) {
    throw new PulseError(`Trigger "${raw.id}" pattern must be a string up to 200 characters.`)
  }
  if (raw.filePath !== undefined && typeof raw.filePath !== "string") {
    throw new PulseError(`Trigger "${raw.id}" filePath must be a string.`)
  }
  if (raw.branch !== undefined && typeof raw.branch !== "string") {
    throw new PulseError(`Trigger "${raw.id}" branch must be a string.`)
  }
  if (raw.workflow !== undefined && typeof raw.workflow !== "string") {
    throw new PulseError(`Trigger "${raw.id}" workflow must be a string.`)
  }
  if (raw.model !== undefined && typeof raw.model !== "string") {
    throw new PulseError(`Trigger "${raw.id}" model must be a string.`)
  }

  const createdAt =
    typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()

  return {
    id: raw.id,
    name: raw.name.trim(),
    enabled: raw.enabled,
    type: raw.type,
    dir: raw.dir,
    prompt: raw.prompt,
    scope: raw.scope,
    ...(raw.model && raw.model.trim() ? { model: raw.model.trim() } : {}),
    cooldownSec,
    ...(raw.branch && raw.branch.trim() ? { branch: raw.branch.trim() } : {}),
    ...(raw.filePath && raw.filePath.trim() ? { filePath: raw.filePath.trim() } : {}),
    ...(raw.pattern !== undefined && raw.pattern !== "" ? { pattern: raw.pattern } : {}),
    ...(raw.workflow && raw.workflow.trim() ? { workflow: raw.workflow.trim() } : {}),
    createdAt,
    ...(typeof raw.lastFiredAt === "number" && Number.isFinite(raw.lastFiredAt)
      ? { lastFiredAt: raw.lastFiredAt }
      : {}),
    ...(typeof raw.lastFingerprint === "string" && raw.lastFingerprint ? { lastFingerprint: raw.lastFingerprint } : {}),
  }
}

function validateTelegramBridge(raw: unknown): PulseTelegramBridge {
  if (!isPlainObject(raw)) throw new PulseError("bridges.telegram must be an object.")
  if (typeof raw.enabled !== "boolean") throw new PulseError("bridges.telegram.enabled must be a boolean.")
  if (typeof raw.botTokenEnv !== "string" || !ENV_NAME_RE.test(raw.botTokenEnv)) {
    throw new PulseError("bridges.telegram.botTokenEnv must be a valid environment variable name.")
  }
  if (typeof raw.defaultDir !== "string" || !raw.defaultDir.trim()) {
    throw new PulseError("bridges.telegram.defaultDir must be a non-empty path.")
  }
  if (!isPulseMiniScope(raw.defaultScope)) {
    throw new PulseError("bridges.telegram.defaultScope must be read-only, workspace, or full.")
  }
  return {
    enabled: raw.enabled,
    botTokenEnv: raw.botTokenEnv,
    allowedChatIds: normalizeStringList(raw.allowedChatIds, "bridges.telegram.allowedChatIds"),
    defaultDir: raw.defaultDir,
    defaultScope: raw.defaultScope,
    ...(typeof raw.defaultModel === "string" && raw.defaultModel.trim()
      ? { defaultModel: raw.defaultModel.trim() }
      : {}),
    pollIntervalSec: parsePositiveInt(raw.pollIntervalSec, 5, "bridges.telegram.pollIntervalSec"),
  }
}

function validateSlackBridge(raw: unknown): PulseSlackBridge {
  if (!isPlainObject(raw)) throw new PulseError("bridges.slack must be an object.")
  if (typeof raw.enabled !== "boolean") throw new PulseError("bridges.slack.enabled must be a boolean.")
  if (typeof raw.botTokenEnv !== "string" || !ENV_NAME_RE.test(raw.botTokenEnv)) {
    throw new PulseError("bridges.slack.botTokenEnv must be a valid environment variable name.")
  }
  if (typeof raw.channelId !== "string" || !raw.channelId.trim()) {
    throw new PulseError("bridges.slack.channelId must be a non-empty string.")
  }
  if (typeof raw.defaultDir !== "string" || !raw.defaultDir.trim()) {
    throw new PulseError("bridges.slack.defaultDir must be a non-empty path.")
  }
  if (!isPulseMiniScope(raw.defaultScope)) {
    throw new PulseError("bridges.slack.defaultScope must be read-only, workspace, or full.")
  }
  return {
    enabled: raw.enabled,
    botTokenEnv: raw.botTokenEnv,
    channelId: raw.channelId.trim(),
    allowedUserIds: normalizeStringList(raw.allowedUserIds, "bridges.slack.allowedUserIds"),
    defaultDir: raw.defaultDir,
    defaultScope: raw.defaultScope,
    ...(typeof raw.defaultModel === "string" && raw.defaultModel.trim()
      ? { defaultModel: raw.defaultModel.trim() }
      : {}),
    pollIntervalSec: parsePositiveInt(raw.pollIntervalSec, 15, "bridges.slack.pollIntervalSec"),
  }
}

function validateImapBridge(raw: unknown): PulseImapBridge {
  if (!isPlainObject(raw)) throw new PulseError("bridges.imap must be an object.")
  if (typeof raw.enabled !== "boolean") throw new PulseError("bridges.imap.enabled must be a boolean.")
  if (typeof raw.host !== "string" || !raw.host.trim()) {
    throw new PulseError("bridges.imap.host must be a non-empty hostname.")
  }
  const port = parsePositiveInt(raw.port, 993, "bridges.imap.port")
  if (port > 65535) throw new PulseError("bridges.imap.port must be between 1 and 65535.")
  if (typeof raw.username !== "string" || !raw.username.trim()) {
    throw new PulseError("bridges.imap.username must be a non-empty string.")
  }
  if (typeof raw.passwordEnv !== "string" || !ENV_NAME_RE.test(raw.passwordEnv)) {
    throw new PulseError("bridges.imap.passwordEnv must be a valid environment variable name.")
  }
  if (typeof raw.defaultDir !== "string" || !raw.defaultDir.trim()) {
    throw new PulseError("bridges.imap.defaultDir must be a non-empty path.")
  }
  if (!isPulseMiniScope(raw.defaultScope)) {
    throw new PulseError("bridges.imap.defaultScope must be read-only, workspace, or full.")
  }
  const mailbox = typeof raw.mailbox === "string" && raw.mailbox.trim() ? raw.mailbox.trim() : "INBOX"
  const subjectPrefix = typeof raw.subjectPrefix === "string" ? raw.subjectPrefix : "[praex]"
  return {
    enabled: raw.enabled,
    host: raw.host.trim(),
    port,
    username: raw.username.trim(),
    passwordEnv: raw.passwordEnv,
    mailbox,
    subjectPrefix,
    allowedSenders: normalizeStringList(raw.allowedSenders, "bridges.imap.allowedSenders"),
    defaultDir: raw.defaultDir,
    defaultScope: raw.defaultScope,
    ...(typeof raw.defaultModel === "string" && raw.defaultModel.trim()
      ? { defaultModel: raw.defaultModel.trim() }
      : {}),
    pollIntervalSec: parsePositiveInt(raw.pollIntervalSec, 60, "bridges.imap.pollIntervalSec"),
  }
}

export function validatePulseConfig(raw: unknown): PulseConfig {
  if (!isPlainObject(raw)) throw new PulseError("Pulse config must be a JSON object.")
  if (raw.version !== 1) throw new PulseError(`Unsupported Pulse config version: ${String(raw.version)}.`)

  const budget = validateBudgetPolicy(raw.budget)

  const rawTriggers = raw.triggers === undefined ? [] : raw.triggers
  if (!Array.isArray(rawTriggers)) throw new PulseError("Pulse config triggers must be an array.")
  const triggers: PulseTrigger[] = []
  const seen = new Set<string>()
  for (const item of rawTriggers) {
    const t = validateTrigger(item)
    if (seen.has(t.id)) throw new PulseError(`Duplicate trigger id "${t.id}" in Pulse config.`)
    seen.add(t.id)
    triggers.push(t)
  }

  const rawBridges = raw.bridges === undefined ? {} : raw.bridges
  if (!isPlainObject(rawBridges)) throw new PulseError("Pulse config bridges must be an object.")
  const bridges: PulseConfig["bridges"] = {}
  if (rawBridges.telegram !== undefined) bridges.telegram = validateTelegramBridge(rawBridges.telegram)
  if (rawBridges.slack !== undefined) bridges.slack = validateSlackBridge(rawBridges.slack)
  if (rawBridges.imap !== undefined) bridges.imap = validateImapBridge(rawBridges.imap)

  const rawDaemon = raw.daemon === undefined ? {} : raw.daemon
  if (!isPlainObject(rawDaemon)) throw new PulseError("Pulse config daemon must be an object.")
  const pollIntervalSec = parsePositiveInt(rawDaemon.pollIntervalSec, 30, "daemon.pollIntervalSec")
  const remoteControl = typeof rawDaemon.remoteControl === "boolean" ? rawDaemon.remoteControl : false

  return {
    version: 1,
    budget,
    triggers,
    bridges,
    daemon: {
      pollIntervalSec,
      remoteControl,
    },
  }
}

export function loadPulseConfig(file: string = PulsePaths.config()): PulseConfig {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return defaultPulseConfig()
    throw new PulseError(`Could not read Pulse config at ${file}.`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new PulseError(`Pulse config at ${file} is not valid JSON. Fix or delete it.`)
  }
  return validatePulseConfig(parsed)
}

export function savePulseConfig(cfg: PulseConfig, file: string = PulsePaths.config()): void {
  const validated = validatePulseConfig(cfg)
  writeFileAtomic(file, JSON.stringify(validated, null, 2) + "\n", 0o600)
}

export function loadPulseSecrets(file: string = PulsePaths.secrets()): PulseSecrets {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw new PulseError(`Could not read Pulse secrets file at ${file}.`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new PulseError(`Pulse secrets file at ${file} is not valid JSON.`)
  }
  if (!isPlainObject(parsed)) {
    throw new PulseError(`Pulse secrets file at ${file} must be a JSON object.`)
  }
  const out: PulseSecrets = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (ENV_NAME_RE.test(k) && typeof v === "string") {
      out[k] = v
    }
  }
  return out
}

export function savePulseSecrets(secrets: PulseSecrets, file: string = PulsePaths.secrets()): void {
  const clean: PulseSecrets = {}
  for (const [k, v] of Object.entries(secrets)) {
    if (!ENV_NAME_RE.test(k)) {
      throw new PulseError(`Invalid secret key name "${k}". Use uppercase letters, digits, and underscores.`)
    }
    if (typeof v !== "string") {
      throw new PulseError(`Secret value for "${k}" must be a string.`)
    }
    clean[k] = v
  }
  writeFileAtomic(file, JSON.stringify(clean, null, 2) + "\n", 0o600)
}

export function setPulseSecret(envName: string, value: string, file: string = PulsePaths.secrets()): void {
  if (!ENV_NAME_RE.test(envName)) {
    throw new PulseError(`Invalid secret key name "${envName}".`)
  }
  const existing = loadPulseSecrets(file)
  existing[envName] = value
  savePulseSecrets(existing, file)
}

/**
 * Resolves a secret from process.env first, then falls back to pulse-secrets.json.
 * Never logs or echoes the secret value.
 */
export function resolveSecret(
  envName: string,
  opts: { env?: Record<string, string | undefined>; secretsFile?: string } = {},
): string | undefined {
  if (!ENV_NAME_RE.test(envName)) return undefined
  const env = opts.env ?? process.env
  const fromEnv = env[envName]
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv.trim()
  try {
    const secrets = loadPulseSecrets(opts.secretsFile)
    const fromFile = secrets[envName]
    if (typeof fromFile === "string" && fromFile.trim().length > 0) return fromFile.trim()
  } catch {
    // Do not expose secret file errors with values; return undefined on unreadable store.
  }
  return undefined
}

export function loadApprovals(file: string = PulsePaths.approvals()): PulseApprovalsFile {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, records: {} }
    throw new PulseError(`Could not read approvals file at ${file}.`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new PulseError(`Approvals file at ${file} is not valid JSON.`)
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.records)) {
    throw new PulseError(`Approvals file at ${file} has an unexpected shape.`)
  }
  const records: Record<string, PulseApprovalRecord> = {}
  for (const [key, val] of Object.entries(parsed.records)) {
    if (!isPlainObject(val)) continue
    if (
      typeof val.branch === "string" &&
      typeof val.dir === "string" &&
      typeof val.status === "string" &&
      VALID_APPROVAL_STATUSES.has(val.status) &&
      typeof val.updatedAt === "number"
    ) {
      records[key] = {
        branch: val.branch,
        dir: val.dir,
        status: val.status as PulseApprovalStatus,
        updatedAt: val.updatedAt,
        ...(typeof val.mergedInto === "string" ? { mergedInto: val.mergedInto } : {}),
        ...(typeof val.commitSha === "string" ? { commitSha: val.commitSha } : {}),
      }
    }
  }
  return { version: 1, records }
}

export function saveApprovals(data: PulseApprovalsFile, file: string = PulsePaths.approvals()): void {
  writeFileAtomic(file, JSON.stringify({ version: 1, records: data.records }, null, 2) + "\n", 0o600)
}

export function recordApproval(record: PulseApprovalRecord, file: string = PulsePaths.approvals()): PulseApprovalsFile {
  const current = loadApprovals(file)
  current.records[record.branch] = record
  saveApprovals(current, file)
  return current
}

export function loadDaemonStatus(file: string = PulsePaths.daemonStatus()): PulseDaemonStatus | null {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (!isPlainObject(parsed)) return null
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.startedAt !== "number" ||
      typeof parsed.lastTickAt !== "number" ||
      typeof parsed.pollIntervalSec !== "number"
    ) {
      return null
    }
    return {
      pid: parsed.pid,
      startedAt: parsed.startedAt,
      lastTickAt: parsed.lastTickAt,
      pollIntervalSec: parsed.pollIntervalSec,
      activeTriggers: typeof parsed.activeTriggers === "number" ? parsed.activeTriggers : 0,
      activeBridges: Array.isArray(parsed.activeBridges)
        ? parsed.activeBridges.filter((x): x is string => typeof x === "string")
        : [],
      todayRuns: typeof parsed.todayRuns === "number" ? parsed.todayRuns : 0,
      todayCostUsd: typeof parsed.todayCostUsd === "number" ? parsed.todayCostUsd : 0,
    }
  } catch {
    return null
  }
}

export function saveDaemonStatus(status: PulseDaemonStatus, file: string = PulsePaths.daemonStatus()): void {
  writeFileAtomic(file, JSON.stringify(status, null, 2) + "\n", 0o600)
}
