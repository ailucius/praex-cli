import fs from "fs/promises"
import { existsSync } from "fs"
import path from "path"
import { EOL } from "os"
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser"
import { Global } from "@opencode-ai/core/global"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { isGuestAuth, trustedGateway } from "@/plugin/praex-cloud"
import { Sandbox } from "@/tool/sandbox"
import { Fence } from "@/tool/fence"
import { cmd } from "./cmd"
import { UI } from "../ui"

export type DoctorCheckStatus = "ok" | "warn" | "fail"

export type DoctorCheck = {
  id: "version" | "config" | "auth" | "gateway" | "tools" | "sandbox" | "mcp"
  label: string
  status: DoctorCheckStatus
  summary: string
  details?: string[]
  hint?: string
  data?: Record<string, unknown>
}

export type DoctorReport = {
  version: string
  installPath: string
  ok: boolean
  checks: DoctorCheck[]
}

export type GatewayCheckResult =
  | { reachable: true; url: string; status: number; rttMs: number; modelCount?: number }
  | { reachable: false; url: string; rttMs: number; status?: number; timedOut?: boolean; error?: string }

export type DoctorOptions = {
  cwd?: string
  configDir?: string
  dataDir?: string
  binDir?: string
  env?: Record<string, string | undefined>
  execPath?: string
  version?: string
  which?: (name: string) => string | null
  fetch?: typeof fetch
  checkGateway?: (url: string, timeoutMs: number) => Promise<GatewayCheckResult>
  gatewayUrl?: string
  timeoutMs?: number
}

const GLOBAL_CONFIG_FILES = ["config.json", "opencode.json", "opencode.jsonc", "praex.json", "praex.jsonc"] as const
const PROJECT_CONFIG_FILES = ["opencode.json", "opencode.jsonc", "praex.json", "praex.jsonc"] as const
const LEGACY_CONFIG_BASENAMES = new Set(["opencode.json", "opencode.jsonc"])

