import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { evaluatePulseBudget, isLocalOrFreeModel, summarizeTodayUsage } from "../../src/pulse/budget"
import {
  defaultPulseConfig,
  loadPulseConfig,
  PulseError,
  resolveSecret,
  savePulseConfig,
  setPulseSecret,
  type PulseBudgetPolicy,
} from "../../src/pulse/store"
import { runSchedule, type RunDeps } from "../../src/schedule/runner"
import { readRuns, type RunRecord, type Schedule } from "../../src/schedule/store"

const roots: string[] = []
const tmp = (prefix = "pulse-budget-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const NOW = new Date(2026, 11, 15, 10, 30, 0).getTime()

function makeRun(over: Partial<RunRecord> = {}): RunRecord {
  return {
    name: "nightly",
    started: NOW - 60_000,
    ended: NOW - 30_000,
    result: "ok",
    exitCode: 0,
    sessionID: "ses_1",
    branch: "praex/schedule/nightly/20261215-1029",
    filesChanged: 1,
    refused: 0,
    summary: "done",
    costUsd: 0.25,
    source: "schedule",
    ...over,
  }
}

function makeGitRepo(): string {
  const dir = tmp("pulse-sched-repo-")
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir, env: process.env as Record<string, string> })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  }
  git("init", "-q", "-b", "main")
  git("config", "user.name", "Test")
  git("config", "user.email", "test@example.com")
  fs.writeFileSync(path.join(dir, "file.txt"), "hello\n")
  git("add", "-A")
  git("commit", "-q", "-m", "init")
  return dir
}

describe("isLocalOrFreeModel", () => {
  test("recognizes ollama, lmstudio, local, and praex/velox models", () => {
    expect(isLocalOrFreeModel("ollama/velox-iv")).toBe(true)
    expect(isLocalOrFreeModel("ollama/llama3.2")).toBe(true)
    expect(isLocalOrFreeModel("lmstudio/qwen2.5-coder")).toBe(true)
    expect(isLocalOrFreeModel("local/custom-gguf")).toBe(true)
    expect(isLocalOrFreeModel("praex/velox")).toBe(true)
    expect(isLocalOrFreeModel("praex/velox-iv")).toBe(true)
    expect(isLocalOrFreeModel("PRAEX/VELOX-4")).toBe(true)
  })

  test("rejects paid or unspecified models", () => {
    expect(isLocalOrFreeModel(undefined)).toBe(false)
    expect(isLocalOrFreeModel("")).toBe(false)
    expect(isLocalOrFreeModel("ollama/")).toBe(false)
    expect(isLocalOrFreeModel("anthropic/claude-sonnet-4-5")).toBe(false)
    expect(isLocalOrFreeModel("openai/gpt-5")).toBe(false)
    expect(isLocalOrFreeModel("praex/faber")).toBe(false)
  })
})

describe("summarizeTodayUsage & evaluatePulseBudget", () => {
  test("counts only today's non-skipped runs and sums finite costUsd", () => {
    const yesterday = NOW - 24 * 60 * 60 * 1000
    const tomorrow = NOW + 24 * 60 * 60 * 1000
    const runs = [
      makeRun({ started: yesterday, costUsd: 9.99 }),
      makeRun({ started: NOW - 10_000, costUsd: 0.4 }),
      makeRun({ started: NOW - 5_000, costUsd: 0.15 }),
      makeRun({ started: NOW - 2_000, result: "skipped", costUsd: 0 }),
      makeRun({ started: tomorrow, costUsd: 5.0 }),
    ]
    const usage = summarizeTodayUsage(runs, NOW)
    expect(usage.todayRuns).toBe(2)
    expect(usage.skippedToday).toBe(1)
    expect(usage.todayCostUsd).toBe(0.55)
  })

  test("unlimited policy allows all models", () => {
    const policy: PulseBudgetPolicy = { dailyBudgetUsd: null, maxRunsPerDay: null }
    const d = evaluatePulseBudget([makeRun({ costUsd: 50 })], policy, "anthropic/claude-opus-4", NOW)
    expect(d.allowed).toBe(true)
    expect(d.remainingBudgetUsd).toBeNull()
    expect(d.remainingRuns).toBeNull()
  })

  test("$0 daily budget allows local/free models and blocks paid models", () => {
    const policy: PulseBudgetPolicy = { dailyBudgetUsd: 0, maxRunsPerDay: null }
    expect(evaluatePulseBudget([], policy, "ollama/velox-iv", NOW).allowed).toBe(true)
    expect(evaluatePulseBudget([], policy, "praex/velox-4", NOW).allowed).toBe(true)
    expect(evaluatePulseBudget([], policy, "lmstudio/codellama", NOW).allowed).toBe(true)

    const paid = evaluatePulseBudget([], policy, "anthropic/claude-sonnet-4-5", NOW)
    expect(paid.allowed).toBe(false)
    expect(paid.reason).toContain("$0.00")

    const unspecified = evaluatePulseBudget([], policy, undefined, NOW)
    expect(unspecified.allowed).toBe(false)
  })

  test("positive daily budget blocks once todayCostUsd reaches or exceeds cap", () => {
    const policy: PulseBudgetPolicy = { dailyBudgetUsd: 1.0, maxRunsPerDay: null }
    const under = evaluatePulseBudget([makeRun({ costUsd: 0.6 })], policy, "openai/gpt-5", NOW)
    expect(under.allowed).toBe(true)
    expect(under.remainingBudgetUsd).toBe(0.4)

    const atCap = evaluatePulseBudget([makeRun({ costUsd: 0.6 }), makeRun({ costUsd: 0.4 })], policy, "openai/gpt-5", NOW)
    expect(atCap.allowed).toBe(false)
    expect(atCap.reason).toContain("Daily budget reached")
  })

  test("maxRunsPerDay blocks once todayRuns reaches cap even for free models", () => {
    const policy: PulseBudgetPolicy = { dailyBudgetUsd: 0, maxRunsPerDay: 2 }
    const runs = [makeRun({ costUsd: 0 }), makeRun({ costUsd: 0 })]
    const blocked = evaluatePulseBudget(runs, policy, "ollama/velox-iv", NOW)
    expect(blocked.allowed).toBe(false)
    expect(blocked.reason).toContain("Daily run limit reached (2/2")
  })
})

