import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parse as parseJsonc, type ParseError } from "jsonc-parser"
import { Global } from "@opencode-ai/core/global"
import { cmd } from "./cmd"

export type MigrateSource = "claude" | "codex" | "all"

export type MigrateOptions = {
  source?: MigrateSource
  dryRun?: boolean
  revert?: boolean
  homeDir?: string
  configDir?: string
  now?: () => Date
}

type BackupFileRecord = {
  target: string
  existed: boolean
  backupName?: string
}

type BackupManifest = {
  version: 1
  timestamp: string
  sources: Array<"claude" | "codex">
  files: BackupFileRecord[]
}

export type MigrateResult = {
  action: "migrate" | "dry-run" | "revert" | "noop"
  sources: Array<"claude" | "codex">
  configFile: string
  backupDir?: string
  changes: string[]
  skipped: string[]
  warnings: string[]
  importedMcp: string[]
  importedInstructions: string[]
  restoredFiles?: string[]
  removedFiles?: string[]
}

const SECRET_KEY_RE = /(api[_-]?key|token|secret|password|passwd|credential|authorization|cookie|private[_-]?key)/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function formatBackupTimestamp(date: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0")
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    "T",
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
    "-",
    pad(date.getUTCMilliseconds(), 3),
  ].join("")
}

function convertEnvRef(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, "{env:$1}")
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") {
      out[k] = convertEnvRef(v)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function convertMcpEntry(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined

  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : undefined
  const timeout = typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout > 0 ? raw.timeout : undefined

  if (typeof raw.url === "string" && raw.url.trim()) {
    const headers = stringMap(raw.headers ?? raw.http_headers)
    return {
      type: "remote",
      url: raw.url.trim(),
      ...(headers ? { headers } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    }
  }

  if (typeof raw.command === "string" && raw.command.trim()) {
    const args = Array.isArray(raw.args) ? raw.args.filter((item): item is string => typeof item === "string") : []
    const environment = stringMap(raw.env ?? raw.environment)
    const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : undefined
    return {
      type: "local",
      command: [raw.command.trim(), ...args],
      ...(environment ? { environment } : {}),
      ...(cwd ? { cwd } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    }
  }

  if (Array.isArray(raw.command)) {
    const command = raw.command.filter((item): item is string => typeof item === "string" && item.length > 0)
    if (command.length === 0) return undefined
    const environment = stringMap(raw.env ?? raw.environment)
    return {
      type: "local",
      command,
      ...(environment ? { environment } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    }
  }

  return undefined
}

function hasSensitiveEnvOrHeaders(entry: Record<string, unknown>): boolean {
  for (const field of ["environment", "headers"] as const) {
    const map = entry[field]
    if (!isRecord(map)) continue
    for (const key of Object.keys(map)) {
      if (SECRET_KEY_RE.test(key)) return true
    }
  }
  return false
}

async function readJsonFile(filePath: string): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; missing?: boolean; error?: string }> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { ok: false, missing: true }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  const errors: ParseError[] = []
  const parsed = parseJsonc(raw, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !isRecord(parsed)) {
    return { ok: false, error: `Could not parse JSON object in ${filePath}` }
  }
  return { ok: true, data: parsed }
}

async function readTomlFile(filePath: string): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; missing?: boolean; error?: string }> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { ok: false, missing: true }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  try {
    const parsed = Bun.TOML.parse(raw)
    if (!isRecord(parsed)) return { ok: false, error: `Expected TOML table in ${filePath}` }
    return { ok: true, data: parsed }
  } catch (err) {
    return { ok: false, error: `Could not parse TOML in ${filePath}: ${err instanceof Error ? err.message : String(err)}` }
  }
}

async function createBackupDir(backupsRoot: string, now: Date): Promise<string> {
  await fs.mkdir(backupsRoot, { recursive: true, mode: 0o700 })
  const base = `migrate-${formatBackupTimestamp(now)}`
  let candidate = path.join(backupsRoot, base)
  let suffix = 1
  while (existsSync(candidate)) {
    candidate = path.join(backupsRoot, `${base}-${suffix++}`)
  }
  await fs.mkdir(candidate, { recursive: true, mode: 0o700 })
  return candidate
}

async function findLatestBackupDir(backupsRoot: string): Promise<string | undefined> {
  const entries = await fs.readdir(backupsRoot, { withFileTypes: true }).catch(() => [])
  const dirs = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("migrate-"))
    .map((entry) => entry.name)
    .toSorted()
    .toReversed()
  for (const dir of dirs) {
    const full = path.join(backupsRoot, dir)
    if (existsSync(path.join(full, "manifest.json"))) return full
  }
  return undefined
}

