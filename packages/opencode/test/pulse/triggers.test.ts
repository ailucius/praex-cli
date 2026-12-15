import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { defaultPulseConfig, loadApprovals, loadPulseConfig, savePulseConfig, type PulseTrigger } from "../../src/pulse/store"
import {
  checkTriggers,
  createPatternMatcher,
  evaluateTrigger,
  executePulseRun,
  isSafeRegex,
  resolveContainedFile,
} from "../../src/pulse/triggers"
import { readRuns } from "../../src/schedule/store"

const roots: string[] = []
const tmp = (prefix = "pulse-trig-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: process.env as Record<string, string> })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function makeRepo(): string {
  const dir = tmp("pulse-trig-repo-")
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.name", "Test")
  git(dir, "config", "user.email", "test@example.com")
  fs.writeFileSync(path.join(dir, "app.log"), "INFO boot\n")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
  return dir
}

describe("path containment and ReDoS protection", () => {
  test("resolveContainedFile blocks traversal, outside paths, null bytes, and symlink escapes", () => {
    const dir = tmp("pulse-contain-")
    const outsideDir = tmp("pulse-outside-")
    const insideFile = path.join(dir, "logs", "app.log")
    const outsideFile = path.join(outsideDir, "secret.txt")
    fs.mkdirSync(path.dirname(insideFile), { recursive: true })
    fs.writeFileSync(insideFile, "ok\n")
    fs.writeFileSync(outsideFile, "secret\n")

    const ok = resolveContainedFile(dir, "logs/app.log")
    expect(ok.ok).toBe(true)

    expect(resolveContainedFile(dir, "../secret.txt").ok).toBe(false)
    expect(resolveContainedFile(dir, outsideFile).ok).toBe(false)
    expect(resolveContainedFile(dir, "logs/app.log\0.txt").ok).toBe(false)

    // Symlink inside dir pointing outside must be rejected.
    const symlinkPath = path.join(dir, "escape.log")
    fs.symlinkSync(outsideFile, symlinkPath)
    const sym = resolveContainedFile(dir, "escape.log")
    expect(sym.ok).toBe(false)
  })

  test("pattern matcher enforces length cap and rejects ReDoS regexes", () => {
    const lit = createPatternMatcher("ERROR:")
    expect(lit.ok).toBe(true)
    if (lit.ok) {
      expect(lit.test("ERROR: disk full")).toBe(true)
      expect(lit.test("INFO: ok")).toBe(false)
    }

    const safeRe = createPatternMatcher("/ERROR\\s+\\d+/i")
    expect(safeRe.ok).toBe(true)
    if (safeRe.ok) {
      expect(safeRe.test("error 500 happened")).toBe(true)
      expect(safeRe.test("ok")).toBe(false)
    }

    expect(createPatternMatcher("x".repeat(201)).ok).toBe(false)
    expect(isSafeRegex("(a+)+$")).toBe(false)
    expect(isSafeRegex("([a-z]+)*$")).toBe(false)
    expect(isSafeRegex("(a|aa)+$")).toBe(false)
    expect(isSafeRegex("a{1,100}")).toBe(false)
    expect(createPatternMatcher("/(a+)+$/").ok).toBe(false)
  })
})

