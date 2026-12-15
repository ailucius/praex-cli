import { describe, expect, test } from "bun:test"
import {
  classifyDiffLine,
  countPulsePending,
  countPulsePendingBreakdown,
  createPulseClient,
  formatPulseAge,
  formatPulseBudget,
  formatPulseCost,
  isPulseUnsupportedError,
  parsePulseSnapshot,
  PULSE_UPGRADE_MESSAGE,
  PulseApiError,
  pulseAuthHeaders,
  type PulseFetch,
  type PulseSnapshot,
} from "./pulse-api"

function sampleSnapshot(): PulseSnapshot {
  return {
    budget: {
      dailyBudgetUsd: 2,
      maxRunsPerDay: 20,
      defaultWatcherModel: "anthropic/claude-haiku-4-5",
    },
    today: {
      runs: 3,
      costUsd: 0.42,
      skipped: 1,
      overBudget: false,
    },
    daemon: {
      running: true,
      installed: true,
      stale: false,
      pid: 4210,
      lastTickAt: 1_700_000_000_000,
      pollIntervalSec: 30,
    },
    runs: [
      {
        name: "lint-watch",
        started: 1_700_000_000_000,
        ended: 1_700_000_015_000,
        result: "ok",
        sessionID: "ses_1",
        branch: "praex/pulse/lint-watch/20261215",
        filesChanged: 2,
        summary: "Fixed unused imports in header.",
        dir: "/work/repo",
        model: "anthropic/claude-haiku-4-5",
        costUsd: 0.08,
        source: "trigger",
        scope: "workspace",
        approvalStatus: "pending",
      },
      {
        name: "ci-check",
        started: 1_699_990_000_000,
        ended: 1_699_990_020_000,
        result: "ok",
        sessionID: "ses_2",
        branch: "praex/pulse/ci-check/20261214",
        filesChanged: 1,
        summary: "Updated snapshot fixture.",
        dir: "/work/repo",
        approvalStatus: "merged",
      },
      {
        name: "nightly-audit",
        started: 1_699_980_000_000,
        ended: 1_699_980_010_000,
        result: "ok",
        sessionID: null,
        branch: "praex/pulse/audit/20261214",
        filesChanged: 0,
        summary: "No changes required.",
        approvalStatus: "discarded",
      },
    ],
    triggers: [
      {
        id: "trg_1",
        name: "Watch main branch",
        enabled: true,
        type: "git-branch",
        dir: "/work/repo",
        prompt: "Check for regressions",
        scope: "workspace",
        cooldownSec: 300,
        branch: "main",
        createdAt: 1_699_900_000_000,
        lastFiredAt: 1_700_000_000_000,
      },
    ],
    bridges: [
      {
        kind: "telegram",
        enabled: true,
        configured: true,
        allowlistCount: 2,
        envVar: "PRAEX_TELEGRAM_BOT_TOKEN",
        target: "@praex_bot",
      },
      {
        kind: "slack",
        enabled: false,
        configured: false,
        allowlistCount: 0,
        envVar: "PRAEX_SLACK_BOT_TOKEN",
      },
    ],
    memories: [
      {
        slug: "deploy-rules",
        title: "Deploy rules",
        content: "Always run bun test before merging.",
        pinned: true,
        source: "manual",
        updatedAt: "2026-12-15T08:00:00Z",
      },
    ],
    pendingMemories: [
      {
        id: "pm_1",
        slug: "bun-path",
        title: "Bun binary path",
        content: "Use Bun 1.4.5 in CI and local checks.",
        source: "dream",
        createdAt: 1_700_000_000_000,
        reason: "Seen across 3 recent sessions",
      },
      {
        id: "pm_2",
        slug: "theme-tokens",
        title: "Praex accent tokens",
        content: "Use var(--accent-base) for imperial purple highlights.",
        source: "dream",
        createdAt: 1_700_000_010_000,
      },
    ],
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

describe("parsePulseSnapshot", () => {
  test("parses a complete snapshot payload", () => {
    const raw = sampleSnapshot()
    const parsed = parsePulseSnapshot(raw)
    expect(parsed.budget.dailyBudgetUsd).toBe(2)
    expect(parsed.budget.maxRunsPerDay).toBe(20)
    expect(parsed.budget.defaultWatcherModel).toBe("anthropic/claude-haiku-4-5")
    expect(parsed.today.runs).toBe(3)
    expect(parsed.daemon.running).toBe(true)
    expect(parsed.runs).toHaveLength(3)
    expect(parsed.triggers).toHaveLength(1)
    expect(parsed.bridges).toHaveLength(2)
    expect(parsed.memories).toHaveLength(1)
    expect(parsed.pendingMemories).toHaveLength(2)
  })

  test("defaults omitted arrays and normalizes unknown approvalStatus", () => {
    const parsed = parsePulseSnapshot({
      budget: { dailyBudgetUsd: null, maxRunsPerDay: null },
      today: { runs: 0, costUsd: 0, skipped: 0, overBudget: false },
      daemon: { running: false, installed: false, stale: false },
      runs: [{ name: "legacy", started: 1, ended: 2, result: "ok", sessionID: null, branch: null, filesChanged: 0, summary: "", approvalStatus: "weird" }],
    })
    expect(parsed.runs[0]?.approvalStatus).toBe("none")
    expect(parsed.triggers).toEqual([])
    expect(parsed.bridges).toEqual([])
    expect(parsed.memories).toEqual([])
    expect(parsed.pendingMemories).toEqual([])
  })

  test("throws unsupported PulseApiError on non-snapshot payloads", () => {
    expect(() => parsePulseSnapshot({ hello: "world" })).toThrow(PulseApiError)
    try {
      parsePulseSnapshot(null)
    } catch (err) {
      expect(isPulseUnsupportedError(err)).toBe(true)
      expect((err as Error).message).toBe(PULSE_UPGRADE_MESSAGE)
    }
  })
})

describe("countPulsePending", () => {
  test("counts pending runs and pending memories only", () => {
    const snap = sampleSnapshot()
    expect(countPulsePendingBreakdown(snap)).toEqual({ runs: 1, memories: 2, total: 3 })
    expect(countPulsePending(snap)).toBe(3)
  })

  test("returns zero for undefined or empty snapshots", () => {
    expect(countPulsePending(undefined)).toBe(0)
    expect(countPulsePending({ runs: [], pendingMemories: [] })).toBe(0)
  })
})

describe("formatting helpers", () => {
  test("formatPulseCost formats zero, sub-cent, and normal amounts", () => {
    expect(formatPulseCost(undefined)).toBe("$0.00")
    expect(formatPulseCost(0)).toBe("$0.00")
    expect(formatPulseCost(-1)).toBe("$0.00")
    expect(formatPulseCost(0.003)).toBe("<$0.01")
    expect(formatPulseCost(0.42)).toBe("$0.42")
    expect(formatPulseCost(12.5)).toBe("$12.50")
  })

  test("formatPulseBudget formats local-only, capped, and unlimited budgets", () => {
    expect(
      formatPulseBudget(
        { runs: 1, costUsd: 0, skipped: 0, overBudget: false },
        { dailyBudgetUsd: 0, maxRunsPerDay: null },
      ),
    ).toBe("$0.00 / $0 local-only · 1 run")

    expect(
      formatPulseBudget(
        { runs: 3, costUsd: 0.42, skipped: 0, overBudget: false },
        { dailyBudgetUsd: 2, maxRunsPerDay: 20 },
      ),
    ).toBe("$0.42 / $2 · 3/20 runs")

    expect(
      formatPulseBudget(
        { runs: 4, costUsd: 1.5, skipped: 0, overBudget: false },
        { dailyBudgetUsd: null, maxRunsPerDay: null },
      ),
    ).toBe("$1.50 / Unlimited · 4 runs")

    expect(
      formatPulseBudget(
        { runs: 2, costUsd: 0.5, skipped: 0, overBudget: false },
        { dailyBudgetUsd: 2.5, maxRunsPerDay: 10 },
      ),
    ).toBe("$0.50 / $2.50 · 2/10 runs")
  })

  test("formatPulseAge formats relative ages for numbers and ISO strings", () => {
    const now = 1_700_000_000_000
    expect(formatPulseAge(undefined, now)).toBe("")
    expect(formatPulseAge(now - 10_000, now)).toBe("just now")
    expect(formatPulseAge(now - 5 * 60_000, now)).toBe("5m ago")
    expect(formatPulseAge(now - 3 * 3_600_000, now)).toBe("3h ago")
    expect(formatPulseAge(now - 2 * 86_400_000, now)).toBe("2d ago")
    expect(formatPulseAge(new Date(now - 120_000).toISOString(), now)).toBe("2m ago")
  })

  test("classifyDiffLine classifies unified diff lines", () => {
    expect(classifyDiffLine("diff --git a/a.ts b/a.ts")).toBe("header")
    expect(classifyDiffLine("--- a/a.ts")).toBe("header")
    expect(classifyDiffLine("+++ b/a.ts")).toBe("header")
    expect(classifyDiffLine("@@ -1,3 +1,4 @@")).toBe("hunk")
    expect(classifyDiffLine("+const x = 1")).toBe("add")
    expect(classifyDiffLine("-const x = 0")).toBe("delete")
    expect(classifyDiffLine(" const y = 2")).toBe("context")
  })

  test("pulseAuthHeaders encodes credentials only when password is present", () => {
    expect(pulseAuthHeaders(undefined)).toEqual({})
    expect(pulseAuthHeaders({ username: "praex" })).toEqual({})
    expect(pulseAuthHeaders({ username: "praex", password: "secret" })).toEqual({
      Authorization: `Basic ${btoa("praex:secret")}`,
    })
  })
})

describe("createPulseClient", () => {
  test("calls every Pulse endpoint with expected URL, method, headers, and JSON body", async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = []
    const fetcher: PulseFetch = async (input, init) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      const headers = (init?.headers as Record<string, string>) ?? {}
      const body = typeof init?.body === "string" ? init.body : undefined
      calls.push({ url, method, headers, body })

      if (url.endsWith("/praex/pulse/snapshot")) return jsonResponse(sampleSnapshot())
      if (url.includes("/praex/pulse/diff?")) {
        return jsonResponse({
          ok: true,
          stat: "1 file changed",
          diff: "+hello\n-world",
          files: ["src/a.ts"],
          baseBranch: "main",
          truncated: false,
        })
      }
      if (url.endsWith("/praex/pulse/approve")) {
        return jsonResponse({ ok: true, branch: "praex/pulse/x", mergedInto: "main", commitSha: "abc1234" })
      }
      if (url.endsWith("/praex/pulse/discard")) {
        return jsonResponse({ ok: true, branch: "praex/pulse/x" })
      }
      if (url.endsWith("/praex/pulse/budget")) {
        return jsonResponse({ ok: true, budget: { dailyBudgetUsd: 10, maxRunsPerDay: 50 } })
      }
      if (url.endsWith("/praex/pulse/memory")) {
        return jsonResponse({
          ok: true,
          memory: { slug: "notes", title: "Notes", content: "Body", pinned: true },
        })
      }
      if (url.endsWith("/praex/pulse/memory/dream")) {
        return jsonResponse({ ok: true, proposed: 2 })
      }
      return jsonResponse({ ok: true })
    }

    const client = createPulseClient("http://127.0.0.1:4096/", fetcher, {
      headers: { Authorization: "Basic dGVzdDp0ZXN0" },
    })

    const snap = await client.snapshot()
    expect(snap.runs).toHaveLength(3)

    const diff = await client.diff("/work/my repo", "praex/pulse/lint/1")
    expect(diff.ok).toBe(true)
    expect(diff.files).toEqual(["src/a.ts"])

    const approved = await client.approve("/work/repo", "praex/pulse/x")
    expect(approved.ok).toBe(true)
    expect(approved.commitSha).toBe("abc1234")

    const discarded = await client.discard("/work/repo", "praex/pulse/x")
    expect(discarded.ok).toBe(true)

    const budget = await client.updateBudget({ dailyBudgetUsd: 10, maxRunsPerDay: 50, defaultWatcherModel: null })
    expect(budget.ok).toBe(true)

    const saved = await client.saveMemory({ slug: "notes", title: "Notes", content: "Body", pinned: true })
    expect(saved.ok).toBe(true)
    expect(saved.memory?.slug).toBe("notes")

    expect((await client.pinMemory("notes", false)).ok).toBe(true)
    expect((await client.forgetMemory("notes")).ok).toBe(true)
    expect((await client.approvePendingMemory("pm_1")).ok).toBe(true)
    expect((await client.approvePendingMemory("pm_2", true)).ok).toBe(true)
    expect((await client.rejectPendingMemory("pm_3")).ok).toBe(true)
    expect((await client.dreamMemories()).proposed).toBe(2)
    expect((await client.toggleTrigger("trg_1", false)).ok).toBe(true)

    expect(calls[0]).toEqual({
      url: "http://127.0.0.1:4096/praex/pulse/snapshot",
      method: "GET",
      headers: { Authorization: "Basic dGVzdDp0ZXN0" },
      body: undefined,
    })
    expect(calls[1]?.url).toBe(
      "http://127.0.0.1:4096/praex/pulse/diff?dir=%2Fwork%2Fmy%20repo&branch=praex%2Fpulse%2Flint%2F1",
    )
    expect(calls[2]?.method).toBe("POST")
    expect(JSON.parse(calls[2]!.body!)).toEqual({ dir: "/work/repo", branch: "praex/pulse/x" })
    expect(JSON.parse(calls[3]!.body!)).toEqual({ dir: "/work/repo", branch: "praex/pulse/x" })
    expect(JSON.parse(calls[4]!.body!)).toEqual({
      dailyBudgetUsd: 10,
      maxRunsPerDay: 50,
      defaultWatcherModel: null,
    })
    expect(JSON.parse(calls[5]!.body!)).toEqual({ slug: "notes", title: "Notes", content: "Body", pinned: true })
    expect(JSON.parse(calls[6]!.body!)).toEqual({ slug: "notes", pinned: false })
    expect(JSON.parse(calls[7]!.body!)).toEqual({ slug: "notes" })
    expect(JSON.parse(calls[8]!.body!)).toEqual({ id: "pm_1" })
    expect(JSON.parse(calls[9]!.body!)).toEqual({ id: "pm_2", overwrite: true })
    expect(JSON.parse(calls[10]!.body!)).toEqual({ id: "pm_3" })
    expect(calls[11]?.url).toBe("http://127.0.0.1:4096/praex/pulse/memory/dream")
    expect(JSON.parse(calls[12]!.body!)).toEqual({ id: "trg_1", enabled: false })
  })

  test("degrades gracefully on 404 from older servers", async () => {
    const fetcher: PulseFetch = async () => new Response("Not Found", { status: 404 })
    const client = createPulseClient("http://127.0.0.1:4096", fetcher)

    let snapshotErr: unknown
    try {
      await client.snapshot()
    } catch (err) {
      snapshotErr = err
    }
    expect(snapshotErr).toBeInstanceOf(PulseApiError)
    expect(isPulseUnsupportedError(snapshotErr)).toBe(true)
    expect((snapshotErr as PulseApiError).status).toBe(404)
    expect((snapshotErr as PulseApiError).message).toBe(PULSE_UPGRADE_MESSAGE)

    let actionErr: unknown
    try {
      await client.dreamMemories()
    } catch (err) {
      actionErr = err
    }
    expect(isPulseUnsupportedError(actionErr)).toBe(true)
    expect((actionErr as PulseApiError).message).toBe(PULSE_UPGRADE_MESSAGE)
  })

  test("treats HTML SPA fallback responses as unsupported older server", async () => {
    const fetcher: PulseFetch = async () =>
      new Response("<!doctype html><html><body>App</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      })
    const client = createPulseClient("https://rc.praex.ai", fetcher)

    let caught: unknown
    try {
      await client.snapshot()
    } catch (err) {
      caught = err
    }
    expect(isPulseUnsupportedError(caught)).toBe(true)
    expect((caught as Error).message).toBe(PULSE_UPGRADE_MESSAGE)
  })

  test("preserves structured conflict payloads on non-200 action responses", async () => {
    const fetcher: PulseFetch = async () =>
      jsonResponse(
        {
          ok: false,
          branch: "praex/pulse/x",
          conflict: true,
          error: "Merge conflict in src/app.ts",
        },
        409,
      )
    const client = createPulseClient("http://127.0.0.1:4096", fetcher)
    const res = await client.approve("/work/repo", "praex/pulse/x")
    expect(res.ok).toBe(false)
    expect(res.conflict).toBe(true)
    expect(res.error).toBe("Merge conflict in src/app.ts")
  })

  test("surfaces server error messages and network failures cleanly", async () => {
    const serverErrClient = createPulseClient("http://127.0.0.1:4096", async () =>
      jsonResponse({ error: "Database locked" }, 500),
    )
    await expect(serverErrClient.snapshot()).rejects.toThrow("Database locked")

    const networkErrClient = createPulseClient("http://127.0.0.1:4096", async () => {
      throw new Error("Connection refused")
    })
    await expect(networkErrClient.snapshot()).rejects.toThrow("Connection refused")
  })
})
