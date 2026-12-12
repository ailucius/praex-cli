// IMPORTANT: Set env vars BEFORE any imports from src/ directory
// xdg-basedir reads env vars at import time, so we must set these first
import os from "os"
import path from "path"
import fs from "fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { afterAll } from "bun:test"
import { NetworkGuard } from "./lib/network-guard"

const dir = path.join(os.tmpdir(), "opencode-test-data-" + process.pid)
// Before anything else runs: fetch, WebSocket and the ws package refuse production hosts, and every other
// non-local host is logged to the test data folder (see test/lib/network-guard.ts). Spawned CLI processes get
// the same guard through NetworkGuard.bunArgs and append to the same log.
const guard = await NetworkGuard.install({ log: path.join(dir, "network-hosts.txt") })

// Set XDG env vars FIRST, before any src/ imports
await fs.mkdir(dir, { recursive: true })
afterAll(async () => {
  const { AppRuntime } = await import("../src/effect/app-runtime")
  await AppRuntime.dispose()

  // The data folder is removed below, so a non-empty host log is moved next to it before the path is printed.
  // Lines read "<host>" (reached, not blocked) or "refused <host>" (a production host the guard refused). Tests that
  // do either on purpose log to their own file, so a clean run prints nothing here.
  const hosts = guard.finish(path.join(os.tmpdir(), "opencode-test-network-hosts-" + process.pid + ".txt"))
  if (hosts) console.log(`network guard: non-local hosts reached or refused in this run: ${hosts}`)

  const busy = (error: unknown) =>
    typeof error === "object" && error !== null && "code" in error && error.code === "EBUSY"
  const rm = async (left: number): Promise<void> => {
    Bun.gc(true)
    await sleep(100)
    return fs.rm(dir, { recursive: true, force: true }).catch((error) => {
      if (!busy(error)) throw error
      if (left <= 1 && process.platform !== "win32") throw error
      if (left <= 1) return
      return rm(left - 1)
    })
  }

  // Windows can keep SQLite WAL handles alive until GC finalizers run, so we
  // force GC and retry teardown to avoid flaky EBUSY in test cleanup.
  await rm(30)
})

process.env["XDG_DATA_HOME"] = path.join(dir, "share")
process.env["XDG_CACHE_HOME"] = path.join(dir, "cache")
process.env["XDG_CONFIG_HOME"] = path.join(dir, "config")
process.env["XDG_STATE_HOME"] = path.join(dir, "state")
process.env["OPENCODE_MODELS_PATH"] = path.join(import.meta.dir, "tool", "fixtures", "models-api.json")
// The catalogue comes from the fixture above; without this every ModelsDev layer also starts a background refresh
// from the network. Core's Flag reads this once at import, so a test of the refresh itself must assign
// Flag.OPENCODE_DISABLE_MODELS_FETCH and restore it (as packages/core/test/models.test.ts does), not change the env.
process.env["OPENCODE_DISABLE_MODELS_FETCH"] = "1"
// The praex-cloud plugin fetches its model lineup from the Praex gateway at config time and quietly falls back to
// the built-in lineup on failure. This points it at the discard port, refused at once, so no test reaches the real
// gateway. A test that needs the default gateway URL deletes this for itself and restores it after.
process.env["PRAEX_GATEWAY_URL"] = "http://127.0.0.1:9/v1"
// A temp project with a .praex or .opencode folder starts a detached install of the plugin SDK (about 60 MB) from
// the npm registry. It outlives the test, rewrites node_modules after the fixture has removed the folder, and left
// about 20 such folders in the temp dir per run until the temp quota ran out (12 Dec). The registry is the discard
// port here, so the install fails at once and logs a warning; tests that check installs use test/fake/npm.ts.
process.env["npm_config_registry"] = "http://127.0.0.1:9/"
process.env["npm_config_fetch_retries"] = "0"
process.env["OPENCODE_EXPERIMENTAL_EVENT_SYSTEM"] = "true"
process.env["OPENCODE_EXPERIMENTAL_WORKSPACES"] = "true"
// 29 Nov: the suite runs like CI with --trust-workspace, so fixtures that put plugins, MCP servers or permission
// rules in a temp project still load them. test/config/trust.test.ts clears this to test restricted mode.
process.env["OPENCODE_TRUST_WORKSPACE"] = "1"

// Set test home directory to isolate tests from user's actual home directory
// This prevents tests from picking up real user configs/skills from ~/.claude/skills
const testHome = path.join(dir, "home")
await fs.mkdir(testHome, { recursive: true })
process.env["OPENCODE_TEST_HOME"] = testHome

// Set test managed config directory to isolate tests from system managed settings
const testManagedConfigDir = path.join(dir, "managed")
process.env["OPENCODE_TEST_MANAGED_CONFIG_DIR"] = testManagedConfigDir

// Write the cache version file to prevent global/index.ts from clearing the cache
const cacheDir = path.join(dir, "cache", "opencode")
await fs.mkdir(cacheDir, { recursive: true })
await fs.writeFile(path.join(cacheDir, "version"), "14")

// Clear provider and server auth env vars to ensure clean test state
delete process.env["ANTHROPIC_API_KEY"]
delete process.env["OPENAI_API_KEY"]
delete process.env["GOOGLE_API_KEY"]
delete process.env["GOOGLE_GENERATIVE_AI_API_KEY"]
delete process.env["AZURE_OPENAI_API_KEY"]
delete process.env["AWS_ACCESS_KEY_ID"]
delete process.env["AWS_PROFILE"]
delete process.env["AWS_REGION"]
delete process.env["AWS_BEARER_TOKEN_BEDROCK"]
delete process.env["OPENROUTER_API_KEY"]
delete process.env["LLM_GATEWAY_API_KEY"]
delete process.env["GROQ_API_KEY"]
delete process.env["MISTRAL_API_KEY"]
delete process.env["PERPLEXITY_API_KEY"]
delete process.env["TOGETHER_API_KEY"]
delete process.env["XAI_API_KEY"]
delete process.env["DEEPSEEK_API_KEY"]
delete process.env["FIREWORKS_API_KEY"]
delete process.env["CEREBRAS_API_KEY"]
delete process.env["SAMBANOVA_API_KEY"]
delete process.env["OPENCODE_SERVER_PASSWORD"]
delete process.env["OPENCODE_SERVER_USERNAME"]
delete process.env["OPENCODE_EXPERIMENTAL"]
delete process.env["OPENCODE_ENABLE_EXPERIMENTAL_MODELS"]
delete process.env["OTEL_EXPORTER_OTLP_ENDPOINT"]
delete process.env["OTEL_EXPORTER_OTLP_HEADERS"]
delete process.env["OTEL_RESOURCE_ATTRIBUTES"]

// Use in-memory sqlite
process.env["OPENCODE_DB"] = ":memory:"

// Now safe to import from src/
const { initProjectors } = await import("../src/server/projectors")

initProjectors()