describe("evaluateTrigger across git-branch, file-pattern, and ci-failure", () => {
  test("git-branch detects new commits, dedupes fingerprint, and enforces cooldown", () => {
    const repo = makeRepo()
    const t: PulseTrigger = {
      id: "watch-main",
      name: "Watch main",
      enabled: true,
      type: "git-branch",
      dir: repo,
      branch: "main",
      prompt: "review latest commit",
      scope: "read-only",
      cooldownSec: 300,
      createdAt: 1000,
    }

    const first = evaluateTrigger(t, { now: () => 10_000 })
    expect(first.triggered).toBe(true)
    expect(first.fingerprint).toStartWith("git:main:")

    // Same SHA is deduplicated.
    t.lastFingerprint = first.fingerprint
    t.lastFiredAt = 10_000
    const dup = evaluateTrigger(t, { now: () => 500_000 })
    expect(dup.triggered).toBe(false)
    expect(dup.reason).toContain("Already fired")

    // New commit within cooldown is blocked by cooldown.
    fs.writeFileSync(path.join(repo, "app.log"), "INFO second\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "second")
    const cooling = evaluateTrigger(t, { now: () => 10_000 + 60_000 })
    expect(cooling.triggered).toBe(false)
    expect(cooling.reason).toContain("Cooldown active")

    // After cooldown expires, new commit fires.
    const second = evaluateTrigger(t, { now: () => 10_000 + 301_000 })
    expect(second.triggered).toBe(true)
    expect(second.fingerprint).not.toBe(first.fingerprint)
  })

  test("file-pattern matches safely and rejects traversal", () => {
    const repo = makeRepo()
    fs.writeFileSync(path.join(repo, "app.log"), "INFO ok\nFATAL panic in worker\n")

    const t: PulseTrigger = {
      id: "log-watch",
      name: "Log watch",
      enabled: true,
      type: "file-pattern",
      dir: repo,
      filePath: "app.log",
      pattern: "FATAL",
      prompt: "investigate fatal log",
      scope: "read-only",
      cooldownSec: 60,
      createdAt: 1000,
    }

    const hit = evaluateTrigger(t, { now: () => 20_000 })
    expect(hit.triggered).toBe(true)
    expect(hit.context).toContain("FATAL panic")

    const escaped = evaluateTrigger({ ...t, filePath: "../../etc/passwd" }, { now: () => 20_000 })
    expect(escaped.triggered).toBe(false)
    expect(escaped.error).toContain("escapes workspace")
  })

  test("ci-failure parses gh run list with optional workflow filter and dedupes run id", () => {
    const repo = makeRepo()
    const seenArgs: string[][] = []
    const mockExec = (cmd: string, args: string[]) => {
      seenArgs.push([cmd, ...args])
      return {
        code: 0,
        stdout: JSON.stringify([
          { databaseId: 987654, name: "CI", headBranch: "main", url: "https://example.com/runs/987654" },
        ]),
        stderr: "",
      }
    }

    const t: PulseTrigger = {
      id: "ci-watch",
      name: "CI Watch",
      enabled: true,
      type: "ci-failure",
      dir: repo,
      workflow: "ci.yml",
      prompt: "triage CI failure",
      scope: "workspace",
      cooldownSec: 300,
      createdAt: 1000,
    }

    const r1 = evaluateTrigger(t, { exec: mockExec, now: () => 10_000 })
    expect(r1.triggered).toBe(true)
    expect(r1.fingerprint).toBe("ci:987654")
    expect(seenArgs[0]).toContain("--workflow")
    expect(seenArgs[0]).toContain("ci.yml")

    const r2 = evaluateTrigger({ ...t, lastFingerprint: "ci:987654" }, { exec: mockExec, now: () => 500_000 })
    expect(r2.triggered).toBe(false)
  })
})

describe("executePulseRun and checkTriggers", () => {
  test("creates isolated praex/pulse branch, commits edits, logs run and pending approval", async () => {
    const repo = makeRepo()
    const state = tmp("pulse-run-state-")
    const runsFile = path.join(state, "runs.jsonl")
    const worktreesDir = path.join(state, "worktrees")
    const approvalsFile = path.join(state, "approvals.json")
    const configFile = path.join(state, "pulse.json")
    const now = new Date(2026, 11, 15, 9, 10, 0).getTime()

    const cfg = defaultPulseConfig()
    cfg.triggers.push({
      id: "fix-log",
      name: "Fix log issue",
      enabled: true,
      type: "file-pattern",
      dir: repo,
      filePath: "app.log",
      pattern: "ERROR",
      prompt: "fix the error",
      scope: "workspace",
      model: "ollama/velox-iv",
      cooldownSec: 60,
      createdAt: now - 1000,
    })
    savePulseConfig(cfg, configFile)
    fs.writeFileSync(path.join(repo, "app.log"), "ERROR broken handler\n")

    const outcomes = await checkTriggers({
      configFile,
      now: () => now,
      runDeps: {
        runsFile,
        worktreesDir,
        approvalsFile,
        spawnRun: async (o) => {
          fs.writeFileSync(path.join(o.cwd, "fix.ts"), "export const fixed = true\n")
          o.onLine(JSON.stringify({ type: "step_finish", sessionID: "ses_p1", part: { cost: 0.03 } }))
          o.onLine(JSON.stringify({ type: "text", sessionID: "ses_p1", part: { text: "Fixed handler." } }))
          return { code: 0, timedOut: false }
        },
      },
    })

    expect(outcomes).toHaveLength(1)
    const run = outcomes[0].run!
    expect(run.result).toBe("ok")
    expect(run.branch).toBe("praex/pulse/fix-log/20261215-0910")
    expect(run.filesChanged).toBe(1)
    expect(run.costUsd).toBe(0.03)
    expect(run.source).toBe("trigger")
    expect(run.triggerId).toBe("fix-log")
    // Main repo working tree untouched!
    expect(fs.existsSync(path.join(repo, "fix.ts"))).toBe(false)
    // Approval recorded as pending.
    expect(loadApprovals(approvalsFile).records[run.branch!].status).toBe("pending")
    // Config updated with lastFingerprint and lastFiredAt.
    const updatedCfg = loadPulseConfig(configFile)
    expect(updatedCfg.triggers[0].lastFiredAt).toBe(now)
    expect(updatedCfg.triggers[0].lastFingerprint).toStartWith("file:")
    expect(readRuns({ file: runsFile })).toHaveLength(1)
  })

  test("read-only scope passes --agent plan and does not create a mutation branch", async () => {
    const repo = makeRepo()
    const state = tmp("pulse-ro-")
    const seenArgs: string[] = []
    const rec = await executePulseRun(
      {
        id: "audit",
        name: "Audit",
        dir: repo,
        prompt: "inspect code",
        scope: "read-only",
        source: "manual",
      },
      {
        runsFile: path.join(state, "runs.jsonl"),
        worktreesDir: path.join(state, "worktrees"),
        approvalsFile: path.join(state, "approvals.json"),
        budget: { dailyBudgetUsd: null, maxRunsPerDay: null },
        spawnRun: async (o) => {
          seenArgs.push(...o.args)
          o.onLine(JSON.stringify({ type: "text", sessionID: "ses_ro", part: { text: "Looks healthy." } }))
          return { code: 0, timedOut: false }
        },
      },
    )
    expect(rec.result).toBe("no-changes")
    expect(rec.branch).toBeNull()
    expect(seenArgs).toContain("--agent")
    expect(seenArgs).toContain("plan")
  })
})
