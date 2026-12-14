import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { formatDoctorReport, runDoctor } from "../../src/cli/cmd/doctor"

async function withTempDirs(fn: (dirs: { root: string; cwd: string; configDir: string; dataDir: string; binDir: string }) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "praex-doctor-"))
  const cwd = path.join(root, "repo")
  const configDir = path.join(root, "config")
  const dataDir = path.join(root, "data")
  const binDir = path.join(root, "bin")
  await Promise.all([
    fs.mkdir(path.join(cwd, ".git"), { recursive: true }),
    fs.mkdir(configDir, { recursive: true }),
    fs.mkdir(dataDir, { recursive: true }),
    fs.mkdir(binDir, { recursive: true }),
  ])
  try {
    await fn({ root, cwd, configDir, dataDir, binDir })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

describe("praex doctor", () => {
  test("reports clean pass state with praex.json, signed-in auth, reachable gateway, tools and MCP count", async () => {
    await withTempDirs(async ({ cwd, configDir, dataDir, binDir }) => {
      await fs.writeFile(
        path.join(cwd, "praex.json"),
        JSON.stringify({
          mcp: {
            docs: { type: "remote", url: "https://docs.example.com/mcp" },
            localTool: { type: "local", command: ["echo"], enabled: false },
          },
        }),
      )
      await fs.writeFile(
        path.join(dataDir, "auth.json"),
        JSON.stringify({
          "praex-cloud": { type: "oauth", refresh: "rt_user_123", access: "at_123", expires: Date.now() + 60_000 },
        }),
      )

      const report = await runDoctor({
        cwd,
        configDir,
        dataDir,
        binDir,
        env: { OPENAI_API_KEY: "sk-test" },
        version: "1.4.0",
        execPath: "/usr/local/bin/praex",
        which: (cmd) => (cmd === "git" ? "/usr/bin/git" : cmd === "rg" ? "/usr/bin/rg" : null),
        checkGateway: async (url) => ({ reachable: true, url, status: 200, rttMs: 42, modelCount: 3 }),
      })

      expect(report.ok).toBe(true)
      expect(report.version).toBe("1.4.0")
      expect(report.installPath).toBe("/usr/local/bin/praex")

      const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]))
      expect(byId.version.status).toBe("ok")
      expect(byId.version.summary).toContain("v1.4.0")
      expect(byId.config.status).toBe("ok")
      expect(byId.auth.status).toBe("ok")
      expect(byId.auth.summary).toContain("Signed in to Praex Cloud")
      expect(byId.auth.summary).toContain("openai")
      expect(byId.gateway.status).toBe("ok")
      expect(byId.gateway.summary).toContain("42ms")
      expect(byId.gateway.summary).toContain("3 models")
      expect(byId.tools.status).toBe("ok")
      expect(byId.mcp.status).toBe("ok")
      expect(byId.mcp.summary).toContain("2 MCP servers configured (1 disabled)")

      const formatted = formatDoctorReport(report, false)
      expect(formatted).toContain("Praex Doctor")
      expect(formatted).toContain("All checks passed.")
      expect(formatted).not.toContain("—")
      expect(formatted).not.toContain("–")
    })
  })

  test("flags legacy opencode.json / opencode.jsonc and suggests renaming to praex.json", async () => {
    await withTempDirs(async ({ cwd, configDir, dataDir, binDir }) => {
      await fs.writeFile(path.join(cwd, "opencode.json"), JSON.stringify({ model: "praex-cloud/velox-ii-baked" }))
      await fs.writeFile(path.join(configDir, "opencode.jsonc"), '{ /* legacy */ "share": "manual" }')

      const report = await runDoctor({
        cwd,
        configDir,
        dataDir,
        binDir,
        env: { PRAEX_OFFLINE: "1" },
        which: () => "/usr/bin/tool",
      })

      const config = report.checks.find((c) => c.id === "config")!
      expect(config.status).toBe("warn")
      expect(config.summary).toContain("legacy")
      expect(config.hint).toContain("praex.json")
      expect(config.data?.legacyFiles).toHaveLength(2)

      const gateway = report.checks.find((c) => c.id === "gateway")!
      expect(gateway.status).toBe("ok")
      expect(gateway.summary).toContain("PRAEX_OFFLINE=1")
    })
  })

  test("detects guest auth, missing auth, missing local tools, and unreachable gateway cleanly", async () => {
    await withTempDirs(async ({ cwd, configDir, dataDir, binDir }) => {
      await fs.writeFile(
        path.join(dataDir, "auth.json"),
        JSON.stringify({
          "praex-cloud": {
            type: "oauth",
            refresh: "rt_guest",
            access: "at_guest",
            expires: Date.now() + 60_000,
            accountId: "guest",
          },
        }),
      )

      const guestReport = await runDoctor({
        cwd,
        configDir,
        dataDir,
        binDir,
        env: {},
        which: (cmd) => (cmd === "git" ? "/usr/bin/git" : null),
        checkGateway: async (url) => ({ reachable: false, url, rttMs: 3000, timedOut: true }),
      })

      expect(guestReport.ok).toBe(true)
      const auth = guestReport.checks.find((c) => c.id === "auth")!
      expect(auth.status).toBe("ok")
      expect(auth.summary).toContain("guest trial")

      const gateway = guestReport.checks.find((c) => c.id === "gateway")!
      expect(gateway.status).toBe("warn")
      expect(gateway.summary).toContain("Timed out")

      const tools = guestReport.checks.find((c) => c.id === "tools")!
      expect(tools.status).toBe("warn")
      expect(tools.summary).toContain("missing rg")

      const signedOutReport = await runDoctor({
        cwd,
        configDir,
        dataDir: path.join(dataDir, "empty"),
        binDir,
        env: { PRAEX_OFFLINE: "1" },
        which: () => "/usr/bin/tool",
      })
      const signedOutAuth = signedOutReport.checks.find((c) => c.id === "auth")!
      expect(signedOutAuth.status).toBe("warn")
      expect(signedOutAuth.summary).toContain("Not signed in")
    })
  })

  test("marks report not ok when config JSON is invalid", async () => {
    await withTempDirs(async ({ cwd, configDir, dataDir, binDir }) => {
      await fs.writeFile(path.join(cwd, "praex.json"), "{ invalid json ")

      const report = await runDoctor({
        cwd,
        configDir,
        dataDir,
        binDir,
        env: { PRAEX_OFFLINE: "1" },
        which: () => "/usr/bin/tool",
      })

      expect(report.ok).toBe(false)
      const config = report.checks.find((c) => c.id === "config")!
      expect(config.status).toBe("fail")
      expect(formatDoctorReport(report, false)).toContain("1 check failed.")
    })
  })

  test("normalizes PRAEX_OFFLINE case and whitespace", async () => {
    await withTempDirs(async ({ cwd, configDir, dataDir, binDir }) => {
      let gatewayCalled = false
      const report = await runDoctor({
        cwd,
        configDir,
        dataDir,
        binDir,
        env: { PRAEX_OFFLINE: "  TRUE  " },
        which: () => "/usr/bin/tool",
        checkGateway: async (url) => {
          gatewayCalled = true
          return { reachable: true, url, status: 200, rttMs: 1 }
        },
      })
      expect(gatewayCalled).toBe(false)
      const gw = report.checks.find((c) => c.id === "gateway")!
      expect(gw.status).toBe("ok")
      expect(gw.data?.skipped).toBe(true)
    })
  })
})
