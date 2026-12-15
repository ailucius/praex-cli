import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { realExec, type Exec } from "../schedule/backend"
import { xml } from "../schedule/backend/xml"
import { readRuns, SchedulePaths, XDG_NAMES, type Schedule } from "../schedule/store"
import { summarizeTodayUsage } from "./budget"
import {
  pollImapBridge,
  pollSlackBridge,
  pollTelegramBridge,
  type BridgeDeps,
  type BridgePollState,
} from "./bridges"
import {
  defaultPulseConfig,
  loadDaemonStatus,
  loadPulseConfig,
  PulseError,
  PulsePaths,
  saveDaemonStatus,
  type PulseConfig,
  type PulseDaemonStatus,
} from "./store"
import { checkTriggers, type PulseRunDeps, type TriggerExec } from "./triggers"

export const PULSE_SYSTEMD_UNIT = "praex-pulse.service"
export const PULSE_LAUNCHD_LABEL = "ai.praex.pulse"
export const PULSE_WINDOWS_TASK = "\\Praex\\PulseDaemon"

export type DaemonServiceOpts = {
  platform?: NodeJS.Platform
  home?: string
  exec?: Exec
  uid?: number
  logs?: string
  tmp?: string
  bin?: string
  pathEnv?: string
  xdg?: Schedule["xdg"]
}

export type PulseDaemonInspection = {
  running: boolean
  installed: boolean
  stale: boolean
  status: PulseDaemonStatus | null
}

const isCompiled = () => Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN")

export function pickDaemonBin(
  execPath: string,
  which: string | null | undefined,
  realpath: (p: string) => string = fs.realpathSync,
): string {
  if (!which) return execPath
  try {
    return realpath(which) === realpath(execPath) ? which : execPath
  } catch {
    return execPath
  }
}

export function resolveDaemonBin(): string | undefined {
  if (!isCompiled()) return undefined
  return pickDaemonBin(process.execPath, Bun.which("praex"))
}

export function pinnedPulseXdg(env: Record<string, string | undefined> = process.env): Schedule["xdg"] {
  const out: NonNullable<Schedule["xdg"]> = {}
  for (const k of XDG_NAMES) {
    const v = env[k]
    if (v && path.isAbsolute(v) && !/[\x00-\x1f]/.test(v)) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

// systemd quoting matching schedule/backend/systemd.ts
const systemdQuote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`
const systemdExecQuote = (s: string) => systemdQuote(s).replace(/\$/g, () => "$$")

export function renderPulseSystemdUnit(opts: {
  bin: string
  pathEnv: string
  xdg?: Schedule["xdg"]
}): string {
  return [
    "[Unit]",
    "Description=Praex Pulse background daemon",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${systemdExecQuote(opts.bin)} pulse daemon run`,
    "Restart=on-failure",
    "RestartSec=5",
    `Environment=${systemdQuote(`PATH=${opts.pathEnv}`)}`,
    ...XDG_NAMES.flatMap((k) => (opts.xdg?.[k] ? [`Environment=${systemdQuote(`${k}=${opts.xdg[k]}`)}`] : [])),
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n")
}

export function renderPulseLaunchdPlist(opts: {
  bin: string
  pathEnv: string
  logPath: string
  xdg?: Schedule["xdg"]
}): string {
  const str = (v: string) => `<string>${xml(v)}</string>`
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  ${str(PULSE_LAUNCHD_LABEL)}`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...[opts.bin, "pulse", "daemon", "run"].map((a) => `    ${str(a)}`),
    `  </array>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    `    <key>PATH</key>`,
    `    ${str(opts.pathEnv)}`,
    ...XDG_NAMES.flatMap((k) => (opts.xdg?.[k] ? [`    <key>${k}</key>`, `    ${str(opts.xdg[k])}`] : [])),
    `  </dict>`,
    `  <key>StandardOutPath</key>`,
    `  ${str(opts.logPath)}`,
    `  <key>StandardErrorPath</key>`,
    `  ${str(opts.logPath)}`,
    `</dict>`,
    `</plist>`,
    "",
  ].join("\n")
}

