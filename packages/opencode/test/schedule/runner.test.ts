import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { noticeText, procList, realSpawnRun, runArgs, runSchedule, TIME_LIMIT_MS, type RunDeps, type SpawnRun } from "../../src/schedule/runner"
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

  test("runArgs", () => {
    const s = sched("/r")
    expect(runArgs(s, "/w", false)).toEqual(["run", "--dir", "/w", "--format", "json", "--title", "Scheduled: nightly", "fix the flaky test\nand more"])
    expect(runArgs({ ...s, model: "praex/faber" }, "/w", true)).toEqual([
      "run", "--dir", "/w", "--format", "json", "--title", "Scheduled: nightly", "--model", "praex/faber", "--trust-workspace",
      "fix the flaky test\nand more",
    ])
    expect(runArgs({ ...s, prompt: "/review src lib" }, "/w", false)).toEqual([
      "run", "--dir", "/w", "--format", "json", "--title", "Scheduled: nightly", "--command", "review", "src", "lib",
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
    fs.writeFileSync(lock, JSON.stringify({ pid: 99999, started: 1 }))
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
})
