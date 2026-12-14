import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { applyEdits, modify, parse as parseJsonc, type ParseError } from "jsonc-parser"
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

async function writePrivateFile(filePath: string, content: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, content, { mode: 0o600 })
  if (process.platform !== "win32") {
    await fs.chmod(filePath, 0o600)
  }
}

function resolveConfigFile(configDir: string): string {
  const jsonc = path.join(configDir, "praex.jsonc")
  if (existsSync(jsonc)) return jsonc
  return path.join(configDir, "praex.json")
}

function patchJsoncConfig(
  rawText: string,
  updates: {
    addSchema?: string
    addedMcp: Record<string, Record<string, unknown>>
    instructions?: string[]
  },
): string {
  const formattingOptions = { insertSpaces: true, tabSize: 2 }
  let text = rawText
  const setPath = (jsonPath: (string | number)[], value: unknown) => {
    const edits = modify(text, jsonPath, value, { formattingOptions })
    text = applyEdits(text, edits)
  }
  if (updates.addSchema) setPath(["$schema"], updates.addSchema)
  for (const [name, entry] of Object.entries(updates.addedMcp)) {
    setPath(["mcp", name], entry)
  }
  if (updates.instructions) {
    setPath(["instructions"], updates.instructions)
  }
  return text.endsWith("\n") ? text : text + "\n"
}

async function readJsonFile(
  filePath: string,
): Promise<{ ok: true; data: Record<string, unknown>; raw: string } | { ok: false; missing?: boolean; error?: string }> {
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
  return { ok: true, data: parsed, raw }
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

const BACKUP_DIR_RE = /^migrate-(\d{8}T\d{6}-\d{3})(?:-(\d+))?$/

async function findLatestBackupDir(backupsRoot: string): Promise<string | undefined> {
  const entries = await fs.readdir(backupsRoot, { withFileTypes: true }).catch(() => [])
  const candidates: Array<{ full: string; name: string; ts?: string; seq: number; mtimeMs: number }> = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("migrate-")) continue
    const full = path.join(backupsRoot, entry.name)
    const manifestPath = path.join(full, "manifest.json")
    if (!existsSync(manifestPath)) continue
    const st = await fs.stat(manifestPath).catch(() => undefined)
    const match = BACKUP_DIR_RE.exec(entry.name)
    candidates.push({
      full,
      name: entry.name,
      ts: match?.[1],
      seq: match?.[2] ? Number.parseInt(match[2], 10) : 0,
      mtimeMs: st?.mtimeMs ?? 0,
    })
  }
  candidates.sort((a, b) => {
    if (a.ts && b.ts) {
      const tsCmp = b.ts.localeCompare(a.ts)
      if (tsCmp !== 0) return tsCmp
      if (b.seq !== a.seq) return b.seq - a.seq
    }
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs
    return b.name.localeCompare(a.name, undefined, { numeric: true })
  })
  return candidates[0]?.full
}

