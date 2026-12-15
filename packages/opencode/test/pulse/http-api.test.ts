import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Layer } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import {
  defaultPulseConfig,
  loadApprovals,
  loadPulseConfig,
  recordApproval,
  saveDaemonStatus,
  savePulseConfig,
  setPulseSecret,
} from "../../src/pulse/store"
import { proposePendingMemory, upsertMemory } from "../../src/pulse/memory"
import {
  checkRemoteDirectory,
  checkRemotePath,
  checkRemotePulseBody,
  DIRECTORY_REFUSED,
  RemoteTunnel,
} from "../../src/remote/tunnel"
import { fakePhoneVerifier } from "../../src/remote/verify"
import { appendRun, saveSchedules, type RunRecord, type Schedule } from "../../src/schedule/store"
import {
  buildPulseSnapshot,
  createPraexPulseRoute,
  type PulseHttpDeps,
  type PulseSnapshot,
} from "../../src/server/routes/instance/httpapi/pulse"

const roots: string[] = []
const tmp = (prefix = "pulse-http-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: process.env as Record<string, string> })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function makeGitRepo(prefix = "pulse-repo-"): string {
  const dir = tmp(prefix)
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.name", "Test")
  git(dir, "config", "user.email", "test@example.com")
  fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1\n")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
  return dir
}

function addPulseBranch(repo: string, branch: string, filename: string, content: string) {
  git(repo, "checkout", "-q", "-b", branch)
  fs.writeFileSync(path.join(repo, filename), content)
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", `edit ${filename}`)
  git(repo, "checkout", "-q", "main")
}

function makeDeps(nowMs = new Date(2026, 11, 15, 10, 30, 0).getTime()): PulseHttpDeps & { root: string } {
  const root = tmp("pulse-api-state-")
  return {
    root,
    configFile: path.join(root, "pulse.json"),
    secretsFile: path.join(root, "pulse-secrets.json"),
    runsFile: path.join(root, "runs.jsonl"),
    schedulesFile: path.join(root, "schedules.json"),
    approvalsFile: path.join(root, "approvals.json"),
    daemonStatusFile: path.join(root, "daemon-status.json"),
    memoryDir: path.join(root, "memory"),
    env: {},
    now: () => nowMs,
    isDaemonAlive: () => true,
    daemonPlatform: "linux",
    daemonHome: path.join(root, "home"),
  }
}

function makeHandler(deps: PulseHttpDeps) {
  const web = HttpRouter.toWebHandler(createPraexPulseRoute(deps).pipe(Layer.provide(HttpServer.layerServices)), {
    disableLogger: true,
  })
  cleanups.push(() => web.dispose())
  return web.handler
}

function stubRelay() {
  const sockets: any[] = []
  const frames: any[] = []
  const waiters: Array<{ match: (f: any) => boolean; resolve: (f: any) => void }> = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const url = new URL(req.url)
      if (srv.upgrade(req, { data: { key: url.searchParams.get("key") } } as any)) return undefined
      return new Response("no", { status: 400 })
    },
    websocket: {
      open(ws) {
        sockets.push(ws)
        ws.send(JSON.stringify({ t: "welcome", key: (ws.data as any).key }))
      },
      message(ws, msg) {
        const f = { ...JSON.parse(String(msg)), _ws: ws }
        const i = waiters.findIndex((w) => w.match(f))
        if (i >= 0) waiters.splice(i, 1)[0].resolve(f)
        else frames.push(f)
      },
      close(ws) {
        const i = sockets.indexOf(ws)
        if (i >= 0) sockets.splice(i, 1)
      },
    },
  })
  cleanups.push(() => server.stop(true))
  const next = (match: (f: any) => boolean, ms = 3000) => {
    const i = frames.findIndex(match)
    if (i >= 0) return Promise.resolve(frames.splice(i, 1)[0])
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), ms)
      waiters.push({ match, resolve: (f) => (clearTimeout(timer), resolve(f)) })
    })
  }
  return { url: `http://127.0.0.1:${server.port}`, sockets, next }
}