export async function revertMigration(opts: Pick<MigrateOptions, "configDir"> = {}): Promise<MigrateResult> {
  const configDir = opts.configDir ?? Global.Path.config
  const configFile = path.join(configDir, "praex.json")
  const backupsRoot = path.join(configDir, "backups")

  const latestDir = await findLatestBackupDir(backupsRoot)
  if (!latestDir) {
    return {
      action: "noop",
      sources: [],
      configFile,
      changes: [],
      skipped: [],
      warnings: ["No praex migrate backup found to revert."],
      importedMcp: [],
      importedInstructions: [],
      restoredFiles: [],
      removedFiles: [],
    }
  }

  const manifestRaw = await fs.readFile(path.join(latestDir, "manifest.json"), "utf8")
  const manifest = JSON.parse(manifestRaw) as BackupManifest
  const restoredFiles: string[] = []
  const removedFiles: string[] = []
  const changes: string[] = []

  for (const record of manifest.files) {
    if (record.existed && record.backupName) {
      const backupPath = path.join(latestDir, record.backupName)
      const content = await fs.readFile(backupPath)
      await fs.mkdir(path.dirname(record.target), { recursive: true })
      await fs.writeFile(record.target, content, { mode: 0o600 })
      restoredFiles.push(record.target)
      changes.push(`Restored ${record.target}`)
    } else if (!record.existed) {
      await fs.rm(record.target, { force: true })
      removedFiles.push(record.target)
      changes.push(`Removed ${record.target}`)
    }
  }

  // Clean up imported/ directory if now empty
  const importedDir = path.join(configDir, "imported")
  const remainingImported = await fs.readdir(importedDir).catch(() => null)
  if (remainingImported && remainingImported.length === 0) {
    await fs.rmdir(importedDir).catch(() => {})
  }

  await fs.rm(latestDir, { recursive: true, force: true })

  return {
    action: "revert",
    sources: manifest.sources,
    configFile,
    backupDir: latestDir,
    changes,
    skipped: [],
    warnings: [],
    importedMcp: [],
    importedInstructions: [],
    restoredFiles,
    removedFiles,
  }
}