export async function revertMigration(opts: Pick<MigrateOptions, "configDir"> = {}): Promise<MigrateResult> {
  const configDir = opts.configDir ?? Global.Path.config
  const configFile = resolveConfigFile(configDir)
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
      await writePrivateFile(record.target, content)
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
  const configFile = resolveConfigFile(configDir)
  const configName = path.basename(configFile)
  const now = (opts.now ?? (() => new Date()))()

  const detectedSources: Array<"claude" | "codex"> = []
  const changes: string[] = []
  const skipped: string[] = []
  const warnings: string[] = []
  const importedMcp: string[] = []
  const importedInstructions: string[] = []

  // Load existing Praex config if present (preserving all existing user settings and JSONC comments)
  let existingConfig: Record<string, unknown> = {}
  let existingConfigRaw: string | undefined
  const existingRead = await readJsonFile(configFile)
  if (existingRead.ok) {
    existingConfig = existingRead.data
    existingConfigRaw = existingRead.raw
  } else if (!existingRead.missing && existingRead.error) {
    throw new Error(`Existing ${configFile} is invalid JSON: ${existingRead.error}`)
  }

  const mergedConfig: Record<string, unknown> = structuredClone(existingConfig)
  const addedSchema = !mergedConfig.$schema ? "https://praex.ai/config.json" : undefined
  if (addedSchema) mergedConfig.$schema = addedSchema

  const existingMcp: Record<string, unknown> = isRecord(mergedConfig.mcp) ? { ...mergedConfig.mcp } : {}
  const addedMcp: Record<string, Record<string, unknown>> = {}
  const existingInstructions: string[] = Array.isArray(mergedConfig.instructions)
    ? mergedConfig.instructions.filter((item): item is string => typeof item === "string")
    : []
  const initialInstructionsCount = existingInstructions.length

  const pendingInstructionFiles: Array<{ target: string; content: string; label: string }> = []

  const addMcpServer = (origin: string, name: string, rawEntry: unknown) => {
    const converted = convertMcpEntry(rawEntry)
    if (!converted) {
      skipped.push(`${origin} MCP server "${name}" (unsupported or incomplete format)`)
      return
    }
    if (name in existingMcp) {
      skipped.push(`mcp.${name} (already configured in ${configName})`)
      return
    }
    existingMcp[name] = converted
    addedMcp[name] = converted
    importedMcp.push(name)
    const redactedNote = hasSensitiveEnvOrHeaders(converted) ? " (credentials preserved privately, values omitted from log)" : ""
    changes.push(`Import MCP server "${name}" from ${origin} (${String(converted.type)})${redactedNote}`)
  }

  const queueInstructionFile = async (sourceLabel: string, sourcePath: string, targetPath: string, content: string) => {
    const priorContent = await fs.readFile(targetPath, "utf8").catch(() => undefined)
    const alreadyRegistered = existingInstructions.includes(targetPath)
    const contentUnchanged = priorContent === content
    if (contentUnchanged && alreadyRegistered) {
      skipped.push(`${sourceLabel} instructions (${targetPath} already up to date)`)
      return
    }
    if (!contentUnchanged) {
      pendingInstructionFiles.push({
        target: targetPath,
        content,
        label: sourcePath,
      })
    }
    if (!alreadyRegistered) {
      existingInstructions.push(targetPath)
    }
    importedInstructions.push(targetPath)
    changes.push(`Import ${sourceLabel} instructions from ${sourcePath} to ${targetPath}`)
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
        const envKeys = Object.keys(claudeSettings.data.env)
        const secretKeys = envKeys.filter((k) => SECRET_KEY_RE.test(k))
        const nonSecretKeys = envKeys.filter((k) => !SECRET_KEY_RE.test(k))
        if (secretKeys.length > 0) {
          skipped.push(
            `Claude settings env (${secretKeys.length} secret environment variable${secretKeys.length === 1 ? "" : "s"} not copied into ${configName})`,
          )
        }
        if (nonSecretKeys.length > 0) {
          skipped.push(`Claude settings env keys not imported: ${nonSecretKeys.toSorted().join(", ")}`)
        }
      }
      const unsupportedKeys = Object.keys(claudeSettings.data)
        .filter((k) => k !== "mcpServers" && k !== "env")
        .toSorted()
      if (unsupportedKeys.length > 0) {
        skipped.push(`Claude settings keys not imported: ${unsupportedKeys.join(", ")}`)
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
      await queueInstructionFile("Claude", claudeMdPath, targetPath, claudeMd)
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
          await queueInstructionFile("Codex", resolved, targetPath, text)
        }
      }
    } else if (!codexConfig.missing && codexConfig.error) {
      warnings.push(codexConfig.error)
    }
  }

  const instructionsConfigChanged = existingInstructions.length !== initialInstructionsCount
  const configChanged = importedMcp.length > 0 || instructionsConfigChanged

  if (detectedSources.length === 0 || (!configChanged && pendingInstructionFiles.length === 0)) {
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

  const targetsToWrite: Array<{ target: string; content: string; backupName: string }> = []
  if (configChanged) {
    const serializedConfig =
      configFile.endsWith(".jsonc") && existingConfigRaw !== undefined
        ? patchJsoncConfig(existingConfigRaw, {
            addSchema: addedSchema,
            addedMcp,
            ...(instructionsConfigChanged ? { instructions: existingInstructions } : {}),
          })
        : JSON.stringify(mergedConfig, null, 2) + "\n"
    targetsToWrite.push({
      target: configFile,
      content: serializedConfig,
      backupName: configName,
    })
  }
  for (const [idx, item] of pendingInstructionFiles.entries()) {
    targetsToWrite.push({
      target: item.target,
      content: item.content,
      backupName: `instruction-${idx}-${path.basename(item.target)}`,
    })
  }

  for (const item of targetsToWrite) {
    const existed = existsSync(item.target)
    if (existed) {
      const prior = await fs.readFile(item.target)
      await writePrivateFile(path.join(backupDir, item.backupName), prior)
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
  await writePrivateFile(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n")

  // Write imported files and updated Praex config with strict 0o600 permissions
  for (const item of targetsToWrite) {
    await writePrivateFile(item.target, item.content)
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