describe("pulse config and secrets store", () => {
  test("saves pulse.json atomically with mode 0600 and validates shape", () => {
    const dir = tmp("pulse-cfg-")
    const file = path.join(dir, "pulse.json")
    expect(loadPulseConfig(file)).toEqual(defaultPulseConfig())

    const cfg = defaultPulseConfig()
    cfg.budget = { dailyBudgetUsd: 2.5, maxRunsPerDay: 10, defaultWatcherModel: "ollama/velox-iv" }
    savePulseConfig(cfg, file)
    expect(loadPulseConfig(file)).toEqual(cfg)
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600)

    fs.writeFileSync(file, "{bad json")
    expect(() => loadPulseConfig(file)).toThrow(PulseError)
  })

  test("resolveSecret checks env first then falls back to mode 0600 pulse-secrets.json", () => {
    const dir = tmp("pulse-sec-")
    const secretsFile = path.join(dir, "pulse-secrets.json")
    setPulseSecret("PRAEX_TELEGRAM_BOT_TOKEN", "file-secret-value", secretsFile)
    if (process.platform !== "win32") expect(fs.statSync(secretsFile).mode & 0o777).toBe(0o600)

    expect(resolveSecret("PRAEX_TELEGRAM_BOT_TOKEN", { env: {}, secretsFile })).toBe("file-secret-value")
    expect(
      resolveSecret("PRAEX_TELEGRAM_BOT_TOKEN", {
        env: { PRAEX_TELEGRAM_BOT_TOKEN: "env-secret-value" },
        secretsFile,
      }),
    ).toBe("env-secret-value")
    expect(resolveSecret("PRAEX_MISSING_TOKEN", { env: {}, secretsFile })).toBeUndefined()
  })
})

describe("schedule runner budget and cost integration", () => {
  test("parses costUsd across steps and records dir, model, source, scope", async () => {
    const repo = makeGitRepo()
    const stateDir = tmp("pulse-sched-state-")
    const pulseConfig = path.join(stateDir, "pulse.json")
    const s: Schedule = {
      name: "cost-check",
      prompt: "inspect",
      at: "every day at 09:00",
      dir: repo,
      branch: "main",
      model: "praex/velox-iv",
      scope: "workspace",
      quiet: true,
      bin: "/usr/bin/praex",
      path: "/usr/bin",
      created: 1,
    }
    const deps: RunDeps = {
      now: () => NOW,
      spawnRun: async (o) => {
        o.onLine(JSON.stringify({ type: "step_finish", sessionID: "ses_cost", part: { cost: 0.12 } }))
        o.onLine(JSON.stringify({ type: "step_finish", sessionID: "ses_cost", cost: 0.08 }))
        o.onLine(JSON.stringify({ type: "text", sessionID: "ses_cost", part: { text: "All good" } }))
        return { code: 0, timedOut: false }
      },
      notify: () => {},
      trusted: () => false,
      isAlive: () => false,
      paths: {
        runs: path.join(stateDir, "runs.jsonl"),
        locks: path.join(stateDir, "locks"),
        worktrees: path.join(stateDir, "worktrees"),
        pulseConfig,
      },
    }

    const rec = await runSchedule(s, deps)
    expect(rec.result).toBe("no-changes")
    expect(rec.dir).toBe(repo)
    expect(rec.model).toBe("praex/velox-iv")
    expect(rec.source).toBe("schedule")
    expect(rec.scope).toBe("workspace")
    expect(rec.costUsd).toBe(0.2)
  })

  test("skips scheduled run without spawning when Pulse budget is exceeded", async () => {
    const repo = makeGitRepo()
    const stateDir = tmp("pulse-sched-block-")
    const pulseConfig = path.join(stateDir, "pulse.json")
    const cfg = defaultPulseConfig()
    cfg.budget.dailyBudgetUsd = 0
    savePulseConfig(cfg, pulseConfig)

    let spawned = false
    const s: Schedule = {
      name: "paid-nightly",
      prompt: "fix bugs",
      at: "every day at 09:00",
      dir: repo,
      branch: "main",
      model: "anthropic/claude-sonnet-4-5",
      quiet: true,
      bin: "/usr/bin/praex",
      path: "/usr/bin",
      created: 1,
    }
    const deps: RunDeps = {
      now: () => NOW,
      spawnRun: async () => {
        spawned = true
        return { code: 0, timedOut: false }
      },
      notify: () => {},
      trusted: () => false,
      isAlive: () => false,
      paths: {
        runs: path.join(stateDir, "runs.jsonl"),
        locks: path.join(stateDir, "locks"),
        worktrees: path.join(stateDir, "worktrees"),
        pulseConfig,
      },
    }

    const rec = await runSchedule(s, deps)
    expect(spawned).toBe(false)
    expect(rec.result).toBe("skipped")
    expect(rec.reason).toContain("$0.00")
    expect(readRuns({ file: deps.paths.runs })).toHaveLength(1)
  })
})