const ENV_PROVIDER_KEYS: ReadonlyArray<[RegExp, string]> = [
  [/^ANTHROPIC_API_KEY$/, "anthropic"],
  [/^OPENAI_API_KEY$/, "openai"],
  [/^(GEMINI|GOOGLE_GENERATIVE_AI|GOOGLE)_API_KEY$/, "google"],
  [/^OPENROUTER_API_KEY$/, "openrouter"],
  [/^GROQ_API_KEY$/, "groq"],
  [/^XAI_API_KEY$/, "xai"],
  [/^DEEPSEEK_API_KEY$/, "deepseek"],
  [/^MISTRAL_API_KEY$/, "mistral"],
  [/^(TOGETHER|TOGETHER_AI)_API_KEY$/, "together"],
  [/^FIREWORKS_API_KEY$/, "fireworks"],
  [/^CEREBRAS_API_KEY$/, "cerebras"],
  [/^MOONSHOT_API_KEY$/, "moonshot"],
  [/^(ZHIPU|ZAI)_API_KEY$/, "zhipu"],
  [/^DASHSCOPE_API_KEY$/, "dashscope"],
  [/^(AZURE|AZURE_OPENAI)_API_KEY$/, "azure"],
  [/^(HF|HUGGINGFACE)_API_KEY$/, "huggingface"],
  [/^PERPLEXITY_API_KEY$/, "perplexity"],
  [/^COHERE_API_KEY$/, "cohere"],
  [/^NVIDIA_API_KEY$/, "nvidia"],
  [/^VENICE_API_KEY$/, "venice"],
  [/^BASETEN_API_KEY$/, "baseten"],
  [/^CHUTES_API_KEY$/, "chutes"],
  [/^SAMBANOVA_API_KEY$/, "sambanova"],
  [/^DEEPINFRA_API_KEY$/, "deepinfra"],
  [/^NEBIUS_API_KEY$/, "nebius"],
  [/^MINIMAX_API_KEY$/, "minimax"],
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function findGitRoot(startDir: string): string | undefined {
  let current = path.resolve(startDir)
  for (let depth = 0; depth < 64; depth++) {
    if (existsSync(path.join(current, ".git"))) return current
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
  return undefined
}

function projectDirectories(cwd: string): string[] {
  const resolved = path.resolve(cwd)
  const root = findGitRoot(resolved)
  if (!root) return [resolved]
  const chain: string[] = []
  let current = resolved
  for (let depth = 0; depth < 64; depth++) {
    chain.push(current)
    if (current === root) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return chain.toReversed()
}

function discoverConfigFiles(cwd: string, configDir: string, env: Record<string, string | undefined>): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  const add = (filepath: string) => {
    const resolved = path.resolve(filepath)
    if (seen.has(resolved)) return
    if (!existsSync(resolved)) return
    seen.add(resolved)
    candidates.push(resolved)
  }

  for (const name of GLOBAL_CONFIG_FILES) {
    add(path.join(configDir, name))
  }

  const customFile = env.PRAEX_CONFIG ?? env.OPENCODE_CONFIG
  if (customFile) add(customFile)

  const customDir = env.PRAEX_CONFIG_DIR ?? env.OPENCODE_CONFIG_DIR
  if (customDir) {
    for (const name of PROJECT_CONFIG_FILES) add(path.join(customDir, name))
  }

  const disableProject = env.PRAEX_DISABLE_PROJECT_CONFIG === "1" || env.OPENCODE_DISABLE_PROJECT_CONFIG === "1"
  if (!disableProject) {
    for (const dir of projectDirectories(cwd)) {
      for (const name of PROJECT_CONFIG_FILES) add(path.join(dir, name))
      for (const sub of [".opencode", ".praex"]) {
        for (const name of PROJECT_CONFIG_FILES) add(path.join(dir, sub, name))
      }
    }
  }

  return candidates
}

async function readAuthEntries(
  dataDir: string,
  env: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  const envAuth = env.PRAEX_AUTH_CONTENT ?? env.OPENCODE_AUTH_CONTENT
  if (envAuth) {
    try {
      const parsed = JSON.parse(envAuth)
      return isRecord(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
  try {
    const raw = await fs.readFile(path.join(dataDir, "auth.json"), "utf8")
    const parsed = JSON.parse(raw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

async function defaultGatewayCheck(
  url: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<GatewayCheckResult> {
  const start = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
    const rttMs = Math.max(0, Math.round(performance.now() - start))
    if (!res.ok) {
      return { reachable: false, url, status: res.status, rttMs }
    }
    let modelCount: number | undefined
    try {
      const body = (await res.json()) as { data?: unknown }
      if (Array.isArray(body?.data)) modelCount = body.data.length
    } catch {}
    return { reachable: true, url, status: res.status, rttMs, modelCount }
  } catch (err) {
    const rttMs = Math.max(0, Math.round(performance.now() - start))
    const timedOut = controller.signal.aborted || (err instanceof Error && err.name === "AbortError")
    const message = err instanceof Error ? err.message : String(err)
    return { reachable: false, url, rttMs, timedOut, error: message }
  } finally {
    clearTimeout(timer)
  }
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const cwd = opts.cwd ?? process.cwd()
  const configDir = opts.configDir ?? Global.Path.config
  const dataDir = opts.dataDir ?? Global.Path.data
  const binDir = opts.binDir ?? Global.Path.bin
  const env = opts.env ?? process.env
  const version = opts.version ?? InstallationVersion
  const installPath = opts.execPath ?? process.execPath
  const which = opts.which ?? ((name: string) => Bun.which(name))
  const fetchFn = opts.fetch ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? 3000

  const checks: DoctorCheck[] = []

  // 1. CLI version & install path
  const versionDisplay = version === "local" || version.startsWith("v") ? version : `v${version}`
  checks.push({
    id: "version",
    label: "CLI",
    status: "ok",
    summary: `${versionDisplay} (${installPath})`,
    data: { version, installPath },
  })

  // 2. Config files loaded (flagging legacy opencode.json / opencode.jsonc)
  const files = discoverConfigFiles(cwd, configDir, env)
  const legacyFiles: string[] = []
  const invalidFiles: { file: string; error: string }[] = []
  const mergedMcp: Record<string, Record<string, unknown>> = {}
  const configProviders = new Set<string>()
  let configSandbox: boolean | "auto" | undefined

  for (const file of files) {
    if (LEGACY_CONFIG_BASENAMES.has(path.basename(file))) {
      legacyFiles.push(file)
    }
    const text = await fs.readFile(file, "utf8").catch(() => undefined)
    if (text === undefined) continue
    const errors: ParseError[] = []
    const parsed = parseJsonc(text, errors, { allowTrailingComma: true })
    if (errors.length > 0) {
      invalidFiles.push({ file, error: printParseErrorCode(errors[0].error) })
      continue
    }
    if (!isRecord(parsed)) continue
    if (isRecord(parsed.mcp)) {
      for (const [name, entry] of Object.entries(parsed.mcp)) {
        if (isRecord(entry) && typeof entry.type === "string") {
          mergedMcp[name] = entry
        }
      }
    }
    if (isRecord(parsed.provider)) {
      for (const providerID of Object.keys(parsed.provider)) {
        if (providerID !== "praex-cloud") configProviders.add(providerID)
      }
    }
    if (typeof parsed.sandbox === "boolean" || parsed.sandbox === "auto") {
      configSandbox = parsed.sandbox
    }
  }

  const configDetails = files.map((file) => {
    const broken = invalidFiles.find((item) => item.file === file)
    if (broken) return `${file} (parse error: ${broken.error})`
    if (LEGACY_CONFIG_BASENAMES.has(path.basename(file))) return `${file} (legacy: rename to praex.json)`
    return file
  })

  if (invalidFiles.length > 0) {
    checks.push({
      id: "config",
      label: "Config",
      status: "fail",
      summary: `${invalidFiles.length} config ${invalidFiles.length === 1 ? "file has" : "files have"} invalid JSON`,
      details: configDetails,
      hint: "Fix the syntax error in the config file(s) listed above.",
      data: { files, legacyFiles, invalidFiles },
    })
  } else if (legacyFiles.length > 0) {
    checks.push({
      id: "config",
      label: "Config",
      status: "warn",
      summary: `${files.length} ${files.length === 1 ? "file" : "files"} loaded (${legacyFiles.length} legacy opencode config)`,
      details: configDetails,
      hint: "Rename legacy opencode.json or opencode.jsonc to praex.json.",
      data: { files, legacyFiles, invalidFiles },
    })
  } else if (files.length === 0) {
    checks.push({
      id: "config",
      label: "Config",
      status: "ok",
      summary: "Using built-in defaults (no config files found)",
      data: { files, legacyFiles, invalidFiles },
    })
  } else {
    checks.push({
      id: "config",
      label: "Config",
      status: "ok",
      summary: `${files.length} ${files.length === 1 ? "file" : "files"} loaded`,
      details: configDetails,
      data: { files, legacyFiles, invalidFiles },
    })
  }

  // 3. Auth state (Praex Cloud signed in / guest / BYOK providers)
  const authEntries = await readAuthEntries(dataDir, env)
  const praexEntry = authEntries["praex-cloud"]
  let praexState: "signed_in" | "guest" | "api_key" | "signed_out" = "signed_out"
  if (isRecord(praexEntry)) {
    if (praexEntry.type === "oauth" && typeof praexEntry.refresh === "string" && praexEntry.refresh.length > 0) {
      praexState = isGuestAuth(praexEntry) ? "guest" : "signed_in"
    } else if (praexEntry.type === "api" && typeof praexEntry.key === "string" && praexEntry.key.length > 0) {
      praexState = "api_key"
    }
  }

  const byokSet = new Set<string>(configProviders)
  for (const key of Object.keys(authEntries)) {
    if (key !== "praex-cloud") byokSet.add(key)
  }
  for (const [envKey, envVal] of Object.entries(env)) {
    if (!envVal) continue
    for (const [pattern, provider] of ENV_PROVIDER_KEYS) {
      if (pattern.test(envKey)) {
        byokSet.add(provider)
        break
      }
    }
  }
  const byokProviders = [...byokSet].sort()
  const byokText =
    byokProviders.length > 0
      ? `${byokProviders.length} BYOK ${byokProviders.length === 1 ? "provider" : "providers"} (${byokProviders.join(", ")})`
      : ""

  if (praexState === "signed_in") {
    checks.push({
      id: "auth",
      label: "Auth",
      status: "ok",
      summary: byokText ? `Signed in to Praex Cloud; ${byokText}` : "Signed in to Praex Cloud",
      data: { praexCloud: praexState, byokProviders },
    })
  } else if (praexState === "api_key") {
    checks.push({
      id: "auth",
      label: "Auth",
      status: "ok",
      summary: byokText ? `Praex Cloud API key configured; ${byokText}` : "Praex Cloud API key configured",
      data: { praexCloud: praexState, byokProviders },
    })
  } else if (praexState === "guest") {
    checks.push({
      id: "auth",
      label: "Auth",
      status: "ok",
      summary: byokText ? `Praex Cloud guest trial; ${byokText}` : "Praex Cloud guest trial",
      hint: "Run praex login to sign in with your Google account.",
      data: { praexCloud: praexState, byokProviders },
    })
  } else if (byokProviders.length > 0) {
    checks.push({
      id: "auth",
      label: "Auth",
      status: "ok",
      summary: `${byokText} (Praex Cloud not signed in)`,
      data: { praexCloud: praexState, byokProviders },
    })
  } else {
    checks.push({
      id: "auth",
      label: "Auth",
      status: "warn",
      summary: "Not signed in and no BYOK providers configured",
      hint: "Run praex login for Praex Cloud, or set a provider API key.",
      data: { praexCloud: praexState, byokProviders },
    })
  }

  // 4. Gateway health & RTT
  const offlineRaw = env.PRAEX_OFFLINE?.trim().toLowerCase()
  const offline = offlineRaw === "1" || offlineRaw === "true"
  if (offline) {
    checks.push({
      id: "gateway",
      label: "Gateway",
      status: "ok",
      summary: "Skipped (PRAEX_OFFLINE=1)",
      data: { skipped: true, reason: "PRAEX_OFFLINE" },
    })
  } else {
    const base = opts.gatewayUrl ?? (await trustedGateway({ env, configDir })).baseURL
    const modelsUrl = `${base.replace(/\/+$/, "")}/models`
    const res = opts.checkGateway
      ? await opts.checkGateway(modelsUrl, timeoutMs)
      : await defaultGatewayCheck(modelsUrl, timeoutMs, fetchFn)
    if (res.reachable) {
      const modelsNote = res.modelCount !== undefined ? `, ${res.modelCount} models` : ""
      checks.push({
        id: "gateway",
        label: "Gateway",
        status: "ok",
        summary: `Reachable in ${res.rttMs}ms${modelsNote} (${modelsUrl})`,
        data: { ...res },
      })
    } else if (res.status !== undefined) {
      checks.push({
        id: "gateway",
        label: "Gateway",
        status: "warn",
        summary: `HTTP ${res.status} in ${res.rttMs}ms (${modelsUrl})`,
        hint: "Check gateway status or your PRAEX_GATEWAY_URL setting.",
        data: { ...res },
      })
    } else {
      checks.push({
        id: "gateway",
        label: "Gateway",
        status: "warn",
        summary: res.timedOut
          ? `Timed out after ${timeoutMs}ms (${modelsUrl})`
          : `Unreachable (${res.error || "network error"})`,
        hint: "Check network connectivity or set PRAEX_OFFLINE=1 when working offline.",
        data: { ...res },
      })
    }
  }

  // 5. Local tools (git, rg / ripgrep)
  const gitPath = which("git") || null
  const bundledRg = path.join(binDir, process.platform === "win32" ? "rg.exe" : "rg")
  const rgPath = which("rg") || (existsSync(bundledRg) ? bundledRg : null)
  const toolDetails = [`git: ${gitPath ?? "not found"}`, `rg: ${rgPath ?? "not found"}`]
  if (gitPath && rgPath) {
    checks.push({
      id: "tools",
      label: "Tools",
      status: "ok",
      summary: "git and rg available",
      details: toolDetails,
      data: { git: gitPath, rg: rgPath },
    })
  } else {
    const missing = [!gitPath ? "git" : null, !rgPath ? "rg (ripgrep)" : null].filter((x): x is string => x !== null)
    const found = [gitPath ? "git" : null, rgPath ? "rg" : null].filter((x): x is string => x !== null)
    const summary =
      found.length > 0 ? `${found.join(", ")} available; missing ${missing.join(", ")}` : `Missing ${missing.join(", ")}`
    checks.push({
      id: "tools",
      label: "Tools",
      status: "warn",
      summary,
      details: toolDetails,
      hint: `Install ${missing.join(" and ")} for full repository search and version control support.`,
      data: { git: gitPath, rg: rgPath },
    })
  }

  // 6. OS shell sandbox availability (info/pass line)
  const sandboxDetection = Sandbox.detectSandbox({ which })
  const sandboxMode = Sandbox.sandboxMode({ configSandbox, env })
  const sandboxEnabled = sandboxMode !== "off"
  const sandboxState =
    sandboxMode === "off"
      ? "; opt-in via sandbox: true or PRAEX_SANDBOX=1"
      : sandboxMode === "files"
        ? "; enabled"
        : Fence.ready()
          ? "; enabled, sandboxed commands run without asking"
          : "; enabled, but this system cannot cut off the network, so commands still ask"
  const sandboxSummary = sandboxDetection.available
    ? `${sandboxDetection.runtime} available (${sandboxDetection.path})${sandboxState}`
    : `Not installed (${sandboxDetection.reason ?? "unavailable"}); shell commands run directly`
  checks.push({
    id: "sandbox",
    label: "Sandbox",
    status: "ok",
    summary: sandboxSummary,
    data: {
      runtime: sandboxDetection.runtime,
      available: sandboxDetection.available,
      path: sandboxDetection.path,
      enabled: sandboxEnabled,
    },
  })

  // 7. Configured MCP servers count
  const mcpNames = Object.keys(mergedMcp).sort()
  const disabledCount = mcpNames.filter((name) => mergedMcp[name]?.enabled === false).length
  const enabledCount = mcpNames.length - disabledCount
  const mcpSummary =
    mcpNames.length === 0
      ? "0 MCP servers configured"
      : `${mcpNames.length} MCP ${mcpNames.length === 1 ? "server" : "servers"} configured${disabledCount > 0 ? ` (${disabledCount} disabled)` : ""}`

  checks.push({
    id: "mcp",
    label: "MCP",
    status: "ok",
    summary: mcpSummary,
    details: mcpNames.length > 0 ? mcpNames : undefined,
    data: { count: mcpNames.length, enabledCount, disabledCount, names: mcpNames },
  })

  return {
    version,
    installPath,
    ok: checks.every((check) => check.status !== "fail"),
    checks,
  }
}

export function formatDoctorReport(report: DoctorReport, color = false): string {
  const c = (code: string, text: string) => (color ? `${code}${text}${UI.Style.TEXT_NORMAL}` : text)
  const lines: string[] = [c(UI.Style.TEXT_NORMAL_BOLD, "Praex Doctor"), ""]
  const labelWidth = Math.max(...report.checks.map((item) => item.label.length)) + 1

  for (const check of report.checks) {
    const mark =
      check.status === "ok"
        ? c(UI.Style.TEXT_SUCCESS_BOLD, "✓")
        : check.status === "warn"
          ? c(UI.Style.TEXT_WARNING_BOLD, "!")
          : c(UI.Style.TEXT_DANGER_BOLD, "✗")
    lines.push(`${mark} ${check.label.padEnd(labelWidth)} ${check.summary}`)
    if (check.details) {
      for (const detail of check.details) {
        lines.push(`  ${"".padEnd(labelWidth)} ${c(UI.Style.TEXT_DIM, detail)}`)
      }
    }
    if (check.hint) {
      lines.push(`  ${"".padEnd(labelWidth)} ${c(UI.Style.TEXT_WARNING, check.hint)}`)
    }
  }

  const warns = report.checks.filter((item) => item.status === "warn").length
  const fails = report.checks.filter((item) => item.status === "fail").length
  lines.push("")
  if (fails > 0) {
    lines.push(c(UI.Style.TEXT_DANGER_BOLD, `${fails} check${fails === 1 ? "" : "s"} failed.`))
  } else if (warns > 0) {
    lines.push(c(UI.Style.TEXT_WARNING, `All core checks passed with ${warns} warning${warns === 1 ? "" : "s"}.`))
  } else {
    lines.push(c(UI.Style.TEXT_SUCCESS, "All checks passed."))
  }

  return lines.join(EOL) + EOL
}

export const DoctorCommand = cmd({
  command: "doctor",
  describe: "check installation, config, auth and gateway health",
  builder: (yargs) =>
    yargs.option("json", {
      describe: "output diagnostics as JSON",
      type: "boolean",
      default: false,
    }),
  handler: async (args) => {
    const report = await runDoctor()
    if (args.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + EOL)
    } else {
      const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR
      process.stdout.write(formatDoctorReport(report, color))
    }
    if (!report.ok) process.exitCode = 1
  },
})
