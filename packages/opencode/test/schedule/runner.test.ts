import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  noticeText,
  procList,
  realSpawnRun,
  REASON_MAX,
  runArgs,
  runSchedule,
  HUNG_LOCK_MS,
  isScheduleRun,
  STALE_LOCK_MS,
  TIME_LIMIT_MS,
  type RunDeps,
  type SpawnRun,
} from "../../src/schedule/runner"
import { readRuns, type RunRecord, type Schedule } from "../../src/schedule/store"

const roots: string[] = []
const tmp = (p = "schedule-runner-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), p))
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

function makeRepo() {
  const dir = tmp("schedule-repo-")
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.name", "T")
  git(dir, "config", "user.email", "t@example.com")
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n")
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules\n")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
  return dir
}

const NOW = new Date(2026, 11, 10, 9, 5, 0).getTime()

function sched(dir: string, over: Partial<Schedule> = {}): Schedule {
  return {
    name: "nightly",
    prompt: "fix the flaky test\nand more",
    at: "every day at 09:00",
    dir,
    branch: "main",
    quiet: false,
    bin: "/usr/bin/praex",
    path: "/usr/bin",
    created: 1,
    ...over,
  }
}

function setup(spawnRun: SpawnRun, over: Partial<RunDeps> = {}) {
  const root = tmp("schedule-state-")
  const notices: { title: string; body: string }[] = []
  const deps: RunDeps = {
    now: () => NOW,
    spawnRun,
    notify: (title, body) => notices.push({ title, body }),
    trusted: () => false,
    isAlive: () => false,
    paths: { runs: path.join(root, "runs.jsonl"), locks: path.join(root, "locks"), worktrees: path.join(root, "worktrees") },
    ...over,
  }
  return { deps, notices, root }
}

const text = (t: string) => JSON.stringify({ type: "text", timestamp: 1, sessionID: "ses_1", part: { text: t } })
const refused = () => JSON.stringify({ type: "permission.refused", sessionID: "ses_1", permission: "bash", patterns: ["git push*"], kind: "denied" })

describe("pure helpers", () => {
  test("time limit", () => expect(TIME_LIMIT_MS).toBe(3600000))

  test("isScheduleRun matches only `schedule run <name>` with that exact name", () => {
    expect(isScheduleRun("/usr/local/bin/praex schedule run nightly", "nightly")).toBe(true)
    expect(isScheduleRun("C:\\Users\\u\\praex.exe  schedule   run nightly", "nightly")).toBe(true)
    expect(isScheduleRun("praex schedule run nightly-2", "nightly")).toBe(false)
    expect(isScheduleRun("praex schedule run", "nightly")).toBe(false)
    expect(isScheduleRun("praex run nightly", "nightly")).toBe(false)
    expect(isScheduleRun("vim schedule run nightly.md", "nightly")).toBe(false)
  })

  test("runArgs", () => {
    const s = sched("/r")
    expect(runArgs(s, "/w", false)).toEqual(["run", "--dir", "/w", "--format", "json", "--title", "Scheduled: nightly", "--", "fix the flaky test\nand more"])
    expect(runArgs({ ...s, model: "praex/faber" }, "/w", true)).toEqual([
      "run", "--dir", "/w", "--format", "json", "--title", "Scheduled: nightly", "--model", "praex/faber", "--trust-workspace",
      "--", "fix the flaky test\nand more",
    ])
    expect(runArgs({ ...s, prompt: "--flag-looking prompt" }, "/w", false)).toEqual([
      "run", "--dir", "/w", "--format", "json", "--title", "Scheduled: nightly", "--", "--flag-looking prompt",
    ])
    expect(runArgs({ ...s, prompt: "/review src lib" }, "/w", false)).toEqual([
      "run", "--dir", "/w", "--format", "json", "--title", "Scheduled: nightly", "--command", "review", "--", "src", "lib",
    ])
    expect(runArgs({ ...s, prompt: "/review" }, "/w", false)).toEqual([
      "run", "--dir", "/w", "--format", "json", "--title", "Scheduled: nightly", "--command", "review",
    ])
  })

  test("noticeText", () => {
    const base: RunRecord = { name: "n", started: 1, ended: 2, result: "ok", exitCode: 0, sessionID: null, branch: "praex/schedule/n/1", filesChanged: 2, refused: 0, summary: "" }
    expect(noticeText(base)).toEqual({ title: "Praex: n", body: "Done: 2 files changed on praex/schedule/n/1" })
    expect(noticeText({ ...base, filesChanged: 1 }).body).toBe("Done: 1 file changed on praex/schedule/n/1")
    expect(noticeText({ ...base, result: "no-changes" }).body).toBe("No changes")
    expect(noticeText({ ...base, result: "failed", reason: "praex exited with code 1" }).body).toBe("Failed: praex exited with code 1")
    expect(noticeText({ ...base, result: "timeout" }).body).toBe("Timed out after 60 min")
    expect(noticeText({ ...base, result: "skipped" }).body).toBe("Skipped: previous run still going")
    expect(noticeText({ ...base, refused: 1 }).body).toBe("Done: 2 files changed on praex/schedule/n/1, 1 action refused")
    expect(noticeText({ ...base, result: "no-changes", refused: 3 }).body).toBe("No changes, 3 actions refused")
  })
})

describe("runSchedule", () => {
  test("changes are committed to a run branch", async () => {
    const repo = makeRepo()
    const { deps, notices, root } = setup(async (o) => {
      fs.writeFileSync(path.join(o.cwd, "a.txt"), "two\n")
      fs.writeFileSync(path.join(o.cwd, "b.txt"), "new\n")
      o.onLine("not json at all")
      o.onLine(text("first"))
      o.onLine(text("x".repeat(400)))
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("ok")
    expect(rec.branch).toBe("praex/schedule/nightly/20261210-0905")
    expect(rec.filesChanged).toBe(2)
    expect(rec.sessionID).toBe("ses_1")
    expect(rec.summary).toBe("x".repeat(300))
    expect(git(repo, "log", "-1", "--format=%s", rec.branch!)).toBe("praex schedule nightly: fix the flaky test")
    expect(git(repo, "rev-list", "--count", `main..${rec.branch}`)).toBe("1")
    expect(readRuns({ file: deps.paths.runs })).toHaveLength(1)
    expect(notices).toEqual([{ title: "Praex: nightly", body: "Done: 2 files changed on praex/schedule/nightly/20261210-0905" }])
    expect(fs.existsSync(path.join(root, "locks", "nightly.lock"))).toBe(false)
  })

  test("agent's own commits are kept", async () => {
    const repo = makeRepo()
    const { deps } = setup(async (o) => {
      fs.writeFileSync(path.join(o.cwd, "c.txt"), "c\n")
      git(o.cwd, "add", "-A")
      git(o.cwd, "-c", "user.name=A", "-c", "user.email=a@x.y", "commit", "-q", "-m", "agent commit")
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("ok")
    expect(rec.filesChanged).toBe(1)
    expect(git(repo, "rev-list", "--count", `main..${rec.branch}`)).toBe("1")
    expect(git(repo, "log", "-1", "--format=%s", rec.branch!)).toBe("agent commit")
  })

  test("no changes deletes the branch and keeps the worktree", async () => {
    const repo = makeRepo()
    const { deps, notices, root } = setup(async () => ({ code: 0, timedOut: false }))
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("no-changes")
    expect(rec.branch).toBeNull()
    expect(git(repo, "branch", "--list", "praex/schedule/*")).toBe("")
    expect(fs.existsSync(path.join(root, "worktrees", "nightly"))).toBe(true)
    expect(notices[0].body).toBe("No changes")
  })

  test("second run reuses the worktree", async () => {
    const repo = makeRepo()
    let n = 0
    const { deps, root } = setup(async (o) => {
      n++
      if (n === 1) {
        fs.writeFileSync(path.join(o.cwd, "leftover.txt"), "x")
        fs.mkdirSync(path.join(o.cwd, "node_modules"), { recursive: true })
        fs.writeFileSync(path.join(o.cwd, "node_modules", "x"), "x")
        return { code: 0, timedOut: false }
      }
      expect(fs.existsSync(path.join(o.cwd, "node_modules", "x"))).toBe(true)
      expect(fs.existsSync(path.join(o.cwd, "leftover.txt"))).toBe(false)
      expect(git(o.cwd, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "main"))
      return { code: 0, timedOut: false }
    })
    const first = await runSchedule(sched(repo), deps)
    expect(first.result).toBe("ok")
    // main moves on between runs
    fs.writeFileSync(path.join(repo, "m.txt"), "m")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "move")
    deps.now = () => NOW + 120000
    const second = await runSchedule(sched(repo), deps)
    expect(second.result).toBe("no-changes")
    expect(n).toBe(2)
    expect(fs.existsSync(path.join(root, "worktrees", "nightly"))).toBe(true)
  })

  test("user's checkout is untouched", async () => {
    const repo = makeRepo()
    fs.writeFileSync(path.join(repo, "a.txt"), "my uncommitted edit\n")
    const before = git(repo, "status", "--porcelain")
    const { deps } = setup(async (o) => {
      fs.writeFileSync(path.join(o.cwd, "a.txt"), "agent edit\n")
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("ok")
    expect(git(repo, "status", "--porcelain")).toBe(before)
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("my uncommitted edit\n")
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main")
  })

  test("live lock skips, dead lock is taken over", async () => {
    const repo = makeRepo()
    let spawned = 0
    const { deps, notices, root } = setup(async () => {
      spawned++
      return { code: 0, timedOut: false }
    }, { isAlive: () => true })
    fs.mkdirSync(path.join(root, "locks"), { recursive: true })
    const lock = path.join(root, "locks", "nightly.lock")
    fs.writeFileSync(lock, JSON.stringify({ pid: 99999, started: NOW - 60_000 }))
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("skipped")
    expect(rec.reason).toBe("previous run still going")
    expect(spawned).toBe(0)
    expect(notices[0].body).toBe("Skipped: previous run still going")
    expect(readRuns({ file: deps.paths.runs })[0].result).toBe("skipped")
    expect(fs.existsSync(lock)).toBe(true)

    deps.isAlive = () => false
    const rec2 = await runSchedule(sched(repo), deps)
    expect(rec2.result).toBe("no-changes")
    expect(spawned).toBe(1)
    expect(fs.existsSync(lock)).toBe(false)
    // the dead lock's run never finished: it gets a failed "interrupted" line at its own start
    const runs = readRuns({ file: deps.paths.runs })
    expect(runs.map((r) => r.result)).toEqual(["no-changes", "failed", "skipped"])
    expect(runs[1]).toMatchObject({ started: NOW - 60_000, result: "failed", reason: "interrupted" })
  })

  test("an old lock with a live pid is stale: taken over, interrupted line written", async () => {
    const repo = makeRepo()
    let spawned = 0
    const { deps, root } = setup(async () => {
      spawned++
      return { code: 0, timedOut: false }
    }, { isAlive: () => true })
    fs.mkdirSync(path.join(root, "locks"), { recursive: true })
    const lock = path.join(root, "locks", "nightly.lock")
    const old = NOW - STALE_LOCK_MS - 1000
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, started: old }))
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("no-changes")
    expect(spawned).toBe(1)
    expect(fs.existsSync(lock)).toBe(false)
    const runs = readRuns({ file: deps.paths.runs })
    expect(runs).toHaveLength(2)
    expect(runs[1]).toMatchObject({ name: "nightly", started: old, result: "failed", reason: "interrupted" })
  })

  test("a lock just under the stale age with a live pid still skips", async () => {
    const repo = makeRepo()
    const { deps, root } = setup(async () => ({ code: 0, timedOut: false }), { isAlive: () => true })
    fs.mkdirSync(path.join(root, "locks"), { recursive: true })
    fs.writeFileSync(path.join(root, "locks", "nightly.lock"), JSON.stringify({ pid: 4242, started: NOW - STALE_LOCK_MS + 1000 }))
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("skipped")
    expect(readRuns({ file: deps.paths.runs })).toHaveLength(1)
  })

  test("a lock past the stale age is kept when the live pid's command line is that run (a run stretched by sleep)", async () => {
    const repo = makeRepo()
    let spawned = 0
    const { deps, root } = setup(
      async () => {
        spawned++
        return { code: 0, timedOut: false }
      },
      { isAlive: () => true, cmdline: () => "/usr/local/bin/praex schedule run nightly" },
    )
    fs.mkdirSync(path.join(root, "locks"), { recursive: true })
    fs.writeFileSync(path.join(root, "locks", "nightly.lock"), JSON.stringify({ pid: 4242, started: NOW - STALE_LOCK_MS - 60_000 }))
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("skipped")
    expect(spawned).toBe(0)
  })

  test("a live pid running something else is a reused pid: the lock is taken over even when recent", async () => {
    const repo = makeRepo()
    const { deps, root } = setup(async () => ({ code: 0, timedOut: false }), {
      isAlive: () => true,
      cmdline: () => "/usr/bin/vim notes.txt",
    })
    fs.mkdirSync(path.join(root, "locks"), { recursive: true })
    fs.writeFileSync(path.join(root, "locks", "nightly.lock"), JSON.stringify({ pid: 4242, started: NOW - 60_000 }))
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("no-changes")
    expect(readRuns({ file: deps.paths.runs })[1]).toMatchObject({ result: "failed", reason: "interrupted" })
  })

  test("another schedule's run with the same pid does not count: the name must match", async () => {
    const repo = makeRepo()
    const { deps, root } = setup(async () => ({ code: 0, timedOut: false }), {
      isAlive: () => true,
      cmdline: () => "praex schedule run nightly-2",
    })
    fs.mkdirSync(path.join(root, "locks"), { recursive: true })
    fs.writeFileSync(path.join(root, "locks", "nightly.lock"), JSON.stringify({ pid: 4242, started: NOW - 60_000 }))
    expect((await runSchedule(sched(repo), deps)).result).toBe("no-changes")
  })

  test("past the hard limit even a matching command line is taken over (a hung run)", async () => {
    const repo = makeRepo()
    const { deps, root } = setup(async () => ({ code: 0, timedOut: false }), {
      isAlive: () => true,
      cmdline: () => "praex schedule run nightly",
    })
    fs.mkdirSync(path.join(root, "locks"), { recursive: true })
    fs.writeFileSync(path.join(root, "locks", "nightly.lock"), JSON.stringify({ pid: 4242, started: NOW - HUNG_LOCK_MS - 1000 }))
    expect((await runSchedule(sched(repo), deps)).result).toBe("no-changes")
  })

  test("a lock holding our own pid or our parent's is a reused pid: taken over", async () => {
    for (const pid of [process.pid, process.ppid]) {
      const repo = makeRepo()
      const { deps, root } = setup(async () => ({ code: 0, timedOut: false }), {
        isAlive: () => true,
        cmdline: () => "praex schedule run nightly",
      })
      fs.mkdirSync(path.join(root, "locks"), { recursive: true })
      fs.writeFileSync(path.join(root, "locks", "nightly.lock"), JSON.stringify({ pid, started: NOW - 60_000 }))
      expect((await runSchedule(sched(repo), deps)).result).toBe("no-changes")
    }
  })

  test("a run removes only its own lock: a lock another run took over meanwhile stays", async () => {
    const repo = makeRepo()
    let lockFile = ""
    const { deps, root } = setup(async () => {
      fs.writeFileSync(lockFile, JSON.stringify({ pid: 777, started: NOW + 1 }))
      return { code: 0, timedOut: false }
    })
    lockFile = path.join(root, "locks", "nightly.lock")
    await runSchedule(sched(repo), deps)
    expect(JSON.parse(fs.readFileSync(lockFile, "utf8"))).toEqual({ pid: 777, started: NOW + 1 })
  })

  test("quiet skips the notice", async () => {
    const repo = makeRepo()
    const { deps, notices } = setup(async () => ({ code: 0, timedOut: false }))
    await runSchedule(sched(repo, { quiet: true }), deps)
    expect(notices).toEqual([])
  })

  test("missing folder, non repo, missing branch", async () => {
    const repo = makeRepo()
    const { deps, notices } = setup(async () => ({ code: 0, timedOut: false }))
    const gone = path.join(tmp(), "nope")
    const a = await runSchedule(sched(gone), deps)
    expect(a.result).toBe("failed")
    expect(a.reason).toBe(`folder not found: ${gone}`)
    const plain = tmp()
    const b = await runSchedule(sched(plain), deps)
    expect(b.reason).toBe(`not a git repository: ${plain}`)
    const c = await runSchedule(sched(repo, { branch: "nope" }), deps)
    expect(c.reason).toBe("branch not found: nope")
    expect(c.result).toBe("failed")
    expect(readRuns({ file: deps.paths.runs })).toHaveLength(3)
    expect(notices[2].body).toBe("Failed: branch not found: nope")
  })

  test("timeout", async () => {
    const repo = makeRepo()
    const { deps, notices } = setup(async () => ({ code: null, timedOut: true }))
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("timeout")
    expect(notices[0].body).toBe("Timed out after 60 min")
  })

  test("child exit 1 keeps changes", async () => {
    const repo = makeRepo()
    const { deps, notices } = setup(async (o) => {
      fs.writeFileSync(path.join(o.cwd, "w.txt"), "work")
      return { code: 1, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("failed")
    expect(rec.exitCode).toBe(1)
    expect(rec.reason).toBe("praex exited with code 1")
    expect(rec.branch).toBe("praex/schedule/nightly/20261210-0905")
    expect(git(repo, "rev-list", "--count", `main..${rec.branch}`)).toBe("1")
    expect(notices[0].body).toBe("Failed: praex exited with code 1")
  })

  test("refused count", async () => {
    const repo = makeRepo()
    const { deps, notices } = setup(async (o) => {
      fs.writeFileSync(path.join(o.cwd, "w.txt"), "work")
      o.onLine(refused())
      o.onLine(refused())
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.refused).toBe(2)
    expect(notices[0].body.endsWith(", 2 actions refused")).toBe(true)
  })

  test("child gets env and args", async () => {
    const repo = makeRepo()
    let seen: Parameters<SpawnRun>[0] | undefined
    const { deps, root } = setup(async (o) => {
      seen = o
      return { code: 0, timedOut: false }
    })
    await runSchedule(sched(repo, { path: "/custom/bin" }), deps, 1234)
    expect(seen!.bin).toBe("/usr/bin/praex")
    expect(seen!.cwd).toBe(path.join(root, "worktrees", "nightly"))
    expect(seen!.env.PATH).toBe("/custom/bin")
    expect(seen!.env.PRAEX_SESSION_SOURCE).toBe("schedule:nightly")
    expect(seen!.timeoutMs).toBe(1234)
    expect(seen!.args.slice(0, 3)).toEqual(["run", "--dir", seen!.cwd])
  })

  test("a throwing dependency still leaves a history line and a notice", async () => {
    const repo = makeRepo()
    const { deps, notices, root } = setup(async () => ({ code: 0, timedOut: false }), {
      trusted: () => {
        throw new Error("trust store broke\nsecond line")
      },
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("failed")
    expect(rec.reason).toBe("trust store broke")
    expect(readRuns({ file: deps.paths.runs })[0].reason).toBe("trust store broke")
    expect(notices[0].body).toBe("Failed: trust store broke")
    expect(fs.existsSync(path.join(root, "locks", "nightly.lock"))).toBe(false)
  })

  test("a failing pre-commit hook does not drop the work", async () => {
    const repo = makeRepo()
    const hook = path.join(repo, ".git", "hooks", "pre-commit")
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    fs.writeFileSync(path.join(repo, ".git", "hooks", "commit-msg"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const { deps } = setup(async (o) => {
      fs.writeFileSync(path.join(o.cwd, "c.txt"), "c\n")
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("ok")
    expect(rec.branch).not.toBeNull()
    expect(git(repo, "show", `${rec.branch}:c.txt`)).toBe("c")
  })

  test("no git identity falls back to Praex", async () => {
    const repo = makeRepo()
    git(repo, "config", "--unset", "user.name")
    git(repo, "config", "--unset", "user.email")
    const home = tmp("schedule-home-")
    const empty = path.join(home, "gitconfig")
    fs.writeFileSync(empty, "")
    const saved = { HOME: process.env.HOME, G: process.env.GIT_CONFIG_GLOBAL, S: process.env.GIT_CONFIG_NOSYSTEM }
    process.env.HOME = home
    process.env.GIT_CONFIG_GLOBAL = empty
    process.env.GIT_CONFIG_NOSYSTEM = "1"
    try {
      const { deps } = setup(async (o) => {
        fs.writeFileSync(path.join(o.cwd, "w.txt"), "work")
        return { code: 0, timedOut: false }
      })
      const rec = await runSchedule(sched(repo), deps)
      expect(rec.result).toBe("ok")
      expect(git(repo, "log", "-1", "--format=%an <%ae>", rec.branch!)).toBe("Praex <noreply@praex.ai>")
    } finally {
      for (const [k, v] of [["HOME", saved.HOME], ["GIT_CONFIG_GLOBAL", saved.G], ["GIT_CONFIG_NOSYSTEM", saved.S]] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})

describe("runSchedule save step and branches", () => {
  const wtGitDir = (wt: string) => path.resolve(wt, git(wt, "rev-parse", "--git-dir"))

  test("a deleted working copy folder is set up again on the next run", async () => {
    const repo = makeRepo()
    const { deps, root } = setup(async () => ({ code: 0, timedOut: false }))
    expect((await runSchedule(sched(repo), deps)).result).toBe("no-changes")
    const wt = path.join(root, "worktrees", "nightly")
    fs.rmSync(wt, { recursive: true, force: true })
    deps.now = () => NOW + 120000
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.reason ?? "").not.toContain("already registered")
    expect(rec.result).toBe("no-changes")
    expect(fs.existsSync(path.join(wt, ".git"))).toBe(true)
  })

  test("a stale Git index lock with no pending work is cleared and the next run goes on", async () => {
    const repo = makeRepo()
    let n = 0
    const { deps, root } = setup(async (o) => {
      n++
      if (n === 2) fs.writeFileSync(path.join(o.cwd, "w.txt"), "work")
      return { code: 0, timedOut: false }
    })
    expect((await runSchedule(sched(repo), deps)).result).toBe("no-changes")
    const wt = path.join(root, "worktrees", "nightly")
    fs.writeFileSync(path.join(wtGitDir(wt), "index.lock"), "")
    deps.now = () => NOW + 120000
    const rec = await runSchedule(sched(repo), deps)
    expect(fs.existsSync(path.join(wtGitDir(wt), "index.lock"))).toBe(false)
    expect(n).toBe(2)
    expect(rec.result).toBe("ok")
    expect(git(repo, "show", `${rec.branch}:w.txt`)).toBe("work")
  })

  test("a failed save protects staged, unstaged and untracked bytes across three more triggers", async () => {
    const repo = makeRepo()
    let starts = 0
    const { deps, root } = setup(async ({ cwd }) => {
      starts++
      fs.writeFileSync(path.join(cwd, "a.txt"), "staged")
      git(cwd, "add", "a.txt")
      fs.writeFileSync(path.join(cwd, "a.txt"), "unstaged")
      fs.writeFileSync(path.join(cwd, "new.bin"), Uint8Array.from([0, 255, 10]))
      fs.writeFileSync(path.join(wtGitDir(cwd), "index.lock"), "lock")
      return { code: 0, timedOut: false }
    })
    const wt = path.join(root, "worktrees", "nightly")
    expect((await runSchedule(sched(repo), deps)).result).toBe("failed")
    fs.unlinkSync(path.join(wtGitDir(wt), "index.lock"))
    for (let i = 1; i <= 3; i++) {
      deps.now = () => NOW + i * 60000
      const next = await runSchedule(sched(repo), deps)
      expect(next.result).toBe("failed")
      expect(next.reason).toContain(wt)
      expect(starts).toBe(1)
      expect(git(wt, "show", ":a.txt")).toBe("staged")
      expect(fs.readFileSync(path.join(wt, "a.txt"), "utf8")).toBe("unstaged")
      expect([...fs.readFileSync(path.join(wt, "new.bin"))]).toEqual([0, 255, 10])
    }
  })

  test("a reused name cannot run in another project's working copy", async () => {
    const { deps } = setup(async () => ({ code: 0, timedOut: false }))
    expect((await runSchedule(sched(makeRepo()), deps)).result).toBe("no-changes")
    const next = await runSchedule(sched(makeRepo()), deps)
    expect(next.result).toBe("failed")
    expect(next.reason).toContain("repository")
  })

  test("a second trigger at the same instant cannot enter the first run", async () => {
    const repo = makeRepo()
    let starts = 0
    const pending = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const { deps } = setup(async () => {
      starts++
      entered.resolve()
      if (starts === 1) await pending.promise
      return { code: 0, timedOut: false }
    })
    const first = runSchedule(sched(repo), deps)
    await entered.promise
    const second = await runSchedule(sched(repo), deps)
    pending.resolve()
    expect((await first).result).toBe("no-changes")
    expect(second.result).toBe("skipped")
    expect(starts).toBe(1)
  })

  test("a history error is reported even when quiet, with the result branch preserved", async () => {
    const repo = makeRepo()
    const { deps, notices } = setup(async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, "a.txt"), "kept")
      return { code: 0, timedOut: false }
    })
    fs.mkdirSync(deps.paths.runs, { recursive: true })
    const rec = await runSchedule(sched(repo, { quiet: true }), deps)
    expect(rec.result).toBe("failed")
    expect(rec.reason).toContain("history")
    expect(git(repo, "show", `${rec.branch}:a.txt`)).toBe("kept")
    expect(notices).toHaveLength(0)
  })

  test("a child error cannot be reported as no changes just because the process exited zero", async () => {
    const { deps } = setup(async ({ onLine }) => {
      onLine(JSON.stringify({ type: "error", error: { message: "connection lost" } }))
      return { code: 0, timedOut: false }
    })
    expect(await runSchedule(sched(makeRepo()), deps)).toMatchObject({ result: "failed", reason: "connection lost", exitCode: 0 })
  })

  test("a failing git add fails the run with git's error and leaves the work in place", async () => {
    const repo = makeRepo()
    const { deps, notices, root } = setup(async (o) => {
      fs.writeFileSync(path.join(o.cwd, "a.txt"), "changed\n")
      // a git killed mid-run (the timeout kill) leaves this behind
      fs.writeFileSync(path.join(wtGitDir(o.cwd), "index.lock"), "")
      return { code: null, timedOut: true }
    })
    const rec = await runSchedule(sched(repo), deps)
    const wt = path.join(root, "worktrees", "nightly")
    expect(rec.result).toBe("failed")
    expect(rec.reason).toContain("index.lock")
    expect(rec.reason).toContain(`(the work is left in ${wt})`)
    expect(rec.branch).toBeNull()
    expect(fs.readFileSync(path.join(wt, "a.txt"), "utf8")).toBe("changed\n")
    expect(notices[0].body.startsWith("Failed: ")).toBe(true)
    expect(notices[0].body).toContain("index.lock")
  })

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable file fails git add: failed, not no-changes", async () => {
    const repo = makeRepo()
    const { deps, root } = setup(async (o) => {
      fs.writeFileSync(path.join(o.cwd, "b.txt"), "kept\n")
      fs.writeFileSync(path.join(o.cwd, "secret.txt"), "x", { mode: 0o000 })
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    const wt = path.join(root, "worktrees", "nightly")
    try {
      expect(rec.result).toBe("failed")
      expect(rec.reason).toContain("the work is left in")
      expect(fs.readFileSync(path.join(wt, "b.txt"), "utf8")).toBe("kept\n")
    } finally {
      fs.chmodSync(path.join(wt, "secret.txt"), 0o600)
    }
  })

  test("commit.gpgsign=true with no signer does not fail the save commit", async () => {
    const repo = makeRepo()
    git(repo, "config", "commit.gpgsign", "true")
    git(repo, "config", "gpg.program", path.join(tmp(), "no-such-gpg"))
    const { deps } = setup(async (o) => {
      fs.writeFileSync(path.join(o.cwd, "s.txt"), "signed?\n")
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("ok")
    expect(git(repo, "show", `${rec.branch}:s.txt`)).toBe("signed?")
  })

  test("agent switches to its own branch and commits: the run branch holds the work", async () => {
    const repo = makeRepo()
    const { deps, notices } = setup(async (o) => {
      git(o.cwd, "switch", "-q", "-c", "chore/deps")
      fs.writeFileSync(path.join(o.cwd, "a.txt"), "two\n")
      git(o.cwd, "-c", "user.name=A", "-c", "user.email=a@x.y", "commit", "-qam", "agent work")
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("ok")
    expect(rec.branch).toBe("praex/schedule/nightly/20261210-0905")
    expect(rec.filesChanged).toBe(1)
    expect(git(repo, "rev-parse", rec.branch!)).toBe(git(repo, "rev-parse", "chore/deps"))
    expect(git(repo, "rev-parse", rec.branch!)).not.toBe(git(repo, "rev-parse", "main"))
    expect(git(repo, "log", "-1", "--format=%s", rec.branch!)).toBe("agent work")
    expect(notices[0].body).toBe("Done: 1 file changed on praex/schedule/nightly/20261210-0905")
  })

  test("agent commits on the start branch: counted against the start commit, not reported as no changes", async () => {
    const repo = makeRepo()
    // the person's folder is on another branch, so the start branch is free to check out in the worktree
    git(repo, "switch", "-q", "-c", "side")
    const start = git(repo, "rev-parse", "main")
    const { deps } = setup(async (o) => {
      git(o.cwd, "switch", "-q", "main")
      fs.writeFileSync(path.join(o.cwd, "m.txt"), "on main\n")
      git(o.cwd, "add", "-A")
      git(o.cwd, "-c", "user.name=A", "-c", "user.email=a@x.y", "commit", "-qm", "on the start branch")
      return { code: 0, timedOut: false }
    }, )
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("ok")
    expect(rec.branch).not.toBeNull()
    expect(rec.filesChanged).toBe(1)
    expect(git(repo, "rev-list", "--count", `${start}..${rec.branch}`)).toBe("1")
    expect(git(repo, "show", `${rec.branch}:m.txt`)).toBe("on main")
  })

  test("agent switches to a branch and leaves work uncommitted: the save commit goes on the run branch only", async () => {
    const repo = makeRepo()
    // the person's folder is on another branch, so main is free to check out in the worktree
    git(repo, "switch", "-q", "-c", "side")
    const mainBefore = git(repo, "rev-parse", "main")
    const { deps } = setup(async (o) => {
      git(o.cwd, "switch", "-q", "main")
      fs.writeFileSync(path.join(o.cwd, "u.txt"), "uncommitted\n")
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("ok")
    expect(git(repo, "rev-parse", "main")).toBe(mainBefore)
    expect(git(repo, "show", `${rec.branch}:u.txt`)).toBe("uncommitted")
  })

  test("agent's own new branch with uncommitted work: that branch keeps only the agent's commits", async () => {
    const repo = makeRepo()
    const { deps } = setup(async (o) => {
      git(o.cwd, "switch", "-q", "-c", "agent-topic")
      fs.writeFileSync(path.join(o.cwd, "t.txt"), "left over\n")
      return { code: 0, timedOut: false }
    })
    const start = git(repo, "rev-parse", "main")
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("ok")
    expect(git(repo, "rev-parse", "agent-topic")).toBe(start)
    expect(git(repo, "show", `${rec.branch}:t.txt`)).toBe("left over")
  })

  test("agent leaves a conflicted merge on its own branch: the work is still saved, on the run branch only", async () => {
    const repo = makeRepo()
    const { deps } = setup(async (o) => {
      const run = git(o.cwd, "branch", "--show-current")
      fs.writeFileSync(path.join(o.cwd, "a.txt"), "run side\n")
      git(o.cwd, "commit", "-qam", "run side")
      git(o.cwd, "switch", "-q", "-c", "topic", "HEAD~1")
      fs.writeFileSync(path.join(o.cwd, "a.txt"), "topic side\n")
      git(o.cwd, "commit", "-qam", "topic side")
      expect(Bun.spawnSync(["git", "merge", run], { cwd: o.cwd }).exitCode).not.toBe(0)
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect([rec.result, rec.reason]).toEqual(["ok", undefined])
    expect(git(repo, "log", "-1", "--format=%s", "topic")).toBe("topic side")
    expect(git(repo, "show", `${rec.branch}:a.txt`)).toContain("<<<<<<<")
  })

  test("agent leaves an orphan branch with work: saved, not a failed run", async () => {
    const repo = makeRepo()
    const { deps } = setup(async (o) => {
      git(o.cwd, "switch", "-q", "--orphan", "fresh")
      fs.writeFileSync(path.join(o.cwd, "o.txt"), "orphan\n")
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect([rec.result, rec.reason]).toEqual(["ok", undefined])
    expect(git(repo, "show", `${rec.branch}:o.txt`)).toBe("orphan")
  })

  test("the worktree is detached after the run: the result branch can be checked out in the person's folder", async () => {
    const repo = makeRepo()
    const { deps, root } = setup(async (o) => {
      fs.writeFileSync(path.join(o.cwd, "w.txt"), "work")
      return { code: 0, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    const wt = path.join(root, "worktrees", "nightly")
    expect(Bun.spawnSync(["git", "symbolic-ref", "-q", "HEAD"], { cwd: wt }).exitCode).not.toBe(0)
    git(repo, "switch", "-q", rec.branch!)
    expect(fs.readFileSync(path.join(repo, "w.txt"), "utf8")).toBe("work")
  })

  test("two runs in the same minute: the second branch gets -2, the first keeps its work", async () => {
    const repo = makeRepo()
    let n = 0
    const { deps } = setup(async (o) => {
      n++
      fs.writeFileSync(path.join(o.cwd, "a.txt"), n === 1 ? "first\n" : "second\n")
      return { code: 0, timedOut: false }
    })
    const r1 = await runSchedule(sched(repo), deps)
    deps.now = () => NOW + 30_000
    const r2 = await runSchedule(sched(repo), deps)
    const r3 = await runSchedule(sched(repo), deps)
    expect(r1.branch).toBe("praex/schedule/nightly/20261210-0905")
    expect(r2.branch).toBe("praex/schedule/nightly/20261210-0905-2")
    expect(r3.branch).toBe("praex/schedule/nightly/20261210-0905-3")
    expect(git(repo, "show", `${r1.branch}:a.txt`)).toBe("first")
    expect(git(repo, "show", `${r2.branch}:a.txt`)).toBe("second")
  })

  test("24h HUNG_LOCK_MS takeover is reachable even while an earlier run is still hung", async () => {
    const repo = makeRepo()
    let starts = 0
    const hung = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    let clock = NOW
    const { deps } = setup(
      async () => {
        starts++
        if (starts === 1) {
          entered.resolve()
          await hung.promise
        }
        return { code: 0, timedOut: false }
      },
      { now: () => clock },
    )
    const first = runSchedule(sched(repo), deps)
    await entered.promise
    // Still under 24h -> skipped
    clock = NOW + 60_000
    expect((await runSchedule(sched(repo), deps)).result).toBe("skipped")
    expect(starts).toBe(1)
    // Past 24h HUNG_LOCK_MS -> SQLite lock was not held across the run, so takeover succeeds
    clock = NOW + HUNG_LOCK_MS + 1000
    const second = await runSchedule(sched(repo), deps)
    expect(second.result).toBe("no-changes")
    expect(starts).toBe(2)
    hung.resolve()
    await first
  })

  test("never unlinks main repo .git/index.lock when worktree path resolves to the main repository", async () => {
    const repo = makeRepo()
    const indexLock = path.join(repo, ".git", "index.lock")
    fs.writeFileSync(indexLock, "active-main-lock")
    const { deps } = setup(async () => ({ code: 0, timedOut: false }))
    // Point worktrees/<name> directly at the main repo via its parent dir + basename
    deps.paths.worktrees = path.dirname(repo)
    const rec = await runSchedule(sched(repo, { name: path.basename(repo) }), deps)
    expect(rec.result).toBe("failed")
    expect(rec.reason).toContain("Expected a linked working copy")
    expect(fs.existsSync(indexLock)).toBe(true)
    expect(fs.readFileSync(indexLock, "utf8")).toBe("active-main-lock")
  })

  test("MERGE_HEAD and REBASE_HEAD preserve the working copy and stop the run", async () => {
    for (const marker of ["MERGE_HEAD", "REBASE_HEAD"]) {
      const repo = makeRepo()
      let starts = 0
      const { deps, root } = setup(async () => {
        starts++
        return { code: 0, timedOut: false }
      })
      expect((await runSchedule(sched(repo), deps)).result).toBe("no-changes")
      const wt = path.join(root, "worktrees", "nightly")
      const markerPath = path.join(wtGitDir(wt), marker)
      fs.writeFileSync(markerPath, git(repo, "rev-parse", "HEAD"))
      deps.now = () => NOW + 120_000
      const next = await runSchedule(sched(repo), deps)
      expect(next.result).toBe("failed")
      expect(next.reason).toContain(marker)
      expect(starts).toBe(1)
      expect(fs.existsSync(markerPath)).toBe(true)
    }
  })
})

describe("runSchedule failure reasons", () => {
  const errorEvent = (error: unknown) => JSON.stringify({ type: "error", timestamp: 1, sessionID: "ses_1", error })

  test("the child's error event is the reason, in history and notice", async () => {
    const repo = makeRepo()
    const msg = "Sign in to Praex to use this model for free, or pick another model."
    const { deps, notices } = setup(async (o) => {
      o.onLine(errorEvent({ name: "APIError", data: { message: msg, statusCode: 401 } }))
      return { code: 1, timedOut: false, stderrLine: "some stderr" }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.result).toBe("failed")
    expect(rec.reason).toBe(msg)
    expect(readRuns({ file: deps.paths.runs })[0].reason).toBe(msg)
    expect(notices[0].body).toBe(`Failed: ${msg}`)
  })

  test("error event shapes: data.message, then message, then name", async () => {
    const repo = makeRepo()
    for (const [error, want] of [
      [{ name: "N", message: "plain message" }, "plain message"],
      [{ name: "UnknownError", data: {} }, "UnknownError"],
    ] as const) {
      const { deps } = setup(async (o) => {
        o.onLine(errorEvent(error))
        return { code: 1, timedOut: false }
      })
      expect((await runSchedule(sched(repo), deps)).reason).toBe(want)
    }
  })

  test("no error event: the last stderr line, then how the child ended", async () => {
    const repo = makeRepo()
    const cases: [Awaited<ReturnType<SpawnRun>>, string][] = [
      [{ code: 1, timedOut: false, stderrLine: "Error: unknown option --x" }, "Error: unknown option --x"],
      [{ code: 2, timedOut: false }, "praex exited with code 2"],
      [{ code: null, timedOut: false, signal: "SIGKILL" }, "praex stopped by signal SIGKILL"],
      [{ code: null, timedOut: false, error: "spawn /gone/praex ENOENT" }, "could not start praex: spawn /gone/praex ENOENT"],
    ]
    for (const [outcome, want] of cases) {
      const { deps, notices } = setup(async () => outcome)
      const rec = await runSchedule(sched(repo), deps)
      expect(rec.result).toBe("failed")
      expect(rec.reason).toBe(want)
      expect(notices[0].body).toBe(`Failed: ${want}`)
    }
  })

  test("a long reason is capped in history and clipped in the notice", async () => {
    const repo = makeRepo()
    const long = "word ".repeat(600).trim()
    const { deps, notices } = setup(async (o) => {
      o.onLine(errorEvent({ name: "E", data: { message: long } }))
      return { code: 1, timedOut: false }
    })
    const rec = await runSchedule(sched(repo), deps)
    expect(rec.reason!.length).toBeLessThanOrEqual(REASON_MAX)
    expect(rec.reason!.startsWith("word word")).toBe(true)
    expect(notices[0].body.length).toBeLessThanOrEqual("Failed: ".length + 200)
    expect(notices[0].body.endsWith("...")).toBe(true)
  })

  test("a multi-line error message is kept on one line", async () => {
    const repo = makeRepo()
    const { deps } = setup(async (o) => {
      o.onLine(errorEvent({ name: "E", data: { message: "first line\nsecond line" } }))
      return { code: 1, timedOut: false }
    })
    expect((await runSchedule(sched(repo), deps)).reason).toBe("first line second line")
  })
})

describe("realSpawnRun", () => {
  test.skipIf(process.platform === "win32")("kills detached grandchildren (own session) on timeout", async () => {
    const dir = tmp()
    const pidFile = path.join(dir, "pid")
    const script = path.join(dir, "child.js")
    // Models praex: a child that starts a shell command detached, in its own session.
    fs.writeFileSync(
      script,
      `const cp = require("node:child_process"), fs = require("node:fs");
const g = cp.spawn("sh", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
console.log("hello");
setInterval(() => {}, 1000);`,
    )
    const lines: string[] = []
    const res = await realSpawnRun({
      bin: process.execPath,
      args: [script],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 1000,
      onLine: (l) => lines.push(l),
    })
    expect(res.timedOut).toBe(true)
    expect(lines).toContain("hello")
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim())
    expect(pid).toBeGreaterThan(0)
    // Resolved only after the kill: the grandchild's group is already gone (or a zombie being reaped).
    let alive = true
    for (let i = 0; i < 20 && alive; i++) {
      try {
        process.kill(pid, 0)
        await Bun.sleep(100)
      } catch {
        alive = false
      }
    }
    expect(alive).toBe(false)
  }, 20000)

  test.skipIf(process.platform === "win32")("timeout still resolves and kills when ps is unavailable", async () => {
    const dir = tmp()
    const pidFile = path.join(dir, "pid")
    const script = path.join(dir, "child.js")
    fs.writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`)
    const saved = procList.cmd
    procList.cmd = "definitely-not-a-real-ps"
    try {
      const res = await realSpawnRun({ bin: process.execPath, args: [script], cwd: dir, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 800, onLine: () => {} })
      expect(res).toEqual({ code: null, timedOut: true })
    } finally {
      procList.cmd = saved
    }
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim())
    let alive = true
    for (let i = 0; i < 20 && alive; i++) {
      try {
        process.kill(pid, 0)
        await Bun.sleep(100)
      } catch {
        alive = false
      }
    }
    expect(alive).toBe(false)
  }, 20000)

  test("normal exit returns the code and lines", async () => {
    const dir = tmp()
    const lines: string[] = []
    const res = await realSpawnRun({ bin: process.execPath, args: ["-e", "console.log('a'); console.log('b'); process.exit(3)"], cwd: dir, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 20000, onLine: (l) => lines.push(l) })
    expect(res).toEqual({ code: 3, timedOut: false })
    expect(lines).toEqual(["a", "b"])
  })

  test("reports the last stderr line and a signal death", async () => {
    const dir = tmp()
    const res = await realSpawnRun({
      bin: process.execPath,
      // SIGTERM can arrive before Bun flushes an asynchronous stderr.write to a pipe.
      args: ["-e", "require('node:fs').writeSync(2, 'first\\nError: boom\\n'); process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 1000)"],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 20000,
      onLine: () => {},
    })
    expect(res.code).toBeNull()
    expect(res.timedOut).toBe(false)
    expect(res.signal).toBe("SIGTERM")
    expect(res.stderrLine).toBe("Error: boom")
  })

  test("a missing binary resolves with the spawn error", async () => {
    const dir = tmp()
    const res = await realSpawnRun({ bin: path.join(dir, "no-such-praex"), args: [], cwd: dir, env: { PATH: "" }, timeoutMs: 20000, onLine: () => {} })
    expect(res.code).toBeNull()
    expect(res.error).toContain("ENOENT")
  })
})
