import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  approvePendingPulseMemory,
  approvePulseWorktree,
  discardPulseWorktree,
  dreamPulseMemories,
  forgetPulseMemory,
  getPulseRunDiff,
  isPulseWorktreeBranch,
  PULSE_MAX_DIFF_BYTES,
  readPendingPulseMemories,
  readPulseApprovals,
  readPulseConfig,
  readPulseMemories,
  readPulseSnapshot,
  rejectPendingPulseMemory,
  removePulseTrigger,
  savePulseMemory,
  savePulseTrigger,
  togglePulseMemoryPin,
  togglePulseTrigger,
  updatePulseBudget,
} from "./pilot-pulse"

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function initTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "praex-pulse-git-"))
  git(dir, ["init", "-b", "main"])
  git(dir, ["config", "user.email", "test@praex.ai"])
  git(dir, ["config", "user.name", "Praex Test"])
  writeFileSync(join(dir, "app.txt"), "line 1\nline 2\n", "utf8")
  git(dir, ["add", "."])
  git(dir, ["commit", "-m", "Initial commit"])
  return dir
}

describe("Praex Pulse snapshot, budget math, and secret sanitization", () => {
  test("assembles snapshot, evaluates budget caps, checks daemon liveness, and NEVER leaks bridge secrets", () => {
    const root = mkdtempSync(join(tmpdir(), "praex-pulse-snap-"))
    try {
      const configRoot = join(root, "config")
      const dataRoot = join(root, "data")
      mkdirSync(configRoot, { recursive: true })
      mkdirSync(join(dataRoot, "pulse"), { recursive: true })
      mkdirSync(join(dataRoot, "schedule"), { recursive: true })
      mkdirSync(join(dataRoot, "memory"), { recursive: true })

      const telegramSecret = "123456:SUPER_SECRET_TELEGRAM_TOKEN_DO_NOT_LEAK"
      const slackSecret = "xoxb-SUPER-SECRET-SLACK-TOKEN"
      const imapSecret = "SUPER_SECRET_IMAP_PASSWORD_999"

      writeFileSync(
        join(configRoot, "pulse.json"),
        JSON.stringify({
          version: 1,
          budget: { dailyBudgetUsd: 1.5, maxRunsPerDay: 5, defaultWatcherModel: "praex/velox-iv" },
          triggers: [],
          bridges: {
            telegram: {
              enabled: true,
              botTokenEnv: "PRAEX_TG_TEST",
              allowedChatIds: ["111", "222"],
              defaultDir: "/repo/app",
              defaultScope: "read-only",
              pollIntervalSec: 15,
            },
            slack: {
              enabled: true,
              botTokenEnv: "PRAEX_SLACK_TEST",
              channelId: "C012345",
              allowedUserIds: ["U1"],
              defaultDir: "/repo/app",
              defaultScope: "workspace",
              pollIntervalSec: 20,
            },
            imap: {
              enabled: false,
              host: "imap.example.com",
              port: 993,
              username: "bot@example.com",
              passwordEnv: "PRAEX_IMAP_TEST",
              mailbox: "INBOX",
              subjectPrefix: "[praex]",
              allowedSenders: ["founder@example.com"],
              defaultDir: "/repo/app",
              defaultScope: "read-only",
              pollIntervalSec: 60,
            },
          },
          daemon: { pollIntervalSec: 30, remoteControl: false },
        }),
        "utf8",
      )

      // Put Slack and IMAP secrets into pulse-secrets.json and Telegram in env.
      writeFileSync(
        join(configRoot, "pulse-secrets.json"),
        JSON.stringify({
          PRAEX_SLACK_TEST: slackSecret,
          imap: { password: imapSecret },
        }),
        "utf8",
      )

      const now = new Date(2026, 11, 15, 14, 0, 0).getTime()
      const yesterday = new Date(2026, 11, 14, 22, 0, 0).getTime()

      writeFileSync(
        join(dataRoot, "pulse", "daemon-status.json"),
        JSON.stringify({
          pid: 4242,
          startedAt: now - 3600_000,
          lastTickAt: now - 15_000,
          pollIntervalSec: 30,
          activeTriggers: 1,
          activeBridges: ["telegram"],
          todayRuns: 1,
          todayCostUsd: 0.2,
        }),
        "utf8",
      )

      writeFileSync(
        join(dataRoot, "schedule", "runs.jsonl"),
        [
          JSON.stringify({
            name: "yesterday-run",
            started: yesterday,
            ended: yesterday + 5000,
            result: "ok",
            sessionID: "ses_y",
            branch: null,
            filesChanged: 0,
            summary: "Yesterday summary",
            costUsd: 5.0,
          }),
          JSON.stringify({
            name: "morning-brief",
            started: now - 120_000,
            ended: now - 100_000,
            result: "ok",
            sessionID: "ses_1",
            branch: "praex/schedule/morning-brief/run-1",
            filesChanged: 2,
            summary: "Updated README notes",
            model: "praex/velox-iv",
            costUsd: 0.75,
            source: "schedule",
            scope: "workspace",
          }),
          JSON.stringify({
            name: "ci-watcher",
            started: now - 60_000,
            ended: now - 50_000,
            result: "ok",
            sessionID: "ses_2",
            branch: "praex/pulse/ci-watcher/run-2",
            filesChanged: 1,
            summary: "Fixed failing lint",
            model: "ollama/qwen3",
            costUsd: 0.85,
            source: "trigger",
            triggerId: "ci-watcher",
          }),
          JSON.stringify({
            name: "budget-skip",
            started: now - 10_000,
            ended: now - 10_000,
            result: "skipped",
            sessionID: null,
            branch: null,
            filesChanged: 0,
            summary: "",
            reason: "Over daily budget",
          }),
        ].join("\n") + "\n",
        "utf8",
      )

      const snap = readPulseSnapshot({
        configRoot,
        dataRoot,
        env: { PRAEX_TG_TEST: telegramSecret },
        now,
        isPidAlive: (pid) => pid === 4242,
      })

      expect(snap.daemon.running).toBe(true)
      expect(snap.daemon.pid).toBe(4242)
      // Yesterday's $5 run and today's skipped run must NOT inflate today's counts.
      expect(snap.today.runs).toBe(2)
      expect(snap.today.costUsd).toBe(1.6)
      expect(snap.today.overBudget).toBe(true)
      expect(snap.today.reason).toContain("$1.60 / $1.50")

      expect(snap.runs).toHaveLength(4)
      expect(snap.runs[1]?.approvalStatus).toBe("pending")
      expect(snap.runs[2]?.approvalStatus).toBe("pending")

      // Bridge summaries report sanitized status only.
      expect(snap.bridges).toEqual([
        {
          kind: "telegram",
          enabled: true,
          configured: true,
          allowlistCount: 2,
          envVar: "PRAEX_TG_TEST",
          target: "2 allowed",
        },
        {
          kind: "slack",
          enabled: true,
          configured: true,
          allowlistCount: 1,
          envVar: "PRAEX_SLACK_TEST",
          target: "C012345",
        },
        {
          kind: "imap",
          enabled: false,
          configured: true,
          allowlistCount: 1,
          envVar: "PRAEX_IMAP_TEST",
          target: "imap.example.com/INBOX",
        },
      ])

      const serialized = JSON.stringify(snap)
      expect(serialized).not.toContain(telegramSecret)
      expect(serialized).not.toContain(slackSecret)
      expect(serialized).not.toContain(imapSecret)

      // Dead PID or stale tick marks daemon as not running.
      const deadSnap = readPulseSnapshot({
        configRoot,
        dataRoot,
        env: {},
        now,
        isPidAlive: () => false,
      })
      expect(deadSnap.daemon.running).toBe(false)

      const staleSnap = readPulseSnapshot({
        configRoot,
        dataRoot,
        env: {},
        now: now + 120_000,
        isPidAlive: () => true,
      })
      expect(staleSnap.daemon.running).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("updatePulseBudget validates inputs, writes mode 0600 atomically, and preserves existing config", () => {
    const root = mkdtempSync(join(tmpdir(), "praex-pulse-budget-"))
    try {
      const configRoot = join(root, "config")
      const dataRoot = join(root, "data")

      expect(updatePulseBudget({ dailyBudgetUsd: -1, maxRunsPerDay: null }, { configRoot, dataRoot }).ok).toBe(false)
      expect(updatePulseBudget({ dailyBudgetUsd: Number.NaN, maxRunsPerDay: null }, { configRoot, dataRoot }).ok).toBe(
        false,
      )
      expect(updatePulseBudget({ dailyBudgetUsd: null, maxRunsPerDay: 2.5 }, { configRoot, dataRoot }).ok).toBe(false)

      const updated = updatePulseBudget(
        { dailyBudgetUsd: 3.25, maxRunsPerDay: 12, defaultWatcherModel: "  praex/velox-iv  " },
        { configRoot, dataRoot },
      )
      expect(updated.ok).toBe(true)
      if (!updated.ok) return
      expect(updated.budget).toEqual({
        dailyBudgetUsd: 3.25,
        maxRunsPerDay: 12,
        defaultWatcherModel: "praex/velox-iv",
      })

      const cfg = readPulseConfig({ configRoot, dataRoot })
      expect(cfg.budget).toEqual(updated.budget)
      if (process.platform !== "win32") {
        const mode = statSync(join(configRoot, "pulse.json")).mode & 0o777
        expect(mode).toBe(0o600)
      }

      const cleared = updatePulseBudget(
        { dailyBudgetUsd: null, maxRunsPerDay: null, defaultWatcherModel: "   " },
        { configRoot, dataRoot },
      )
      expect(cleared.ok).toBe(true)
      expect(readPulseConfig({ configRoot, dataRoot }).budget).toEqual({
        dailyBudgetUsd: null,
        maxRunsPerDay: null,
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("Praex Pulse git worktree diff, approval merge, conflict abort, and discard", () => {
  test("strictly validates worktree branch prefixes and rejects unsafe names", () => {
    expect(isPulseWorktreeBranch("praex/schedule/morning-brief/run-2026")).toBe(true)
    expect(isPulseWorktreeBranch("praex/pulse/ci-watch/abc_1.2")).toBe(true)
    expect(isPulseWorktreeBranch("main")).toBe(false)
    expect(isPulseWorktreeBranch("feature/my-branch")).toBe(false)
    expect(isPulseWorktreeBranch("praex/other/foo/bar")).toBe(false)
    expect(isPulseWorktreeBranch("praex/pulse/foo/a..b")).toBe(false)
    expect(isPulseWorktreeBranch("praex/pulse/foo/bar.lock")).toBe(false)

    const bad = getPulseRunDiff({ dir: "/tmp", branch: "main" })
    expect(bad.ok).toBe(false)
  })

  test("diffs, cleanly merges, aborts conflicts safely, and discards branches in a real git repo", () => {
    const repoDir = initTempGitRepo()
    const stateRoot = mkdtempSync(join(tmpdir(), "praex-pulse-wt-state-"))
    try {
      const opts = { configRoot: join(stateRoot, "config"), dataRoot: join(stateRoot, "data"), now: 1700000000000 }

      // 1. Create a clean Pulse branch and inspect diff + approve merge
      const cleanBranch = "praex/pulse/repo-health/run-1"
      git(repoDir, ["checkout", "-b", cleanBranch])
      writeFileSync(join(repoDir, "notes.md"), "# Pulse Fix\nAdded clean fix.\n", "utf8")
      git(repoDir, ["add", "notes.md"])
      git(repoDir, ["commit", "-m", "Add notes.md"])
      git(repoDir, ["checkout", "main"])

      const diff = getPulseRunDiff({ dir: repoDir, branch: cleanBranch })
      expect(diff.ok).toBe(true)
      if (!diff.ok) return
      expect(diff.stat).toContain("notes.md")
      expect(diff.diff).toContain("+Added clean fix.")
      expect(diff.truncated).toBe(false)

      // Refuse merge when working tree is dirty
      writeFileSync(join(repoDir, "dirty.tmp"), "uncommitted", "utf8")
      const dirtyRes = approvePulseWorktree({ dir: repoDir, branch: cleanBranch }, opts)
      expect(dirtyRes.ok).toBe(false)
      rmSync(join(repoDir, "dirty.tmp"))

      // Clean merge succeeds, deletes branch, and records approval
      const merged = approvePulseWorktree({ dir: repoDir, branch: cleanBranch }, opts)
      expect(merged.ok).toBe(true)
      if (!merged.ok) return
      expect(merged.mergedInto).toBe("main")
      expect(merged.commitSha.length).toBeGreaterThanOrEqual(7)
      expect(existsSync(join(repoDir, "notes.md"))).toBe(true)
      expect(git(repoDir, ["branch", "--list", cleanBranch])).toBe("")
      expect(readPulseApprovals(opts).records[cleanBranch]?.status).toBe("merged")

      // 2. Create a conflicting branch and verify merge aborts cleanly with zero data loss
      const conflictBranch = "praex/schedule/nightly/run-conflict"
      git(repoDir, ["checkout", "-b", conflictBranch])
      writeFileSync(join(repoDir, "app.txt"), "branch change\nline 2\n", "utf8")
      git(repoDir, ["add", "app.txt"])
      git(repoDir, ["commit", "-m", "Branch edit to app.txt"])

      git(repoDir, ["checkout", "main"])
      writeFileSync(join(repoDir, "app.txt"), "main conflicting change\nline 2\n", "utf8")
      git(repoDir, ["add", "app.txt"])
      git(repoDir, ["commit", "-m", "Main edit to app.txt"])

      const conflictRes = approvePulseWorktree({ dir: repoDir, branch: conflictBranch }, opts)
      expect(conflictRes.ok).toBe(false)
      if (conflictRes.ok) return
      expect(conflictRes.conflict).toBe(true)
      // Working tree must remain completely clean after conflict abort and branch preserved.
      expect(git(repoDir, ["status", "--porcelain"])).toBe("")
      expect(readFileSync(join(repoDir, "app.txt"), "utf8")).toContain("main conflicting change")
      expect(git(repoDir, ["branch", "--list", conflictBranch])).toContain(conflictBranch)

      // 3. Discard the conflicting branch and verify deletion + approvals record
      const discarded = discardPulseWorktree({ dir: repoDir, branch: conflictBranch }, opts)
      expect(discarded.ok).toBe(true)
      expect(git(repoDir, ["branch", "--list", conflictBranch])).toBe("")
      expect(readPulseApprovals(opts).records[conflictBranch]?.status).toBe("discarded")

      // 4. Oversized diff is cleanly capped at 40 KB
      const largeBranch = "praex/pulse/big-patch/run-large"
      git(repoDir, ["checkout", "-b", largeBranch])
      writeFileSync(join(repoDir, "large.txt"), "0123456789abcdef\n".repeat(4000), "utf8")
      git(repoDir, ["add", "large.txt"])
      git(repoDir, ["commit", "-m", "Large file"])
      git(repoDir, ["checkout", "main"])

      const largeDiff = getPulseRunDiff({ dir: repoDir, branch: largeBranch })
      expect(largeDiff.ok).toBe(true)
      if (!largeDiff.ok) return
      expect(largeDiff.truncated).toBe(true)
      expect(Buffer.byteLength(largeDiff.diff, "utf8")).toBeLessThanOrEqual(PULSE_MAX_DIFF_BYTES)
    } finally {
      rmSync(repoDir, { recursive: true, force: true })
      rmSync(stateRoot, { recursive: true, force: true })
    }
  })
})

describe("Praex Pulse memory CRUD, pending queue, and dream deduplication", () => {
  test("supports save, overwrite guard, edit, pin sorting, forget tombstoning, and pending approve/reject", () => {
    const root = mkdtempSync(join(tmpdir(), "praex-pulse-mem-"))
    try {
      const opts = { configRoot: join(root, "config"), dataRoot: join(root, "data"), now: 1700000001000 }
      const memoryDir = join(opts.dataRoot, "memory")

      const a = savePulseMemory({ title: "Zeta Pref", content: "Use Bun for scripts", source: "pilot" }, opts)
      const b = savePulseMemory({ title: "Alpha Rule", content: "No em dashes", source: "pilot" }, opts)
      expect(a.ok).toBe(true)
      expect(b.ok).toBe(true)

      // Silent overwrite refused
      const dup = savePulseMemory({ title: "Zeta Pref", content: "Different" }, opts)
      expect(dup.ok).toBe(false)
      if (dup.ok) return
      expect(dup.exists).toBe(true)

      // Pin Zeta so it sorts ahead of Alpha
      const pinned = togglePulseMemoryPin({ slug: "zeta-pref", pinned: true }, opts)
      expect(pinned.ok).toBe(true)
      const listed = readPulseMemories(memoryDir)
      expect(listed.map((m) => m.slug)).toEqual(["zeta-pref", "alpha-rule"])
      expect(listed[0]?.pinned).toBe(true)

      // Edit with overwrite=true preserves pinned state and updates MEMORY.md idempotently
      const edited = savePulseMemory(
        { slug: "zeta-pref", title: "Zeta Updated", content: "Always use Bun 1.4.5", overwrite: true },
        opts,
      )
      expect(edited.ok).toBe(true)
      if (!edited.ok) return
      expect(edited.memory.pinned).toBe(true)
      const indexAfterEdit = readFileSync(join(memoryDir, "MEMORY.md"), "utf8")
      expect(indexAfterEdit.match(/\(zeta-pref\.md\)/g)?.length).toBe(1)
      expect(indexAfterEdit).toContain("- [Zeta Updated](zeta-pref.md)")

      // Forget removes from MEMORY.md and tombstones the file
      const forgot = forgetPulseMemory("alpha-rule", opts)
      expect(forgot.ok).toBe(true)
      expect(readPulseMemories(memoryDir).map((m) => m.slug)).toEqual(["zeta-pref"])
      expect(readFileSync(join(memoryDir, "MEMORY.md"), "utf8")).not.toContain("alpha-rule.md")
      expect(readFileSync(join(memoryDir, "alpha-rule.md"), "utf8")).toContain("(forgotten)")

      // Pending memory proposals: approve promotes to live memory & deletes pending json; reject deletes pending json
      const pendingDir = join(memoryDir, "pending")
      mkdirSync(pendingDir, { recursive: true })
      writeFileSync(
        join(pendingDir, "prop-1.json"),
        JSON.stringify({
          id: "prop-1",
          slug: "ci-flaky-test",
          title: "Flaky CI test",
          content: "Retry socket test once on macOS runners.",
          source: "pulse",
          createdAt: 1000,
        }),
      )
      writeFileSync(
        join(pendingDir, "prop-2.json"),
        JSON.stringify({
          id: "prop-2",
          slug: "temp-noise",
          title: "Temporary noise",
          content: "Transient network hiccup.",
          source: "pulse",
          createdAt: 2000,
        }),
      )

      expect(readPendingPulseMemories(memoryDir)).toHaveLength(2)
      const approved = approvePendingPulseMemory("prop-1", opts)
      expect(approved.ok).toBe(true)
      expect(existsSync(join(pendingDir, "prop-1.json"))).toBe(false)
      expect(readPulseMemories(memoryDir).some((m) => m.slug === "ci-flaky-test")).toBe(true)

      const rejected = rejectPendingPulseMemory("prop-2", opts)
      expect(rejected.ok).toBe(true)
      expect(existsSync(join(pendingDir, "prop-2.json"))).toBe(false)
      expect(readPendingPulseMemories(memoryDir)).toHaveLength(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("dreamPulseMemories stages deduplicated proposals into pending/ ONLY without touching live memories", () => {
    const root = mkdtempSync(join(tmpdir(), "praex-pulse-dream-"))
    try {
      const opts = { configRoot: join(root, "config"), dataRoot: join(root, "data"), now: 1700000002000 }
      mkdirSync(join(opts.dataRoot, "schedule"), { recursive: true })

      // Seed one live memory that already matches a run summary.
      savePulseMemory(
        {
          title: "Existing Note",
          content: "PR #42 needs migration lock before merging.",
          source: "pilot",
        },
        opts,
      )

      writeFileSync(
        join(opts.dataRoot, "schedule", "runs.jsonl"),
        [
          JSON.stringify({
            name: "ci-watcher",
            started: 3000,
            ended: 4000,
            result: "failed",
            sessionID: "s1",
            branch: null,
            filesChanged: 0,
            summary: "Typecheck failed in packages/desktop because preload type was missing.",
          }),
          JSON.stringify({
            name: "ci-watcher",
            started: 2500,
            ended: 2900,
            result: "failed",
            sessionID: "s2",
            branch: null,
            filesChanged: 0,
            summary: "Typecheck failed in packages/desktop because preload type was missing.",
          }),
          JSON.stringify({
            name: "morning-brief",
            started: 2000,
            ended: 2400,
            result: "ok",
            sessionID: "s3",
            branch: null,
            filesChanged: 0,
            summary: "PR #42 needs migration lock before merging.",
          }),
          JSON.stringify({
            name: "leaky-run",
            started: 1500,
            ended: 1800,
            result: "ok",
            sessionID: "s4",
            branch: null,
            filesChanged: 0,
            summary: "Found credential token=ghp_1234567890abcdef1234567890 in logs.",
          }),
        ].join("\n") + "\n",
        "utf8",
      )

      const first = dreamPulseMemories(opts)
      expect(first.ok).toBe(true)
      if (!first.ok) return
      expect(first.staged).toBe(1)
      expect(first.skipped).toBe(3)
      // Live memory count must remain unchanged (only the seeded "existing-note").
      expect(readPulseMemories(join(opts.dataRoot, "memory"))).toHaveLength(1)
      expect(readPendingPulseMemories(join(opts.dataRoot, "memory"))).toHaveLength(1)

      // Also verifies ISO updatedAt timestamps written by the CLI parse cleanly.
      const isoTime = "2026-12-15T09:37:00.000Z"
      writeFileSync(
        join(opts.dataRoot, "memory", "cli-note.md"),
        `---\nname: cli-note\ntitle: CLI Note\nsource: dream\nupdatedAt: ${isoTime}\n---\n\nWritten by CLI.\n`,
        "utf8",
      )
      const cliMem = readPulseMemories(join(opts.dataRoot, "memory")).find((m) => m.slug === "cli-note")
      expect(cliMem?.updatedAt).toBe(Date.parse(isoTime))

      // Second run produces zero duplicates.
      const second = dreamPulseMemories(opts)
      expect(second.ok).toBe(true)
      if (!second.ok) return
      expect(second.staged).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("Praex Pulse trigger CRUD and filePath containment", () => {
  test("creates, toggles, removes triggers and rejects path traversal, symlinks, bad regex, and invalid cooldown", () => {
    const root = mkdtempSync(join(tmpdir(), "praex-pulse-trig-"))
    try {
      const configRoot = join(root, "config")
      const dataRoot = join(root, "data")
      const repoDir = join(root, "repo")
      const outsideDir = join(root, "outside")
      mkdirSync(repoDir, { recursive: true })
      mkdirSync(outsideDir, { recursive: true })
      writeFileSync(join(repoDir, "package.json"), "{}\n", "utf8")
      writeFileSync(join(outsideDir, "secret.txt"), "nope\n", "utf8")
      symlinkSync(join(outsideDir, "secret.txt"), join(repoDir, "escape-link.txt"))

      const opts = { configRoot, dataRoot, now: 1700000003000 }

      // Reject path traversal outside dir
      expect(
        savePulseTrigger(
          {
            name: "Evil Relative",
            type: "file-pattern",
            dir: repoDir,
            filePath: "../outside/secret.txt",
            prompt: "Inspect",
          },
          opts,
        ).ok,
      ).toBe(false)

      expect(
        savePulseTrigger(
          {
            name: "Evil Absolute",
            type: "file-pattern",
            dir: repoDir,
            filePath: "/etc/passwd",
            prompt: "Inspect",
          },
          opts,
        ).ok,
      ).toBe(false)

      expect(
        savePulseTrigger(
          {
            name: "Evil Symlink",
            type: "file-pattern",
            dir: repoDir,
            filePath: "escape-link.txt",
            prompt: "Inspect",
          },
          opts,
        ).ok,
      ).toBe(false)

      // Reject out-of-range cooldown and invalid regex
      expect(
        savePulseTrigger(
          {
            name: "Too Fast",
            type: "git-branch",
            dir: repoDir,
            prompt: "Check commits",
            cooldownSec: 10,
          },
          opts,
        ).ok,
      ).toBe(false)

      expect(
        savePulseTrigger(
          {
            name: "Bad Regex",
            type: "file-pattern",
            dir: repoDir,
            filePath: "package.json",
            pattern: "[unclosed",
            prompt: "Check deps",
          },
          opts,
        ).ok,
      ).toBe(false)

      // Valid file-pattern trigger succeeds
      const created = savePulseTrigger(
        {
          name: "Dep Watch",
          type: "file-pattern",
          dir: repoDir,
          filePath: "./package.json",
          pattern: '"dependencies"',
          prompt: "Audit newly added dependencies.",
          scope: "read-only",
          model: "praex/velox-iv",
          cooldownSec: 600,
        },
        opts,
      )
      expect(created.ok).toBe(true)
      if (!created.ok) return
      expect(created.trigger.id).toBe("dep-watch")
      expect(created.trigger.filePath).toBe("package.json")
      expect(created.trigger.enabled).toBe(true)

      const toggled = togglePulseTrigger({ id: "dep-watch", enabled: false }, opts)
      expect(toggled.ok).toBe(true)
      if (!toggled.ok) return
      expect(toggled.trigger.enabled).toBe(false)

      const removed = removePulseTrigger("dep-watch", opts)
      expect(removed.ok).toBe(true)
      expect(readPulseConfig(opts).triggers).toHaveLength(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