export async function runMigrate(opts: MigrateOptions = {}): Promise<MigrateResult> {
  if (opts.revert) {
    return revertMigration({ configDir: opts.configDir })
  }

  const source: MigrateSource = opts.source ?? "all"
  const dryRun = opts.dryRun === true
  const homeDir = opts.homeDir ?? os.homedir()
  const configDir = opts.configDir ?? Global.Path.config
  const configFile = path.join(configDir, "praex.json")
  const now = (opts.now ?? (() => new Date()))()

  const detectedSources: Array<"claude" | "codex"> = []
  const changes: string[] = []
  const skipped: string[] = []
  const warnings: string[] = []
  const importedMcp: string[] = []
  const importedInstructions: string[] = []

  // Load existing Praex config if present (preserving all existing user settings)
  let existingConfig: Record<string, unknown> = {}
  const existingRead = await readJsonFile(configFile)
  if (existingRead.ok) {
    existingConfig = existingRead.data
  } else if (!existingRead.missing && existingRead.error) {
    throw new Error(`Existing ${configFile} is invalid JSON: ${existingRead.error}`)
  }

  const mergedConfig: Record<string, unknown> = structuredClone(existingConfig)
  if (!mergedConfig.$schema) mergedConfig.$schema = "https://praex.ai/config.json"

  const existingMcp: Record<string, unknown> = isRecord(mergedConfig.mcp) ? { ...mergedConfig.mcp } : {}
  const existingInstructions: string[] = Array.isArray(mergedConfig.instructions)
    ? mergedConfig.instructions.filter((item): item is string => typeof item === "string")
    : []

  const pendingInstructionFiles: Array<{ target: string; content: string; label: string }> = []

  const addMcpServer = (origin: string, name: string, rawEntry: unknown) => {
    const converted = convertMcpEntry(rawEntry)
    if (!converted) {
      skipped.push(`${origin} MCP server "${name}" (unsupported or incomplete format)`)
      return
    }
    if (name in existingMcp) {
      skipped.push(`mcp.${name} (already configured in praex.json)`)
      return
    }
    existingMcp[name] = converted
    importedMcp.push(name)
    const redactedNote = hasSensitiveEnvOrHeaders(converted) ? " (credentials preserved privately, values omitted from log)" : ""
    changes.push(`Import MCP server "${name}" from ${origin} (${String(converted.type)})${redactedNote}`)
  }

  // 1. Claude Code (~/.claude/settings.json, ~/.claude.json, ~/.claude/CLAUDE.md)
  if (source === "claude" || source === "all") {
    let foundClaude = false

    const claudeSettingsPath = path.join(homeDir, ".claude", "settings.json")
    const claudeSettings = await readJsonFile(claudeSettingsPath)
    if (claudeSettings.ok) {
      foundClaude = true
      if (isRecord(claudeSettings.data.mcpServers)) {
        for (const [name, entry] of Object.entries(claudeSettings.data.mcpServers)) {
          addMcpServer("Claude settings", name, entry)
        }
      }
      if (isRecord(claudeSettings.data.env)) {
        const secretCount = Object.keys(claudeSettings.data.env).filter((k) => SECRET_KEY_RE.test(k)).length
        if (secretCount > 0) {
          skipped.push(`Claude settings env (${secretCount} secret environment variable${secretCount === 1 ? "" : "s"} not copied into praex.json)`)
        }
      }
    } else if (!claudeSettings.missing && claudeSettings.error) {
      warnings.push(claudeSettings.error)
    }

    const claudeJsonPath = path.join(homeDir, ".claude.json")
    const claudeJson = await readJsonFile(claudeJsonPath)
    if (claudeJson.ok) {
      foundClaude = true
      if (isRecord(claudeJson.data.mcpServers)) {
        for (const [name, entry] of Object.entries(claudeJson.data.mcpServers)) {
          addMcpServer("Claude ~/.claude.json", name, entry)
        }
      }
    } else if (!claudeJson.missing && claudeJson.error) {
      warnings.push(claudeJson.error)
    }

    const claudeMdPath = path.join(homeDir, ".claude", "CLAUDE.md")
    const claudeMd = await fs.readFile(claudeMdPath, "utf8").catch(() => undefined)
    if (claudeMd !== undefined && claudeMd.trim().length > 0) {
      foundClaude = true
      const targetPath = path.join(configDir, "imported", "claude-instructions.md")
      pendingInstructionFiles.push({
        target: targetPath,
        content: claudeMd,
        label: "~/.claude/CLAUDE.md",
      })
      if (!existingInstructions.includes(targetPath)) {
        existingInstructions.push(targetPath)
      }
      importedInstructions.push(targetPath)
      changes.push(`Import Claude instructions from ${claudeMdPath} to ${targetPath}`)
    }

    if (foundClaude) detectedSources.push("claude")
  }

  // 2. Codex (~/.codex/config.toml)
  if (source === "codex" || source === "all") {
    const codexConfigPath = path.join(homeDir, ".codex", "config.toml")
    const codexConfig = await readTomlFile(codexConfigPath)
    if (codexConfig.ok) {
      detectedSources.push("codex")
      if (isRecord(codexConfig.data.mcp_servers)) {
        for (const [name, entry] of Object.entries(codexConfig.data.mcp_servers)) {
          addMcpServer("Codex config.toml", name, entry)
        }
      }

      const skippedSecretKeys = Object.keys(codexConfig.data).filter((k) => SECRET_KEY_RE.test(k))
      if (skippedSecretKeys.length > 0) {
        skipped.push(`Codex config.toml (${skippedSecretKeys.length} secret key field${skippedSecretKeys.length === 1 ? "" : "s"} skipped)`)
      }

      const instrFile = codexConfig.data.model_instructions_file
      if (typeof instrFile === "string" && instrFile.trim()) {
        const resolved = instrFile.startsWith("~/")
          ? path.join(homeDir, instrFile.slice(2))
          : path.resolve(path.dirname(codexConfigPath), instrFile)
        const text = await fs.readFile(resolved, "utf8").catch(() => undefined)
        if (text && text.trim().length > 0) {
          const targetPath = path.join(configDir, "imported", "codex-instructions.md")
          pendingInstructionFiles.push({
            target: targetPath,
            content: text,
            label: resolved,
          })
          if (!existingInstructions.includes(targetPath)) {
            existingInstructions.push(targetPath)
          }
          importedInstructions.push(targetPath)
          changes.push(`Import Codex instructions from ${resolved} to ${targetPath}`)
        }
      }
    } else if (!codexConfig.missing && codexConfig.error) {
      warnings.push(codexConfig.error)
    }
  }

  if (detectedSources.length === 0 || (importedMcp.length === 0 && pendingInstructionFiles.length === 0)) {
    return {
      action: dryRun ? "dry-run" : "noop",
      sources: detectedSources,
      configFile,
      changes,
      skipped,
      warnings:
        detectedSources.length === 0
          ? [...warnings, `No importable ${source === "all" ? "Claude Code or Codex" : source} configuration found.`]
          : warnings,
      importedMcp,
      importedInstructions,
    }
  }

  if (Object.keys(existingMcp).length > 0) mergedConfig.mcp = existingMcp
  if (existingInstructions.length > 0) mergedConfig.instructions = existingInstructions

  if (dryRun) {
    return {
      action: "dry-run",
      sources: detectedSources,
      configFile,
      changes,
      skipped,
      warnings,
      importedMcp,
      importedInstructions,
    }
  }

  // Create timestamped reversible backup before touching any files
  const backupsRoot = path.join(configDir, "backups")
  const backupDir = await createBackupDir(backupsRoot, now)
  const manifestFiles: BackupFileRecord[] = []

  const targetsToWrite: Array<{ target: string; content: string; backupName: string }> = [
    {
      target: configFile,
      content: JSON.stringify(mergedConfig, null, 2) + "\n",
      backupName: "praex.json",
    },
    ...pendingInstructionFiles.map((item, idx) => ({
      target: item.target,
      content: item.content,
      backupName: `instruction-${idx}-${path.basename(item.target)}`,
    })),
  ]

  for (const item of targetsToWrite) {
    const existed = existsSync(item.target)
    if (existed) {
      const prior = await fs.readFile(item.target)
      await fs.writeFile(path.join(backupDir, item.backupName), prior, { mode: 0o600 })
      manifestFiles.push({ target: item.target, existed: true, backupName: item.backupName })
    } else {
      manifestFiles.push({ target: item.target, existed: false })
    }
  }

  const manifest: BackupManifest = {
    version: 1,
    timestamp: now.toISOString(),
    sources: detectedSources,
    files: manifestFiles,
  }
  await fs.writeFile(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 })

  // Write imported files and updated praex.json
  for (const item of targetsToWrite) {
    await fs.mkdir(path.dirname(item.target), { recursive: true })
    await fs.writeFile(item.target, item.content, { mode: 0o600 })
  }

  return {
    action: "migrate",
    sources: detectedSources,
    configFile,
    backupDir,
    changes,
    skipped,
    warnings,
    importedMcp,
    importedInstructions,
  }
}