export function renderPulseTaskXml(opts: { bin: string }): string {
  return [
    `<?xml version="1.0" encoding="UTF-16"?>`,
    `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
    `  <Triggers>`,
    `    <LogonTrigger>`,
    `      <Enabled>true</Enabled>`,
    `    </LogonTrigger>`,
    `  </Triggers>`,
    `  <Principals>`,
    `    <Principal id="Author">`,
    `      <LogonType>InteractiveToken</LogonType>`,
    `      <RunLevel>LeastPrivilege</RunLevel>`,
    `    </Principal>`,
    `  </Principals>`,
    `  <Settings>`,
    `    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
    `    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`,
    `    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`,
    `    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`,
    `    <Enabled>true</Enabled>`,
    `  </Settings>`,
    `  <Actions Context="Author">`,
    `    <Exec>`,
    `      <Command>${xml(opts.bin)}</Command>`,
    `      <Arguments>${xml("pulse daemon run")}</Arguments>`,
    `    </Exec>`,
    `  </Actions>`,
    `</Task>`,
    "",
  ].join("\n")
}

const firstLine = (s: string) => s.split(/\r?\n/).find((l) => l.trim())?.trim() ?? ""

function mustExec(exec: Exec, cmd: string, args: string[]): void {
  const res = exec(cmd, args)
  if (res.code !== 0) {
    throw new PulseError(firstLine(res.stderr) || firstLine(res.stdout) || `${cmd} failed with code ${res.code}`)
  }
}

export function isPulseDaemonInstalled(opts: DaemonServiceOpts = {}): boolean {
  const platform = opts.platform ?? process.platform
  const home = opts.home ?? os.homedir()
  const exec = opts.exec ?? realExec

  if (platform === "linux") {
    return fs.existsSync(path.join(home, ".config", "systemd", "user", PULSE_SYSTEMD_UNIT))
  }
  if (platform === "darwin") {
    return fs.existsSync(path.join(home, "Library", "LaunchAgents", `${PULSE_LAUNCHD_LABEL}.plist`))
  }
  if (platform === "win32") {
    return exec("schtasks", ["/Query", "/TN", PULSE_WINDOWS_TASK]).code === 0
  }
  return false
}

export function installPulseDaemon(opts: DaemonServiceOpts = {}): { servicePath: string; hint?: string } {
  const platform = opts.platform ?? process.platform
  const home = opts.home ?? os.homedir()
  const exec = opts.exec ?? realExec
  const bin = opts.bin ?? resolveDaemonBin()
  if (!bin) {
    throw new PulseError(
      "Installing the Pulse background service needs the installed praex binary. Install praex, then run this again.",
    )
  }
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? ""
  const xdg = opts.xdg ?? pinnedPulseXdg()

  if (platform === "linux") {
    if (exec("systemctl", ["--user", "show-environment"]).code !== 0) {
      throw new PulseError("Pulse daemon installation needs systemd on Linux (systemctl --user is not available).")
    }
    const dir = path.join(home, ".config", "systemd", "user")
    const servicePath = path.join(dir, PULSE_SYSTEMD_UNIT)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(servicePath, renderPulseSystemdUnit({ bin, pathEnv, xdg }), "utf8")
    mustExec(exec, "systemctl", ["--user", "daemon-reload"])
    mustExec(exec, "systemctl", ["--user", "enable", "--now", PULSE_SYSTEMD_UNIT])

    const user = os.userInfo().username
    const linger = exec("loginctl", ["show-user", user, "-p", "Linger"])
    const hint =
      linger.code === 0 && /Linger=no/.test(linger.stdout)
        ? `Pulse daemon runs only while logged in. To keep it running after logout, run: loginctl enable-linger ${user}`
        : undefined
    return { servicePath, ...(hint ? { hint } : {}) }
  }

  if (platform === "darwin") {
    const dir = path.join(home, "Library", "LaunchAgents")
    const logs = opts.logs ?? PulsePaths.logs()
    const uid = opts.uid ?? process.getuid?.() ?? 0
    fs.mkdirSync(dir, { recursive: true })
    fs.mkdirSync(logs, { recursive: true })
    const servicePath = path.join(dir, `${PULSE_LAUNCHD_LABEL}.plist`)
    const logPath = path.join(logs, "daemon.log")
    fs.writeFileSync(servicePath, renderPulseLaunchdPlist({ bin, pathEnv, logPath, xdg }), "utf8")
    exec("launchctl", ["bootout", `gui/${uid}/${PULSE_LAUNCHD_LABEL}`])
    mustExec(exec, "launchctl", ["bootstrap", `gui/${uid}`, servicePath])
    return { servicePath }
  }

  if (platform === "win32") {
    const tmp = opts.tmp ?? os.tmpdir()
    fs.mkdirSync(tmp, { recursive: true })
    const xmlPath = path.join(tmp, `praex-pulse-daemon-${process.pid}-${Date.now()}.xml`)
    const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(renderPulseTaskXml({ bin }), "utf16le")])
    fs.writeFileSync(xmlPath, body)
    try {
      mustExec(exec, "schtasks", ["/Create", "/F", "/TN", PULSE_WINDOWS_TASK, "/XML", xmlPath])
    } finally {
      fs.rmSync(xmlPath, { force: true })
    }
    return { servicePath: PULSE_WINDOWS_TASK }
  }

  throw new PulseError(`Pulse daemon service installation is not supported on ${platform}.`)
}