async function collect(relay: ReturnType<typeof stubRelay>, id: string) {
  const head = await relay.next((f) => f.id === id && (f.t === "res" || f.t === "error"))
  let body = ""
  if (head.t === "res") {
    for (;;) {
      const f = await relay.next((x) => x.id === id && (x.t === "data" || x.t === "end" || x.t === "error"))
      if (f.t !== "data") break
      body += Buffer.from(f.data, "base64").toString()
    }
  }
  return { status: head.status, headers: head.headers, body }
}

describe("Praex Pulse HTTP API", () => {
  test("GET /praex/pulse/snapshot sanitizes bridge secrets and enriches runs, daemon, and memories", async () => {
    const now = new Date(2026, 11, 15, 10, 30, 0).getTime()
    const deps = makeDeps(now)
    const schedDir = tmp("sched-dir-")
    const trigDir = tmp("trig-dir-")
    const apprDir = tmp("appr-dir-")

    const cfg = defaultPulseConfig()
    cfg.budget = { dailyBudgetUsd: 5, maxRunsPerDay: 20, defaultWatcherModel: "ollama/velox-iv" }
    cfg.triggers = [
      {
        id: "ci-watch",
        name: "CI Watch",
        enabled: true,
        type: "ci-failure",
        dir: trigDir,
        prompt: "inspect ci",
        scope: "workspace",
        cooldownSec: 300,
        createdAt: now - 10_000,
      },
    ]
    cfg.bridges = {
      telegram: {
        enabled: true,
        botTokenEnv: "PRAEX_TELEGRAM_BOT_TOKEN",
        allowedChatIds: ["111222333", "444555666"],
        defaultDir: trigDir,
        defaultScope: "workspace",
        pollIntervalSec: 5,
      },
      slack: {
        enabled: true,
        botTokenEnv: "PRAEX_SLACK_BOT_TOKEN",
        channelId: "C01PULSE99",
        allowedUserIds: ["U999SECRET"],
        defaultDir: trigDir,
        defaultScope: "read-only",
        pollIntervalSec: 15,
      },
      imap: {
        enabled: false,
        host: "imap.example.com",
        port: 993,
        username: "secret-mailbox-user@example.com",
        passwordEnv: "PRAEX_IMAP_PASSWORD",
        mailbox: "INBOX",
        subjectPrefix: "[praex]",
        allowedSenders: ["alice@example.com"],
        defaultDir: trigDir,
        defaultScope: "read-only",
        pollIntervalSec: 60,
      },
    }
    savePulseConfig(cfg, deps.configFile)

    setPulseSecret("PRAEX_TELEGRAM_BOT_TOKEN", "tg-super-secret-token-99999", deps.secretsFile)
    setPulseSecret("PRAEX_IMAP_PASSWORD", "imap-super-secret-pass-88888", deps.secretsFile)
    deps.env = { PRAEX_SLACK_BOT_TOKEN: "xoxb-super-secret-slack-77777" }

    const schedules: Schedule[] = [
      {
        name: "nightly",
        prompt: "run tests",
        at: "every day at 09:00",
        dir: schedDir,
        branch: "main",
        quiet: true,
        bin: "/usr/bin/praex",
        path: "/usr/bin",
        created: now - 50_000,
      },
    ]
    saveSchedules(schedules, deps.schedulesFile)

    recordApproval(
      {
        branch: "praex/pulse/appr-job/20261215-1000",
        dir: apprDir,
        status: "merged",
        updatedAt: now - 1000,
        mergedInto: "main",
      },
      deps.approvalsFile,
    )

    saveDaemonStatus(
      {
        pid: 4242,
        startedAt: now - 60_000,
        lastTickAt: now - 5_000,
        pollIntervalSec: 30,
        activeTriggers: 1,
        activeBridges: ["telegram"],
        todayRuns: 3,
        todayCostUsd: 0.75,
      },
      deps.daemonStatusFile,
    )

    // Append 25 runs to verify cap at 20 and newest-first order.
    for (let i = 0; i < 22; i++) {
      appendRun(
        {
          name: `older-${i}`,
          started: now - 100_000 + i * 1000,
          ended: now - 99_500 + i * 1000,
          result: "no-changes",
          exitCode: 0,
          sessionID: `ses_old_${i}`,
          branch: null,
          filesChanged: 0,
          refused: 0,
          summary: "ok",
          costUsd: 0.01,
          source: "schedule",
        },
        deps.runsFile,
      )
    }
    const enrichRuns: RunRecord[] = [
      {
        name: "nightly",
        started: now - 30_000,
        ended: now - 25_000,
        result: "ok",
        exitCode: 0,
        sessionID: "ses_sched",
        branch: "praex/schedule/nightly/20261215-1029",
        filesChanged: 2,
        refused: 0,
        summary: "fixed lint",
        costUsd: 0.25,
        source: "schedule",
      },
      {
        name: "ci-watch",
        started: now - 20_000,
        ended: now - 15_000,
        result: "ok",
        exitCode: 0,
        sessionID: "ses_trig",
        branch: "praex/pulse/ci-watch/20261215-1029",
        filesChanged: 1,
        refused: 0,
        summary: "patched workflow",
        costUsd: 0.1,
        source: "trigger",
        triggerId: "ci-watch",
      },
      {
        name: "appr-job",
        started: now - 10_000,
        ended: now - 5_000,
        result: "ok",
        exitCode: 0,
        sessionID: "ses_appr",
        branch: "praex/pulse/appr-job/20261215-1000",
        filesChanged: 3,
        refused: 0,
        summary: "merged fix",
        costUsd: 0.15,
        source: "manual",
      },
    ]
    for (const r of enrichRuns) appendRun(r, deps.runsFile)

    upsertMemory(
      { slug: "test-cmd", title: "Test Command", content: "Always run bun test", pinned: true, source: "manual" },
      { dir: deps.memoryDir },
    )
    proposePendingMemory(
      {
        id: "dream-prop-1",
        slug: "bun-path",
        title: "Bun Path",
        content: "Use bun 1.4.5 binary",
        source: "dream",
        reason: "Observed twice",
        createdAt: now - 2000,
      },
      { dir: deps.memoryDir },
    )

    const handler = makeHandler(deps)
    const res = await handler(new Request("http://localhost/praex/pulse/snapshot"))
    expect(res.status).toBe(200)
    const raw = await res.text()

    // Strict secret sanitization assertions
    expect(raw).not.toContain("tg-super-secret-token-99999")
    expect(raw).not.toContain("xoxb-super-secret-slack-77777")
    expect(raw).not.toContain("imap-super-secret-pass-88888")
    expect(raw).not.toContain("secret-mailbox-user@example.com")
    expect(raw).not.toContain("111222333")
    expect(raw).not.toContain("U999SECRET")
    expect(raw).not.toContain("alice@example.com")

    const snap = JSON.parse(raw) as PulseSnapshot
    expect(snap.budget).toEqual(cfg.budget)
    expect(snap.today.runs).toBe(25)
    expect(snap.today.costUsd).toBe(0.72)
    expect(snap.today.overBudget).toBe(true)
    expect(snap.today.reason).toContain("Daily run limit reached (25/20")
    expect(snap.daemon).toMatchObject({
      running: true,
      installed: false,
      stale: false,
      pid: 4242,
      pollIntervalSec: 30,
    })

    // Runs capped at 20, newest first, dirs resolved
    expect(snap.runs).toHaveLength(20)
    expect(snap.runs[0]!.name).toBe("appr-job")
    expect(snap.runs[0]!.dir).toBe(apprDir)
    expect(snap.runs[0]!.approvalStatus).toBe("merged")
    expect(snap.runs[1]!.name).toBe("ci-watch")
    expect(snap.runs[1]!.dir).toBe(trigDir)
    expect(snap.runs[1]!.approvalStatus).toBe("pending")
    expect(snap.runs[2]!.name).toBe("nightly")
    expect(snap.runs[2]!.dir).toBe(schedDir)
    expect(snap.runs[2]!.approvalStatus).toBe("pending")
    expect(snap.runs[3]!.approvalStatus).toBe("none")

    // Bridges sanitized shape
    expect(snap.bridges).toEqual([
      {
        kind: "telegram",
        enabled: true,
        configured: true,
        allowlistCount: 2,
        envVar: "PRAEX_TELEGRAM_BOT_TOKEN",
      },
      {
        kind: "slack",
        enabled: true,
        configured: true,
        allowlistCount: 1,
        envVar: "PRAEX_SLACK_BOT_TOKEN",
        target: "C01PULSE99",
      },
      {
        kind: "imap",
        enabled: false,
        configured: true,
        allowlistCount: 1,
        envVar: "PRAEX_IMAP_PASSWORD",
        target: "imap.example.com:993",
      },
    ])

    // Memories and pending proposals
    expect(snap.memories).toHaveLength(1)
    expect(snap.memories[0]).toMatchObject({ slug: "test-cmd", title: "Test Command", pinned: true })
    expect((snap.memories[0] as any).filePath).toBeUndefined()
    expect(snap.pendingMemories).toHaveLength(1)
    expect(snap.pendingMemories[0]).toMatchObject({ id: "dream-prop-1", slug: "bun-path", source: "dream" })
  })

  test("GET /praex/pulse/diff, POST /praex/pulse/approve, and POST /praex/pulse/discard work on real git repo", async () => {
    const repo = makeGitRepo()
    const deps = makeDeps()
    const approveBranch = "praex/pulse/fix-one/20261215-0900"
    const discardBranch = "praex/pulse/drop-two/20261215-0901"
    addPulseBranch(repo, approveBranch, "added.ts", "export const merged = true\n")
    addPulseBranch(repo, discardBranch, "trash.ts", "export const trash = true\n")

    const handler = makeHandler(deps)

    // Diff valid branch
    const diffRes = await handler(
      new Request(
        `http://localhost/praex/pulse/diff?dir=${encodeURIComponent(repo)}&branch=${encodeURIComponent(approveBranch)}`,
      ),
    )
    expect(diffRes.status).toBe(200)
    const diffBody = (await diffRes.json()) as any
    expect(diffBody.ok).toBe(true)
    expect(diffBody.baseBranch).toBe("main")
    expect(diffBody.files).toEqual(["added.ts"])
    expect(diffBody.diff).toContain("export const merged = true")

    // Diff invalid / non-Pulse branch returns 400
    const badDiff = await handler(
      new Request(`http://localhost/praex/pulse/diff?dir=${encodeURIComponent(repo)}&branch=feature/manual`),
    )
    expect(badDiff.status).toBe(400)
    expect((await badDiff.json()) as any).toMatchObject({ ok: false })

    // Approve merges branch and records approval
    const approveRes = await handler(
      new Request("http://localhost/praex/pulse/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dir: repo, branch: approveBranch }),
      }),
    )
    expect(approveRes.status).toBe(200)
    const approveBody = (await approveRes.json()) as any
    expect(approveBody.ok).toBe(true)
    expect(approveBody.mergedInto).toBe("main")
    expect(fs.existsSync(path.join(repo, "added.ts"))).toBe(true)
    expect(loadApprovals(deps.approvalsFile).records[approveBranch]?.status).toBe("merged")

    // Discard deletes branch without merging and records discarded status
    const discardRes = await handler(
      new Request("http://localhost/praex/pulse/discard", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dir: repo, branch: discardBranch }),
      }),
    )
    expect(discardRes.status).toBe(200)
    expect((await discardRes.json()) as any).toEqual({ ok: true, branch: discardBranch })
    expect(fs.existsSync(path.join(repo, "trash.ts"))).toBe(false)
    expect(git(repo, "branch", "--list", discardBranch)).toBe("")
    expect(loadApprovals(deps.approvalsFile).records[discardBranch]?.status).toBe("discarded")
  })

  test("budget, memory CRUD, dream, and trigger toggle routes validate and persist", async () => {
    const now = new Date(2026, 11, 15, 11, 0, 0).getTime()
    const deps = makeDeps(now)
    const cfg = defaultPulseConfig()
    cfg.triggers = [
      {
        id: "lint-watch",
        name: "Lint Watch",
        enabled: true,
        type: "git-branch",
        dir: deps.root,
        prompt: "check lint",
        scope: "read-only",
        cooldownSec: 60,
        createdAt: now - 5000,
      },
    ]
    savePulseConfig(cfg, deps.configFile)

    // Seed two runs with a recurring observation so /memory/dream proposes it.
    for (let i = 0; i < 2; i++) {
      appendRun(
        {
          name: `job-${i}`,
          started: now - 20_000 + i * 5000,
          ended: now - 18_000 + i * 5000,
          result: "ok",
          exitCode: 0,
          sessionID: `ses_${i}`,
          branch: null,
          filesChanged: 0,
          refused: 0,
          summary: "Always run bun run typecheck before merging changes.",
          costUsd: 0.02,
          source: "schedule",
        },
        deps.runsFile,
      )
    }

    const handler = makeHandler(deps)
    const post = (p: string, body: unknown) =>
      handler(
        new Request(`http://localhost${p}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
      )

    // Malformed JSON -> 400
    const badJson = await post("/praex/pulse/budget", "{not-json")
    expect(badJson.status).toBe(400)
    expect((await badJson.json()) as any).toMatchObject({ ok: false })

    // Budget update + validation
    const budgetOk = await post("/praex/pulse/budget", {
      dailyBudgetUsd: 2.5,
      maxRunsPerDay: 12,
      defaultWatcherModel: "ollama/velox-iv",
    })
    expect(budgetOk.status).toBe(200)
    expect((await budgetOk.json()) as any).toEqual({
      ok: true,
      budget: { dailyBudgetUsd: 2.5, maxRunsPerDay: 12, defaultWatcherModel: "ollama/velox-iv" },
    })
    expect(loadPulseConfig(deps.configFile).budget.dailyBudgetUsd).toBe(2.5)

    const budgetBad = await post("/praex/pulse/budget", { dailyBudgetUsd: -1 })
    expect(budgetBad.status).toBe(400)

    // Memory upsert, pin, forget
    const memCreate = await post("/praex/pulse/memory", {
      slug: "build-rule",
      title: "Build Rule",
      content: "Never run local frontend builds.",
      pinned: false,
      source: "manual",
    })
    expect(memCreate.status).toBe(200)
    expect((await memCreate.json()) as any).toMatchObject({
      ok: true,
      memory: { slug: "build-rule", title: "Build Rule", pinned: false },
    })

    const memPin = await post("/praex/pulse/memory/pin", { slug: "build-rule", pinned: true })
    expect(memPin.status).toBe(200)
    expect(((await memPin.json()) as any).memory.pinned).toBe(true)

    const memPinMissing = await post("/praex/pulse/memory/pin", { slug: "no-such-slug", pinned: true })
    expect(memPinMissing.status).toBe(404)

    const memForget = await post("/praex/pulse/memory/forget", { slug: "build-rule" })
    expect(memForget.status).toBe(200)
    const memForgetAgain = await post("/praex/pulse/memory/forget", { slug: "build-rule" })
    expect(memForgetAgain.status).toBe(404)

    // Dream + pending approve + pending reject
    const dreamRes = await post("/praex/pulse/memory/dream", {})
    expect(dreamRes.status).toBe(200)
    const dreamBody = (await dreamRes.json()) as any
    expect(dreamBody.ok).toBe(true)
    expect(dreamBody.proposed).toHaveLength(1)
    const propId = dreamBody.proposed[0].id as string

    const approvePending = await post("/praex/pulse/memory/pending/approve", { id: propId })
    expect(approvePending.status).toBe(200)
    expect(((await approvePending.json()) as any).memory.content).toContain("bun run typecheck")

    const extra = proposePendingMemory(
      { id: "reject-me-1", slug: "reject-me", title: "Reject Me", content: "Drop this", source: "dream" },
      { dir: deps.memoryDir },
    )
    const rejectPending = await post("/praex/pulse/memory/pending/reject", { id: extra.id })
    expect(rejectPending.status).toBe(200)
    const rejectMissing = await post("/praex/pulse/memory/pending/reject", { id: "missing-id" })
    expect(rejectMissing.status).toBe(404)

    // Trigger toggle
    const trigOff = await post("/praex/pulse/trigger/toggle", { id: "lint-watch", enabled: false })
    expect(trigOff.status).toBe(200)
    expect(((await trigOff.json()) as any).trigger.enabled).toBe(false)
    expect(loadPulseConfig(deps.configFile).triggers[0]!.enabled).toBe(false)

    const trigMissing = await post("/praex/pulse/trigger/toggle", { id: "nope", enabled: true })
    expect(trigMissing.status).toBe(404)

    expect(buildPulseSnapshot(deps).memories).toHaveLength(1)
  })
})

describe("Remote Control (/rc) tunnel security for Pulse routes", () => {
  test("unit checks block trigger creation/deletion and enforce dir scope on diff, approve, and discard", () => {
    const inScope = tmp("pulse-rc-in-")
    const outScope = tmp("pulse-rc-out-")

    // Trigger creation/deletion refused; toggle allowed
    expect(checkRemotePath("/praex/pulse/trigger", "POST").ok).toBe(false)
    expect(checkRemotePath("/praex/pulse/trigger/", "POST").ok).toBe(false)
    expect(checkRemotePath("/praex/pulse/trigger", "DELETE").ok).toBe(false)
    expect(checkRemotePath("/praex/pulse/trigger/my-watch", "DELETE").ok).toBe(false)
    expect(checkRemotePath("/praex/pulse/trigger/toggle", "POST").ok).toBe(true)

    // Snapshot, budget, memory routes allowed
    expect(checkRemotePath("/praex/pulse/snapshot", "GET").ok).toBe(true)
    expect(checkRemotePath("/praex/pulse/budget", "POST").ok).toBe(true)
    expect(checkRemotePath("/praex/pulse/memory", "POST").ok).toBe(true)
    expect(checkRemotePath("/praex/pulse/memory/dream", "POST").ok).toBe(true)

    // GET /praex/pulse/diff requires in-scope ?dir=
    expect(
      checkRemoteDirectory(
        `http://opencode.internal/praex/pulse/diff?dir=${encodeURIComponent(inScope)}&branch=praex/pulse/a/1`,
        {},
        [inScope],
        undefined,
      ),
    ).toBe(true)
    expect(
      checkRemoteDirectory(
        `http://opencode.internal/praex/pulse/diff?dir=${encodeURIComponent(outScope)}&branch=praex/pulse/a/1`,
        {},
        [inScope],
        undefined,
      ),
    ).toBe(false)
    expect(
      checkRemoteDirectory("http://opencode.internal/praex/pulse/diff?branch=praex/pulse/a/1", {}, [inScope], undefined),
    ).toBe(false)
    expect(
      checkRemoteDirectory(
        `http://opencode.internal/praex/pulse/%64iff?dir=${encodeURIComponent(outScope)}&branch=praex/pulse/a/1`,
        {},
        [inScope],
        undefined,
      ),
    ).toBe(false)

    // Body dir check for approve/discard
    expect(checkRemotePulseBody({ dir: inScope, branch: "praex/pulse/a/1" }, [inScope], undefined)).toBe(true)
    expect(checkRemotePulseBody({ dir: outScope, branch: "praex/pulse/a/1" }, [inScope], undefined)).toBe(false)
    expect(checkRemotePulseBody({ branch: "praex/pulse/a/1" }, [inScope], undefined)).toBe(false)
    expect(checkRemotePulseBody({ dir: "../relative" }, [inScope], undefined)).toBe(false)
  })

  test("end-to-end RemoteTunnel allows in-scope Pulse calls and refuses out-of-scope diff/approve/discard with 403", async () => {
    const allowedRepo = makeGitRepo("pulse-rc-allowed-")
    const forbiddenRepo = makeGitRepo("pulse-rc-forbidden-")
    const allowedApproveBranch = "praex/pulse/in-approve/20261215-1000"
    const allowedDiscardBranch = "praex/pulse/in-discard/20261215-1001"
    const forbiddenBranch = "praex/pulse/out-secret/20261215-1002"

    addPulseBranch(allowedRepo, allowedApproveBranch, "ok.ts", "export const ok = 1\n")
    addPulseBranch(allowedRepo, allowedDiscardBranch, "drop.ts", "export const drop = 1\n")
    addPulseBranch(forbiddenRepo, forbiddenBranch, "secret.ts", "export const secret = 1\n")

    const deps = makeDeps()
    const cfg = defaultPulseConfig()
    cfg.triggers = [
      {
        id: "rc-watch",
        name: "RC Watch",
        enabled: true,
        type: "git-branch",
        dir: allowedRepo,
        prompt: "check",
        scope: "read-only",
        cooldownSec: 60,
        createdAt: Date.now(),
      },
    ]
    savePulseConfig(cfg, deps.configFile)

    const handler = makeHandler(deps)
    const relay = stubRelay()
    const tunnel = new RemoteTunnel({
      relayUrl: relay.url,
      link: "praex.ai/rc",
      dispatch: (req) => handler(req),
      credential: async () => ({ token: "test:alice", uid: "alice" }),
      verifyPhone: fakePhoneVerifier,
      meta: () => ({ name: "laptop", directory: path.basename(allowedRepo) }),
      scope: () => ({ roots: [allowedRepo] }),
      onStatus: () => {},
    })
    cleanups.push(() => tunnel.stop())
    await tunnel.start()
    await relay.next((f) => f.t === "hello")

    const ws = relay.sockets[0]
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64")
    const send = (id: string, method: string, reqPath: string, body?: unknown) =>
      ws.send(
        JSON.stringify({
          t: "req",
          id,
          method,
          path: reqPath,
          headers: body === undefined ? {} : { "content-type": "application/json" },
          body: body === undefined ? undefined : b64(body),
          auth: { idToken: "test:alice" },
        }),
      )

    // 1. Snapshot works over /rc
    send("rc-snap", "GET", "/praex/pulse/snapshot")
    const snapRes = await collect(relay, "rc-snap")
    expect(snapRes.status).toBe(200)
    expect(JSON.parse(snapRes.body).triggers).toHaveLength(1)

    // 2. Budget, memory, and trigger/toggle work over /rc
    send("rc-budget", "POST", "/praex/pulse/budget", { dailyBudgetUsd: 10 })
    expect((await collect(relay, "rc-budget")).status).toBe(200)

    send("rc-mem", "POST", "/praex/pulse/memory", { title: "Remote Note", content: "Saved via phone" })
    expect((await collect(relay, "rc-mem")).status).toBe(200)

    send("rc-toggle", "POST", "/praex/pulse/trigger/toggle", { id: "rc-watch", enabled: false })
    expect((await collect(relay, "rc-toggle")).status).toBe(200)

    // 3. Trigger creation is refused (403)
    send("rc-create-trig", "POST", "/praex/pulse/trigger", { id: "evil", prompt: "sh" })
    expect((await collect(relay, "rc-create-trig")).status).toBe(403)

    // 4. Diff: allowed in scope, refused (403) outside scope or missing dir
    send(
      "rc-diff-ok",
      "GET",
      `/praex/pulse/diff?dir=${encodeURIComponent(allowedRepo)}&branch=${encodeURIComponent(allowedApproveBranch)}`,
    )
    const diffOk = await collect(relay, "rc-diff-ok")
    expect(diffOk.status).toBe(200)
    expect(JSON.parse(diffOk.body).files).toEqual(["ok.ts"])

    send(
      "rc-diff-out",
      "GET",
      `/praex/pulse/diff?dir=${encodeURIComponent(forbiddenRepo)}&branch=${encodeURIComponent(forbiddenBranch)}`,
    )
    const diffOut = await collect(relay, "rc-diff-out")
    expect(diffOut.status).toBe(403)
    expect(JSON.parse(diffOut.body).error).toBe(DIRECTORY_REFUSED)

    send("rc-diff-missing", "GET", `/praex/pulse/diff?branch=${encodeURIComponent(allowedApproveBranch)}`)
    expect((await collect(relay, "rc-diff-missing")).status).toBe(403)

    // 5. Approve & Discard: refused (403) outside scope or missing dir; allowed in scope
    send("rc-approve-out", "POST", "/praex/pulse/approve", { dir: forbiddenRepo, branch: forbiddenBranch })
    expect((await collect(relay, "rc-approve-out")).status).toBe(403)
    expect(fs.existsSync(path.join(forbiddenRepo, "secret.ts"))).toBe(false)

    send("rc-approve-missing", "POST", "/praex/pulse/approve", { branch: allowedApproveBranch })
    expect((await collect(relay, "rc-approve-missing")).status).toBe(403)

    send("rc-approve-enc", "POST", "/praex/pulse/%61pprove", { dir: forbiddenRepo, branch: forbiddenBranch })
    expect((await collect(relay, "rc-approve-enc")).status).toBe(403)

    send("rc-discard-out", "POST", "/praex/pulse/discard", { dir: forbiddenRepo, branch: forbiddenBranch })
    expect((await collect(relay, "rc-discard-out")).status).toBe(403)
    expect(git(forbiddenRepo, "branch", "--list", forbiddenBranch)).toContain(forbiddenBranch)

    // Symlink inside allowedRepo pointing to forbiddenRepo is ALSO refused (403)
    const escapeLink = path.join(allowedRepo, "escape-link")
    fs.symlinkSync(forbiddenRepo, escapeLink)
    send("rc-diff-symlink", "GET", `/praex/pulse/diff?dir=${encodeURIComponent(escapeLink)}&branch=${encodeURIComponent(forbiddenBranch)}`)
    expect((await collect(relay, "rc-diff-symlink")).status).toBe(403)
    send("rc-approve-symlink", "POST", "/praex/pulse/approve", { dir: escapeLink, branch: forbiddenBranch })
    expect((await collect(relay, "rc-approve-symlink")).status).toBe(403)
    fs.rmSync(escapeLink)

    // In-scope approve and discard succeed over /rc
    send("rc-approve-ok", "POST", "/praex/pulse/approve", { dir: allowedRepo, branch: allowedApproveBranch })
    const approveOk = await collect(relay, "rc-approve-ok")
    expect(approveOk.status).toBe(200)
    expect(JSON.parse(approveOk.body).ok).toBe(true)
    expect(fs.existsSync(path.join(allowedRepo, "ok.ts"))).toBe(true)

    send("rc-discard-ok", "POST", "/praex/pulse/discard", { dir: allowedRepo, branch: allowedDiscardBranch })
    const discardOk = await collect(relay, "rc-discard-ok")
    expect(discardOk.status).toBe(200)
    expect(JSON.parse(discardOk.body).ok).toBe(true)
    expect(git(allowedRepo, "branch", "--list", allowedDiscardBranch)).toBe("")
  })
})
