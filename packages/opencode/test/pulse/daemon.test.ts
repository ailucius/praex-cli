import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  generatePulseDockerBundle,
  getPulseDaemonStatus,
  installPulseDaemon,
  PULSE_LAUNCHD_LABEL,
  PULSE_SYSTEMD_UNIT,
  PULSE_WINDOWS_TASK,
  renderPulseLaunchdPlist,
  renderPulseSystemdUnit,
  renderPulseTaskXml,
  runPulseDaemon,
  uninstallPulseDaemon,
} from "../../src/pulse/daemon"
import { defaultPulseConfig, loadDaemonStatus, saveDaemonStatus, savePulseConfig } from "../../src/pulse/store"

const roots: string[] = []
const tmp = (prefix = "pulse-daemon-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("daemon status detection", () => {
  test("distinguishes missing, running, dead PID, and stale heartbeat", () => {
    const dir = tmp("pulse-status-")
    const statusFile = path.join(dir, "daemon-status.json")
    const home = tmp("pulse-home-")

    const empty = getPulseDaemonStatus({ platform: "linux", home, statusFile, now: () => 100_000 })
    expect(empty.running).toBe(false)
    expect(empty.installed).toBe(false)
    expect(empty.status).toBeNull()

    saveDaemonStatus(
      {
        pid: 4242,
        startedAt: 50_000,
        lastTickAt: 95_000,
        pollIntervalSec: 30,
        activeTriggers: 2,
        activeBridges: ["telegram"],
        todayRuns: 3,
        todayCostUsd: 0.12,
      },
      statusFile,
    )

    const live = getPulseDaemonStatus({
      platform: "linux",
      home,
      statusFile,
      now: () => 100_000,
      isAlive: (pid) => pid === 4242,
    })
    expect(live.running).toBe(true)
    expect(live.stale).toBe(false)
    expect(live.status?.activeTriggers).toBe(2)

    const dead = getPulseDaemonStatus({
      platform: "linux",
      home,
      statusFile,
      now: () => 100_000,
      isAlive: () => false,
    })
    expect(dead.running).toBe(false)
    expect(dead.stale).toBe(true)

    const staleHeartbeat = getPulseDaemonStatus({
      platform: "linux",
      home,
      statusFile,
      now: () => 300_000,
      isAlive: () => true,
    })
    expect(staleHeartbeat.running).toBe(false)
    expect(staleHeartbeat.stale).toBe(true)
  })
})

describe("OS service rendering, installation, and removal", () => {
  test("renders escaped systemd unit, launchd plist, and Windows task XML", () => {
    const unit = renderPulseSystemdUnit({
      bin: "/opt/bin/$praex%1",
      pathEnv: "/usr/bin:/opt/bin/$tools",
      xdg: { XDG_CONFIG_HOME: "/home/u/.config" },
    })
    expect(unit).toContain('ExecStart="/opt/bin/$$praex%%1" pulse daemon run')
    expect(unit).toContain('Environment="PATH=/usr/bin:/opt/bin/$tools"')
    expect(unit).toContain('Environment="XDG_CONFIG_HOME=/home/u/.config"')
    expect(unit).toContain("Restart=on-failure")

    const plist = renderPulseLaunchdPlist({
      bin: "/usr/local/bin/praex",
      pathEnv: "/usr/local/bin:/usr/bin",
      logPath: "/tmp/pulse & daemon.log",
      xdg: { XDG_DATA_HOME: "/data" },
    })
    expect(plist).toContain(`<string>${PULSE_LAUNCHD_LABEL}</string>`)
    expect(plist).toContain("<string>pulse</string>")
    expect(plist).toContain("<string>daemon</string>")
    expect(plist).toContain("<string>run</string>")
    expect(plist).toContain("&amp;")
    expect(plist).toContain("<key>KeepAlive</key>")

    const taskXml = renderPulseTaskXml({ bin: "C:\\Tools\\praex.exe" })
    expect(taskXml).toContain("<Command>C:\\Tools\\praex.exe</Command>")
    expect(taskXml).toContain("<Arguments>pulse daemon run</Arguments>")
  })

  test("linux install and uninstall write and remove praex-pulse.service", () => {
    const home = tmp("pulse-linux-")
    const calls: string[][] = []
    const exec = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      if (cmd === "loginctl") return { code: 0, stdout: "Linger=no\n", stderr: "" }
      return { code: 0, stdout: "", stderr: "" }
    }

    const res = installPulseDaemon({
      platform: "linux",
      home,
      bin: "/usr/local/bin/praex",
      pathEnv: "/usr/local/bin:/usr/bin",
      exec,
    })
    const expectedPath = path.join(home, ".config", "systemd", "user", PULSE_SYSTEMD_UNIT)
    expect(res.servicePath).toBe(expectedPath)
    expect(fs.existsSync(expectedPath)).toBe(true)
    expect(res.hint).toContain("loginctl enable-linger")

    uninstallPulseDaemon({ platform: "linux", home, exec })
    expect(fs.existsSync(expectedPath)).toBe(false)
    expect(calls.some((c) => c.includes("disable") && c.includes(PULSE_SYSTEMD_UNIT))).toBe(true)
  })

  test("darwin install and uninstall manage ai.praex.pulse.plist", () => {
    const home = tmp("pulse-mac-")
    const logs = tmp("pulse-mac-logs-")
    const calls: string[][] = []
    const exec = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      return { code: 0, stdout: "", stderr: "" }
    }

    const res = installPulseDaemon({
      platform: "darwin",
      home,
      logs,
      uid: 501,
      bin: "/opt/homebrew/bin/praex",
      pathEnv: "/opt/homebrew/bin:/usr/bin",
      exec,
    })
    const plistPath = path.join(home, "Library", "LaunchAgents", `${PULSE_LAUNCHD_LABEL}.plist`)
    expect(res.servicePath).toBe(plistPath)
    expect(fs.existsSync(plistPath)).toBe(true)
    expect(calls.some((c) => c[0] === "launchctl" && c[1] === "bootstrap")).toBe(true)

    uninstallPulseDaemon({ platform: "darwin", home, uid: 501, exec })
    expect(fs.existsSync(plistPath)).toBe(false)
  })

  test("win32 install writes UTF-16LE XML and cleans temp file", () => {
    const tmpDir = tmp("pulse-win-")
    const calls: string[][] = []
    const exec = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      return { code: 0, stdout: "", stderr: "" }
    }

    const res = installPulseDaemon({
      platform: "win32",
      tmp: tmpDir,
      bin: "C:\\praex\\praex.exe",
      pathEnv: "C:\\praex",
      exec,
    })
    expect(res.servicePath).toBe(PULSE_WINDOWS_TASK)
    expect(calls[0]).toContain("/Create")
    expect(fs.readdirSync(tmpDir)).toEqual([])

    uninstallPulseDaemon({ platform: "win32", exec })
    expect(calls.some((c) => c.includes("/Delete") && c.includes(PULSE_WINDOWS_TASK))).toBe(true)
  })
})