export function uninstallPulseDaemon(opts: DaemonServiceOpts = {}): void {
  const platform = opts.platform ?? process.platform
  const home = opts.home ?? os.homedir()
  const exec = opts.exec ?? realExec

  if (platform === "linux") {
    const servicePath = path.join(home, ".config", "systemd", "user", PULSE_SYSTEMD_UNIT)
    exec("systemctl", ["--user", "disable", "--now", PULSE_SYSTEMD_UNIT])
    fs.rmSync(servicePath, { force: true })
    exec("systemctl", ["--user", "daemon-reload"])
    return
  }

  if (platform === "darwin") {
    const uid = opts.uid ?? process.getuid?.() ?? 0
    const servicePath = path.join(home, "Library", "LaunchAgents", `${PULSE_LAUNCHD_LABEL}.plist`)
    exec("launchctl", ["bootout", `gui/${uid}/${PULSE_LAUNCHD_LABEL}`])
    fs.rmSync(servicePath, { force: true })
    return
  }

  if (platform === "win32") {
    const res = exec("schtasks", ["/Delete", "/F", "/TN", PULSE_WINDOWS_TASK])
    if (res.code === 0 || /cannot find|does not exist/i.test(res.stderr + res.stdout)) return
    if (exec("schtasks", ["/Query", "/TN", PULSE_WINDOWS_TASK]).code !== 0) return
    throw new PulseError(firstLine(res.stderr) || firstLine(res.stdout) || "Failed to delete Windows Pulse task.")
  }

  throw new PulseError(`Pulse daemon service removal is not supported on ${platform}.`)
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function getPulseDaemonStatus(
  opts: DaemonServiceOpts & {
    statusFile?: string
    now?: () => number
    isAlive?: (pid: number) => boolean
  } = {},
): PulseDaemonInspection {
  const installed = isPulseDaemonInstalled(opts)
  const status = loadDaemonStatus(opts.statusFile ?? PulsePaths.daemonStatus())
  if (!status) {
    return { running: false, installed, stale: false, status: null }
  }
  const now = (opts.now ?? Date.now)()
  const alive = (opts.isAlive ?? defaultIsAlive)(status.pid)
  const maxAgeMs = Math.max(status.pollIntervalSec * 3, 90) * 1000
  const stale = now - status.lastTickAt > maxAgeMs
  return {
    running: alive && !stale,
    installed,
    stale: !alive || stale,
    status,
  }
}

function activeBridgeNames(cfg: PulseConfig): string[] {
  if (!cfg.daemon.remoteControl) return []
  const names: string[] = []
  if (cfg.bridges.telegram?.enabled) names.push("telegram")
  if (cfg.bridges.slack?.enabled) names.push("slack")
  if (cfg.bridges.imap?.enabled) names.push("imap")
  return names
}

export type RunDaemonOpts = {
  configFile?: string
  runsFile?: string
  statusFile?: string
  pollIntervalSec?: number
  maxTicks?: number
  signal?: AbortSignal
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  exec?: TriggerExec
  runDeps?: PulseRunDeps
  bridgeDeps?: BridgeDeps
  onError?: (err: unknown) => void
  installSignalHandlers?: boolean
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export async function runPulseDaemon(opts: RunDaemonOpts = {}): Promise<PulseDaemonStatus> {
  const configFile = opts.configFile ?? PulsePaths.config()
  const runsFile = opts.runsFile ?? SchedulePaths.runs()
  const statusFile = opts.statusFile ?? PulsePaths.daemonStatus()
  const nowFn = opts.now ?? Date.now
  const sleepFn = opts.sleep ?? defaultSleep
  const startedAt = nowFn()

  const controller = new AbortController()
  const onParentAbort = () => controller.abort()
  opts.signal?.addEventListener("abort", onParentAbort, { once: true })
  if (opts.signal?.aborted) controller.abort()

  const onSig = () => controller.abort()
  const attachSignals = opts.installSignalHandlers ?? opts.maxTicks === undefined
  if (attachSignals) {
    process.on("SIGTERM", onSig)
    process.on("SIGINT", onSig)
  }

  const bridgeState: BridgePollState = {}
  const lastBridgePoll: Record<string, number> = {}
  let ticks = 0
  let lastStatus: PulseDaemonStatus = {
    pid: process.pid,
    startedAt,
    lastTickAt: startedAt,
    pollIntervalSec: opts.pollIntervalSec ?? 30,
    activeTriggers: 0,
    activeBridges: [],
    todayRuns: 0,
    todayCostUsd: 0,
  }

  try {
    while (!controller.signal.aborted) {
      const tickTime = nowFn()
      let cfg: PulseConfig
      try {
        cfg = loadPulseConfig(configFile)
      } catch (err) {
        opts.onError?.(err)
        cfg = defaultPulseConfig()
      }

      const pollSec = opts.pollIntervalSec ?? cfg.daemon.pollIntervalSec ?? 30

      // 1. Evaluate triggers (error isolated).
      try {
        if (cfg.triggers.some((t) => t.enabled)) {
          await checkTriggers({
            configFile,
            exec: opts.exec,
            now: nowFn,
            runDeps: {
              ...opts.runDeps,
              runsFile,
            },
          })
        }
      } catch (err) {
        opts.onError?.(err)
      }

      // 2. Poll configured bridges when remoteControl is enabled (error isolated).
      if (cfg.daemon.remoteControl) {
        const bDeps: BridgeDeps = {
          ...opts.bridgeDeps,
          configFile,
          runsFile,
          daemonStatusFile: statusFile,
          now: nowFn,
          runDeps: opts.runDeps,
        }

        if (cfg.bridges.telegram?.enabled) {
          const intervalMs = cfg.bridges.telegram.pollIntervalSec * 1000
          if (tickTime - (lastBridgePoll.telegram ?? 0) >= intervalMs) {
            lastBridgePoll.telegram = tickTime
            try {
              await pollTelegramBridge(cfg.bridges.telegram, bridgeState, bDeps)
            } catch (err) {
              opts.onError?.(err)
            }
          }
        }

        if (cfg.bridges.slack?.enabled) {
          const intervalMs = cfg.bridges.slack.pollIntervalSec * 1000
          if (tickTime - (lastBridgePoll.slack ?? 0) >= intervalMs) {
            lastBridgePoll.slack = tickTime
            try {
              await pollSlackBridge(cfg.bridges.slack, bridgeState, bDeps)
            } catch (err) {
              opts.onError?.(err)
            }
          }
        }

        if (cfg.bridges.imap?.enabled) {
          const intervalMs = cfg.bridges.imap.pollIntervalSec * 1000
          if (tickTime - (lastBridgePoll.imap ?? 0) >= intervalMs) {
            lastBridgePoll.imap = tickTime
            try {
              await pollImapBridge(cfg.bridges.imap, bridgeState, bDeps)
            } catch (err) {
              opts.onError?.(err)
            }
          }
        }
      }

      // 3. Write daemon heartbeat status.
      let todayRuns = 0
      let todayCostUsd = 0
      try {
        const usage = summarizeTodayUsage(readRuns({ file: runsFile, limit: 1000 }), nowFn())
        todayRuns = usage.todayRuns
        todayCostUsd = usage.todayCostUsd
      } catch {}

      lastStatus = {
        pid: process.pid,
        startedAt,
        lastTickAt: nowFn(),
        pollIntervalSec: pollSec,
        activeTriggers: cfg.triggers.filter((t) => t.enabled).length,
        activeBridges: activeBridgeNames(cfg),
        todayRuns,
        todayCostUsd,
      }
      saveDaemonStatus(lastStatus, statusFile)

      ticks++
      if (opts.maxTicks !== undefined && ticks >= opts.maxTicks) break
      if (controller.signal.aborted) break

      await sleepFn(pollSec * 1000, controller.signal)
    }
  } finally {
    opts.signal?.removeEventListener("abort", onParentAbort)
    if (attachSignals) {
      process.off("SIGTERM", onSig)
      process.off("SIGINT", onSig)
    }
  }

  return lastStatus
}

export type DockerBundleResult = {
  dir: string
  files: string[]
}

/**
 * Generates a hardened Docker Compose bundle for self-hosted Praex Pulse,
 * including an optional $0 local Ollama profile for Velox IV GGUF models.
 */
export function generatePulseDockerBundle(
  outDir: string,
  opts: { image?: string; pollIntervalSec?: number } = {},
): DockerBundleResult {
  const image = opts.image ?? "ghcr.io/praex-ai/praex:latest"
  const pollIntervalSec = opts.pollIntervalSec ?? 30
  fs.mkdirSync(outDir, { recursive: true })

  const composeContent = [
    "services:",
    "  praex-pulse:",
    `    image: ${image}`,
    `    command: ["pulse", "daemon", "run", "--poll", "${pollIntervalSec}"]`,
    '    user: "${PUID:-1000}:${PGID:-1000}"',
    "    read_only: true",
    "    cap_drop:",
    "      - ALL",
    "    security_opt:",
    "      - no-new-privileges:true",
    "    tmpfs:",
    "      - /tmp:rw,noexec,nosuid,size=256m",
    "    env_file:",
    "      - .env",
    "    environment:",
    "      - HOME=/home/praex",
    "      - XDG_CONFIG_HOME=/home/praex/.config",
    "      - XDG_DATA_HOME=/home/praex/.local/share",
    "      - XDG_STATE_HOME=/home/praex/.local/state",
    "      - XDG_CACHE_HOME=/tmp/praex-cache",
    "    volumes:",
    "      - ./workspace:/workspace:rw",
    "      - ./config:/home/praex/.config/praex:rw",
    "      - ./data:/home/praex/.local/share/praex:rw",
    "    working_dir: /workspace",
    "    restart: unless-stopped",
    "    healthcheck:",
    '      test: ["CMD", "test", "-f", "/home/praex/.local/share/praex/pulse/daemon-status.json"]',
    "      interval: 30s",
    "      timeout: 5s",
    "      retries: 3",
    "      start_period: 15s",
    "",
    "  ollama:",
    "    image: ollama/ollama:latest",
    "    profiles:",
    '      - "local"',
    "    volumes:",
    "      - ollama-data:/root/.ollama",
    "    restart: unless-stopped",
    "    healthcheck:",
    '      test: ["CMD", "ollama", "list"]',
    "      interval: 30s",
    "      timeout: 10s",
    "      retries: 3",
    "",
    "volumes:",
    "  ollama-data:",
    "",
  ].join("\n")

  const envExampleContent = [
    "# Praex Pulse Docker environment variables",
    "# Copy this file to .env and fill in only the values you need.",
    "",
    "PUID=1000",
    "PGID=1000",
    "",
    "# Optional remote bridge secrets (referenced by name in config/pulse.json)",
    "PRAEX_TELEGRAM_BOT_TOKEN=",
    "PRAEX_SLACK_BOT_TOKEN=",
    "PRAEX_IMAP_PASSWORD=",
    "",
    "# Optional $0 local model backend (used with: docker compose --profile local up -d)",
    "OLLAMA_HOST=http://ollama:11434",
    "PRAEX_WATCHER_MODEL=ollama/velox-iv",
    "",
  ].join("\n")

  const readmeContent = [
    "# Praex Pulse Docker Bundle",
    "",
    "Run Praex Pulse in an isolated container with a non-root user, dropped Linux capabilities, and a read-only root filesystem.",
    "",
    "## Quick Start",
    "",
    "1. Copy `.env.example` to `.env` and populate any bridge tokens you want to enable.",
    "2. Create local directories for state and workspace:",
    "",
    "```bash",
    "mkdir -p workspace config data",
    "```",
    "",
    "3. Start the Pulse daemon:",
    "",
    "```bash",
    "docker compose up -d",
    "```",
    "",
    "## $0 Local Mode with Ollama and Velox IV GGUF",
    "",
    "Start both Praex Pulse and the local Ollama sidecar:",
    "",
    "```bash",
    "docker compose --profile local up -d",
    "```",
    "",
    "Load your Velox IV GGUF model into Ollama (or pull a local model) and set `dailyBudgetUsd: 0` with `defaultWatcherModel: \"ollama/velox-iv\"` in `config/pulse.json`.",
    "",
    "## Reviewing Changes",
    "",
    "All Pulse edits stay on local `praex/pulse/*` branches inside `./workspace`. Inspect and approve changes with:",
    "",
    "```bash",
    "praex pulse activity",
    "praex pulse diff <branch>",
    "praex pulse approve <branch>",
    "```",
    "",
  ].join("\n")

  const composePath = path.join(outDir, "docker-compose.yml")
  const envPath = path.join(outDir, ".env.example")
  const readmePath = path.join(outDir, "README.md")

  fs.writeFileSync(composePath, composeContent, "utf8")
  fs.writeFileSync(envPath, envExampleContent, "utf8")
  fs.writeFileSync(readmePath, readmeContent, "utf8")

  return {
    dir: outDir,
    files: [composePath, envPath, readmePath],
  }
}
