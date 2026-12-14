import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { formatMigrateResult, runMigrate } from "../../src/cli/cmd/migrate"

async function withTempEnv(fn: (dirs: { root: string; homeDir: string; configDir: string }) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "praex-migrate-"))
  const homeDir = path.join(root, "home")
  const configDir = path.join(root, "config")
  await Promise.all([fs.mkdir(homeDir, { recursive: true }), fs.mkdir(configDir, { recursive: true })])
  try {
    await fn({ root, homeDir, configDir })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

describe("praex migrate", () => {
  test("dry-run previews Claude Code and Codex imports without modifying disk or leaking secrets", async () => {
    await withTempEnv(async ({ homeDir, configDir }) => {
      await fs.mkdir(path.join(homeDir, ".claude"), { recursive: true })
      await fs.mkdir(path.join(homeDir, ".codex"), { recursive: true })

      await fs.writeFile(
        path.join(homeDir, ".claude", "settings.json"),
        JSON.stringify({
          env: {
            ANTHROPIC_API_KEY: "sk-ant-super-secret-value-12345",
          },
          mcpServers: {
            github: {
              command: "npx",
              args: ["-y", "@modelcontextprotocol/server-github"],
              env: {
                GITHUB_TOKEN: "ghp_super_secret_token_99999",
              },
            },
          },
        }),
      )
      await fs.writeFile(
        path.join(homeDir, ".claude.json"),
        JSON.stringify({
          primaryApiKey: "sk-primary-secret-never-log",
          mcpServers: {
            docs: {
              url: "https://docs.example.com/mcp",
              headers: {
                Authorization: "Bearer super-secret-bearer-token",
              },
            },
          },
        }),
      )
      await fs.writeFile(path.join(homeDir, ".claude", "CLAUDE.md"), "# User rules\nAlways write tests.\n")
      await fs.writeFile(
        path.join(homeDir, ".codex", "config.toml"),
        [
          'openai_api_key = "sk-codex-secret-88888"',
          "",
          "[mcp_servers.postgres]",
          'command = "uvx"',
          'args = ["mcp-server-postgres", "postgresql://localhost/dev"]',
          "",
          "[mcp_servers.linear]",
          'url = "https://mcp.linear.app/sse"',
          "enabled = false",
        ].join("\n"),
      )

      const result = await runMigrate({ source: "all", dryRun: true, homeDir, configDir })
      expect(result.action).toBe("dry-run")
      expect(result.sources).toEqual(["claude", "codex"])
      expect(result.importedMcp.sort()).toEqual(["docs", "github", "linear", "postgres"])
      expect(result.importedInstructions).toHaveLength(1)
      expect(existsSync(path.join(configDir, "praex.json"))).toBe(false)
      expect(existsSync(path.join(configDir, "backups"))).toBe(false)

      const formatted = formatMigrateResult(result)
      expect(formatted).toContain("Dry run complete")
      expect(formatted).not.toContain("sk-ant-super-secret-value-12345")
      expect(formatted).not.toContain("ghp_super_secret_token_99999")
      expect(formatted).not.toContain("sk-primary-secret-never-log")
      expect(formatted).not.toContain("super-secret-bearer-token")
      expect(formatted).not.toContain("sk-codex-secret-88888")
      expect(formatted).not.toContain("—")
      expect(formatted).not.toContain("–")
    })
  })

  test("imports Claude Code and Codex configs while preserving existing user settings and reverting cleanly", async () => {
    await withTempEnv(async ({ homeDir, configDir }) => {
      await fs.mkdir(path.join(homeDir, ".claude"), { recursive: true })
      await fs.mkdir(path.join(homeDir, ".codex"), { recursive: true })

      // Existing user praex.json with custom model, existing MCP server, and existing instructions
      const originalConfig = {
        $schema: "https://praex.ai/config.json",
        model: "praex-cloud/faber-ii",
        subagent_model: "praex-cloud/velox-ii-baked",
        instructions: ["./TEAM.md"],
        mcp: {
          github: {
            type: "local",
            command: ["custom-github-mcp"],
          },
        },
      }
      const configFile = path.join(configDir, "praex.json")
      const originalRaw = JSON.stringify(originalConfig, null, 2) + "\n"
      await fs.writeFile(configFile, originalRaw)

      await fs.writeFile(
        path.join(homeDir, ".claude", "settings.json"),
        JSON.stringify({
          mcpServers: {
            github: { command: "npx", args: ["should-not-overwrite-existing"] },
            filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] },
          },
        }),
      )
      await fs.writeFile(path.join(homeDir, ".claude", "CLAUDE.md"), "# Claude Memory\nUse strict TypeScript.\n")
      await fs.writeFile(
        path.join(homeDir, ".codex", "config.toml"),
        [
          "[mcp_servers.codex_tools]",
          'command = "codex-mcp"',
          'args = ["--stdio"]',
          "",
          "[mcp_servers.codex_tools.env]",
          'TOKEN = "${MY_TOKEN}"',
        ].join("\n"),
      )

      const migrated = await runMigrate({
        source: "all",
        homeDir,
        configDir,
        now: () => new Date("2026-12-14T06:30:00.123Z"),
      })

      expect(migrated.action).toBe("migrate")
      expect(migrated.backupDir).toBeDefined()
      expect(migrated.backupDir).toContain("migrate-20261214T063000-123")
      expect(migrated.importedMcp.sort()).toEqual(["codex_tools", "filesystem"])
      expect(migrated.skipped.some((line) => line.includes("mcp.github"))).toBe(true)

      const updated = JSON.parse(await fs.readFile(configFile, "utf8"))
      // Existing settings preserved
      expect(updated.model).toBe("praex-cloud/faber-ii")
      expect(updated.subagent_model).toBe("praex-cloud/velox-ii-baked")
      expect(updated.mcp.github).toEqual({ type: "local", command: ["custom-github-mcp"] })
      // New MCP entries imported and ${ENV} converted to {env:ENV}
      expect(updated.mcp.filesystem).toEqual({
        type: "local",
        command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      })
      expect(updated.mcp.codex_tools).toEqual({
        type: "local",
        command: ["codex-mcp", "--stdio"],
        environment: { TOKEN: "{env:MY_TOKEN}" },
      })
      // Existing + imported instructions preserved
      const importedMd = path.join(configDir, "imported", "claude-instructions.md")
      expect(updated.instructions).toEqual(["./TEAM.md", importedMd])
      expect(await fs.readFile(importedMd, "utf8")).toBe("# Claude Memory\nUse strict TypeScript.\n")

      // Revert restores exact original praex.json and removes newly created imported files
      const reverted = await runMigrate({ revert: true, configDir })
      expect(reverted.action).toBe("revert")
      expect(reverted.restoredFiles).toEqual([configFile])
      expect(reverted.removedFiles).toEqual([importedMd])
      expect(await fs.readFile(configFile, "utf8")).toBe(originalRaw)
      expect(existsSync(importedMd)).toBe(false)
      expect(existsSync(path.join(configDir, "imported"))).toBe(false)

      // Second revert when no backup remains is a safe noop
      const secondRevert = await runMigrate({ revert: true, configDir })
      expect(secondRevert.action).toBe("noop")
      expect(secondRevert.warnings[0]).toContain("No praex migrate backup found")
    })
  })

  test("source filter imports only the requested tool (claude vs codex) and revert removes newly created praex.json", async () => {
    await withTempEnv(async ({ homeDir, configDir }) => {
      await fs.mkdir(path.join(homeDir, ".claude"), { recursive: true })
      await fs.mkdir(path.join(homeDir, ".codex"), { recursive: true })
      await fs.writeFile(
        path.join(homeDir, ".claude.json"),
        JSON.stringify({ mcpServers: { claude_only: { command: "echo", args: ["claude"] } } }),
      )
      await fs.writeFile(
        path.join(homeDir, ".codex", "config.toml"),
        ['[mcp_servers.codex_only]', 'command = "echo"', 'args = ["codex"]'].join("\n"),
      )

      const codexOnly = await runMigrate({ source: "codex", homeDir, configDir })
      expect(codexOnly.sources).toEqual(["codex"])
      expect(codexOnly.importedMcp).toEqual(["codex_only"])

      const configFile = path.join(configDir, "praex.json")
      const parsed = JSON.parse(await fs.readFile(configFile, "utf8"))
      expect(parsed.mcp.codex_only).toBeDefined()
      expect(parsed.mcp.claude_only).toBeUndefined()

      // Revert removes praex.json because it did not exist before migration
      const reverted = await runMigrate({ revert: true, configDir })
      expect(reverted.action).toBe("revert")
      expect(existsSync(configFile)).toBe(false)
    })
  })

  test("prefers existing praex.jsonc preserving comments, enforces 0o600 chmod, skips unchanged instructions, reports skipped settings keys, and sorts backups numerically", async () => {
    await withTempEnv(async ({ homeDir, configDir }) => {
      await fs.mkdir(path.join(homeDir, ".claude"), { recursive: true })

      // Existing praex.jsonc with comments and loose 0o644 permissions
      const jsoncFile = path.join(configDir, "praex.jsonc")
      const originalJsonc = [
        "{",
        "  // Keep my personal comment intact",
        '  "model": "praex-cloud/faber-ii"',
        "}",
        "",
      ].join("\n")
      await fs.writeFile(jsoncFile, originalJsonc)
      if (process.platform !== "win32") await fs.chmod(jsoncFile, 0o644)

      await fs.writeFile(
        path.join(homeDir, ".claude", "settings.json"),
        JSON.stringify({
          theme: "dark",
          hooks: { PreToolUse: [] },
          env: {
            ANTHROPIC_API_KEY: "sk-secret",
            CUSTOM_FLAG: "1",
          },
          mcpServers: {
            gh: { command: "npx", args: ["-y", "@mcp/gh"] },
          },
        }),
      )
      await fs.writeFile(path.join(homeDir, ".claude", "CLAUDE.md"), "# Rules\nBe concise.\n")

      const fixedDate = new Date("2026-12-14T07:00:00.000Z")
      const first = await runMigrate({ source: "claude", homeDir, configDir, now: () => fixedDate })
      expect(first.action).toBe("migrate")
      expect(first.configFile).toBe(jsoncFile)
      expect(first.skipped.some((s) => s.includes("hooks") && s.includes("theme"))).toBe(true)
      expect(first.skipped.some((s) => s.includes("CUSTOM_FLAG"))).toBe(true)

      const updatedRaw = await fs.readFile(jsoncFile, "utf8")
      expect(updatedRaw).toContain("// Keep my personal comment intact")
      expect(updatedRaw).toContain('"gh"')
      if (process.platform !== "win32") {
        expect((await fs.stat(jsoncFile)).mode & 0o777).toBe(0o600)
        expect((await fs.stat(path.join(first.backupDir!, "manifest.json"))).mode & 0o777).toBe(0o600)
        expect((await fs.stat(path.join(first.backupDir!, "praex.jsonc"))).mode & 0o777).toBe(0o600)
      }

      // Second identical run is a clean noop (does not rewrite unchanged instruction file or create another backup)
      const second = await runMigrate({ source: "claude", homeDir, configDir, now: () => fixedDate })
      expect(second.action).toBe("noop")
      expect(second.backupDir).toBeUndefined()
      expect(second.skipped.some((s) => s.includes("already up to date"))).toBe(true)

      // Numeric backup sorting: -10 must sort newer than -2
      const backupsRoot = path.join(configDir, "backups")
      const b2 = path.join(backupsRoot, "migrate-20261214T080000-000-2")
      const b10 = path.join(backupsRoot, "migrate-20261214T080000-000-10")
      await fs.mkdir(b2, { recursive: true })
      await fs.mkdir(b10, { recursive: true })
      await fs.writeFile(
        path.join(b2, "manifest.json"),
        JSON.stringify({ version: 1, timestamp: "2026-12-14T08:00:00.000Z", sources: ["claude"], files: [] }),
      )
      await fs.writeFile(
        path.join(b10, "manifest.json"),
        JSON.stringify({ version: 1, timestamp: "2026-12-14T08:00:00.000Z", sources: ["claude"], files: [] }),
      )
      const rev = await runMigrate({ revert: true, configDir })
      expect(rev.action).toBe("revert")
      expect(rev.backupDir).toBe(b10)
    })
  })
})