export function formatMigrateResult(result: MigrateResult): string {
  const lines: string[] = []
  if (result.action === "revert") {
    lines.push("Praex Migrate: reverted latest migration.")
    for (const change of result.changes) lines.push(`  - ${change}`)
    return lines.join(os.EOL) + os.EOL
  }

  if (result.action === "noop") {
    lines.push("Praex Migrate: no changes applied.")
    for (const warning of result.warnings) lines.push(`  ! ${warning}`)
    for (const item of result.skipped) lines.push(`  - Skipped: ${item}`)
    return lines.join(os.EOL) + os.EOL
  }

  const header =
    result.action === "dry-run"
      ? `Praex Migrate (dry run): detected ${result.sources.join(", ") || "none"}`
      : `Praex Migrate: imported ${result.sources.join(", ")} into ${result.configFile}`
  lines.push(header)

  for (const change of result.changes) lines.push(`  + ${change}`)
  for (const item of result.skipped) lines.push(`  - Skipped: ${item}`)
  for (const warning of result.warnings) lines.push(`  ! Warning: ${warning}`)

  if (result.backupDir) {
    lines.push(`Backup saved to: ${result.backupDir}`)
    lines.push("Run `praex migrate --revert` to restore your previous configuration.")
  } else if (result.action === "dry-run") {
    lines.push("Dry run complete. No files were modified.")
  }

  return lines.join(os.EOL) + os.EOL
}

export const MigrateCommand = cmd({
  command: "migrate [source]",
  describe: "import Claude Code or Codex config into Praex with reversible backup",
  builder: (yargs) =>
    yargs
      .positional("source", {
        describe: "config source to import (claude, codex, or omit for both)",
        type: "string",
        choices: ["claude", "codex"] as const,
      })
      .option("dry-run", {
        describe: "preview changes without writing any files",
        type: "boolean",
        default: false,
      })
      .option("revert", {
        describe: "restore the most recent migration backup",
        type: "boolean",
        default: false,
      }),
  handler: async (args) => {
    const result = await runMigrate({
      source: args.source ?? "all",
      dryRun: Boolean(args.dryRun),
      revert: Boolean(args.revert),
    })
    process.stdout.write(formatMigrateResult(result))
  },
})