describe("runPulseDaemon foreground loop and Docker bundle", () => {
  test("runPulseDaemon writes heartbeat daemon-status.json and terminates cleanly", async () => {
    const stateDir = tmp("pulse-loop-")
    const configFile = path.join(stateDir, "pulse.json")
    const runsFile = path.join(stateDir, "runs.jsonl")
    const statusFile = path.join(stateDir, "daemon-status.json")

    const cfg = defaultPulseConfig()
    cfg.daemon.pollIntervalSec = 10
    savePulseConfig(cfg, configFile)

    let t = 1_700_000_000_000
    const status = await runPulseDaemon({
      configFile,
      runsFile,
      statusFile,
      maxTicks: 2,
      now: () => (t += 1000),
      sleep: async () => {},
    })

    expect(status.pid).toBe(process.pid)
    expect(status.pollIntervalSec).toBe(10)
    expect(status.lastTickAt).toBeGreaterThan(status.startedAt)
    expect(loadDaemonStatus(statusFile)).toEqual(status)
  })

  test("generatePulseDockerBundle writes hardened compose, env template, and README without em/en dashes", () => {
    const outDir = path.join(tmp("pulse-docker-"), "bundle")
    const res = generatePulseDockerBundle(outDir, { pollIntervalSec: 15 })
    expect(res.files).toHaveLength(3)

    const compose = fs.readFileSync(path.join(outDir, "docker-compose.yml"), "utf8")
    const envEx = fs.readFileSync(path.join(outDir, ".env.example"), "utf8")
    const readme = fs.readFileSync(path.join(outDir, "README.md"), "utf8")

    expect(compose).toContain("read_only: true")
    expect(compose).toContain("no-new-privileges:true")
    expect(compose).toContain("cap_drop:")
    expect(compose).toContain('user: "${PUID:-1000}:${PGID:-1000}"')
    expect(compose).toContain("ollama:")
    expect(compose).toContain('"local"')
    expect(compose).toContain("healthcheck:")
    expect(compose).toContain("restart: unless-stopped")

    expect(envEx).toContain("PRAEX_TELEGRAM_BOT_TOKEN=")
    expect(envEx).toContain("PRAEX_WATCHER_MODEL=ollama/velox-iv")
    expect(readme).toContain("Velox IV")

    // Enforce zero em dashes or en dashes in generated files.
    for (const text of [compose, envEx, readme]) {
      expect(text).not.toMatch(/[\u2013\u2014]/)
    }
  })
})
