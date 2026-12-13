import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import {
  addSchedule,
  cmdline,
  listLines,
  pickBin,
  realGit,
  removeAllSchedules,
  removeSchedule,
  runsLines,
} from "../../src/cli/cmd/schedule"
import { ScheduleError } from "../../src/schedule/grammar"
import { isScheduleRun } from "../../src/schedule/runner"
import { loadSchedules, saveSchedules, type RunRecord, type Schedule } from "../../src/schedule/store"
import type { Backend } from "../../src/schedule/backend"

let tmp: string
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "praex-sched-cli-"))
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

function fakeBackend(opts: { hint?: string; present?: Set<string>; failRemove?: boolean } = {}) {
  const calls = { install: [] as string[], remove: [] as string[] }
  const present = opts.present ?? new Set<string>()
  const backend: Backend = {
    install: (s) => {
      calls.install.push(s.name)
      present.add(s.name)
    },
    remove: (n) => {
      calls.remove.push(n)
      if (opts.failRemove) throw new ScheduleError("boom")
      present.delete(n)
    },
    exists: (n) => present.has(n),
    hint: () => opts.hint,
  }
  return { backend, calls, present }
}

function git(dir: string, ...args: string[]) {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
  if (r.status !== 0) throw new Error(r.stderr)
  return r.stdout
}

function makeRepo(opts: { commit?: boolean; detach?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, "repo-"))
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.name", "Test")
  git(dir, "config", "user.email", "t@example.com")
  if (opts.commit !== false) {
    fs.writeFileSync(path.join(dir, "a.txt"), "a")
    git(dir, "add", "a.txt")
    git(dir, "commit", "-q", "-m", "init")
    if (opts.detach) git(dir, "checkout", "-q", "--detach")
  }
  return fs.realpathSync(dir)
}

const NOW = new Date(2026, 11, 10, 8, 0).getTime()

function deps(b: Backend, file: string, over: Record<string, unknown> = {}) {
  return { backend: b, file, git: realGit, bin: "/opt/praex/praex", path: "/usr/bin", now: () => NOW, ...over }
}

describe("addSchedule", () => {
  test("stores the schedule and describes it", () => {
    const repo = makeRepo()
    const sub = path.join(repo, "sub")
    fs.mkdirSync(sub)
    const file = path.join(tmp, "schedules.json")
    const { backend, calls } = fakeBackend()
    const { schedule, lines } = addSchedule(
      { prompt: "Run the tests", at: "weekdays 09:00", dir: sub, model: "m1" },
      deps(backend, file),
    )
    expect(schedule.name).toBe("run-the-tests")
    expect(schedule.dir).toBe(repo)
    expect(schedule.branch).toBe("main")
    expect(schedule.model).toBe("m1")
    expect(schedule.quiet).toBe(false)
    expect(loadSchedules(file)).toEqual([schedule])
    expect(calls.install).toEqual(["run-the-tests"])
    const text = lines.join("\n")
    expect(text).toContain("run-the-tests")
    expect(text).toContain("weekdays at 09:00")
    expect(text).toContain("today at 09:00")
    expect(text).toContain("praex/schedule/run-the-tests/")
    expect(text).toContain("Nothing is pushed")
    expect(text).toContain("praex schedule remove run-the-tests")
  })

  test("appends the backend hint", () => {
    const repo = makeRepo()
    const { backend } = fakeBackend({ hint: "Run loginctl enable-linger to keep runs going." })
    const { lines } = addSchedule(
      { prompt: "x", at: "daily 10:00", dir: repo },
      deps(backend, path.join(tmp, "s.json")),
    )
    expect(lines.at(-1)).toBe("Run loginctl enable-linger to keep runs going.")
  })

  test("a taken default name gets a suffix", () => {
    const repo = makeRepo()
    const file = path.join(tmp, "s.json")
    const { backend } = fakeBackend()
    addSchedule({ prompt: "tests", at: "daily 10:00", dir: repo }, deps(backend, file))
    const second = addSchedule({ prompt: "tests", at: "daily 11:00", dir: repo }, deps(backend, file))
    expect(second.schedule.name).toBe("tests-2")
  })

  describe("refusals", () => {
    function refuse(input: Partial<Parameters<typeof addSchedule>[0]>, over: Record<string, unknown> = {}, repoOpts = {}) {
      const repo = makeRepo(repoOpts)
      const file = path.join(tmp, "s.json")
      const { backend, calls } = fakeBackend()
      let error: unknown
      try {
        addSchedule({ prompt: "p", at: "daily 10:00", dir: repo, ...input }, deps(backend, file, over))
      } catch (e) {
        error = e
      }
      expect(error).toBeInstanceOf(ScheduleError)
      expect(fs.existsSync(file)).toBe(false)
      expect(calls.install).toEqual([])
      return (error as Error).message
    }

    test("not a git repo", () => {
      const dir = fs.mkdtempSync(path.join(tmp, "plain-"))
      const { backend, calls } = fakeBackend()
      expect(() => addSchedule({ prompt: "p", at: "daily 10:00", dir }, deps(backend, path.join(tmp, "s.json")))).toThrow(
        ScheduleError,
      )
      expect(calls.install).toEqual([])
    })
    test("no commits", () => expect(refuse({}, {}, { commit: false })).toContain("no commits"))
    test("detached HEAD", () => expect(refuse({}, {}, { detach: true })).toContain("Check out a branch"))
    test("bad --at", () => void refuse({ at: "whenever" }))
    test("bad --name", () => void refuse({ name: "Bad Name" }))
    test("a default name that fails NAME_RE", () => {
      refuse({}, { slug: () => "Bad Name" })
    })
    test("ship prompt", () =>
      expect(refuse({ prompt: "/ship now" })).toBe(
        "Scheduled runs stay local for now, so /ship cannot run on a schedule yet.",
      ))
    test("not the installed binary", () =>
      expect(refuse({}, { bin: undefined })).toBe(
        "praex schedule needs the installed praex binary. Install praex, then run this again.",
      ))
    test("taken --name", () => {
      const repo = makeRepo()
      const file = path.join(tmp, "s.json")
      const { backend, calls } = fakeBackend()
      addSchedule({ prompt: "p", at: "daily 10:00", dir: repo, name: "nightly" }, deps(backend, file))
      expect(() => addSchedule({ prompt: "q", at: "daily 11:00", dir: repo, name: "nightly" }, deps(backend, file))).toThrow(
        ScheduleError,
      )
      expect(calls.install).toEqual(["nightly"])
      expect(loadSchedules(file).length).toBe(1)
    })
  })

  test("pins the absolute XDG folders that are set, and nothing else", () => {
    const repo = makeRepo()
    const file = path.join(tmp, "s.json")
    const { backend } = fakeBackend()
    const env = {
      XDG_CONFIG_HOME: "/x/config",
      XDG_DATA_HOME: "relative/data",
      XDG_STATE_HOME: "",
      XDG_CACHE_HOME: "/x/cache",
      XDG_RUNTIME_DIR: "/run/user/1",
      HOME: "/home/u",
      OPENAI_API_KEY: "sk-secret",
    }
    const { schedule } = addSchedule({ prompt: "p", at: "daily 10:00", dir: repo, name: "a" }, deps(backend, file, { env }))
    expect(schedule.xdg).toEqual({ XDG_CONFIG_HOME: "/x/config", XDG_CACHE_HOME: "/x/cache" })
    expect(loadSchedules(file)[0].xdg).toEqual({ XDG_CONFIG_HOME: "/x/config", XDG_CACHE_HOME: "/x/cache" })
    const plain = addSchedule({ prompt: "p", at: "daily 10:00", dir: repo, name: "b" }, deps(backend, file, { env: { HOME: "/h" } }))
    expect("xdg" in plain.schedule).toBe(false)
  })

  test("names shell API keys the scheduler will not see, never their values", () => {
    const repo = makeRepo()
    const { backend } = fakeBackend()
    const env = { OPENAI_API_KEY: "sk-secret-1", ANTHROPIC_API_KEY: "sk-secret-2", EMPTY_API_KEY: "", API_KEY_FILE: "/k" }
    const { lines } = addSchedule({ prompt: "p", at: "daily 10:00", dir: repo }, deps(backend, path.join(tmp, "s.json"), { env }))
    const text = lines.join("\n")
    expect(lines.at(-1)).toBe(
      "Scheduled runs do not see keys exported in this shell (ANTHROPIC_API_KEY, OPENAI_API_KEY). Sign in with praex login or store keys with praex auth login.",
    )
    expect(text).not.toContain("sk-secret")
    expect(text).not.toContain("EMPTY_API_KEY")
    const none = addSchedule({ prompt: "q", at: "daily 10:00", dir: repo }, deps(backend, path.join(tmp, "s.json"), { env: {} }))
    expect(none.lines.join("\n")).not.toContain("API_KEY")
  })

  test("a stale OS entry is installed over", () => {
    const repo = makeRepo()
    const file = path.join(tmp, "s.json")
    const { backend, calls } = fakeBackend({ present: new Set(["nightly"]) })
    addSchedule({ prompt: "p", at: "daily 10:00", dir: repo, name: "nightly" }, deps(backend, file))
    expect(calls.install).toEqual(["nightly"])
    expect(loadSchedules(file).map((s) => s.name)).toEqual(["nightly"])
  })
})

describe("removeSchedule", () => {
  function setup() {
    const repo = makeRepo()
    const file = path.join(tmp, "s.json")
    const paths = { worktrees: path.join(tmp, "wt"), locks: path.join(tmp, "locks") }
    const { backend, calls } = fakeBackend()
    addSchedule({ prompt: "p", at: "daily 10:00", dir: repo, name: "nightly" }, deps(backend, file))
    return { repo, file, paths, backend, calls }
  }

  test("removes timer, worktree, lock and the entry; keeps branches and history", () => {
    const { repo, file, paths, backend, calls } = setup()
    const wt = path.join(paths.worktrees, "nightly")
    fs.mkdirSync(paths.worktrees, { recursive: true })
    git(repo, "worktree", "add", "-q", "-b", "praex/schedule/nightly/x", wt)
    fs.mkdirSync(paths.locks, { recursive: true })
    fs.writeFileSync(path.join(paths.locks, "nightly.lock"), "1")
    const runs = path.join(tmp, "runs.jsonl")
    fs.writeFileSync(runs, "{}\n")
    const lines = removeSchedule("nightly", { backend, file, git: realGit, paths })
    expect(calls.remove).toEqual(["nightly"])
    expect(fs.existsSync(wt)).toBe(false)
    expect(fs.existsSync(path.join(paths.locks, "nightly.lock"))).toBe(false)
    expect(fs.existsSync(path.join(paths.locks, "nightly.lock.guard.sqlite"))).toBe(false)
    expect(loadSchedules(file)).toEqual([])
    expect(git(repo, "branch", "--list", "praex/schedule/nightly/x")).toContain("praex/schedule/nightly/x")
    expect(fs.existsSync(runs)).toBe(true)
    expect(lines.join("\n")).toContain("Result branches and run history are kept.")
  })

  test("failed Git cleanup keeps the folder for recovery and drops the timer", () => {
    const { file, paths, backend } = setup()
    const wt = path.join(paths.worktrees, "nightly")
    fs.mkdirSync(wt, { recursive: true })
    fs.writeFileSync(path.join(wt, "f"), "x")
    const lines = removeSchedule("nightly", { backend, file, git: () => ({ code: 128, stdout: "" }), paths })
    expect(fs.readFileSync(path.join(wt, "f"), "utf8")).toBe("x")
    expect(lines.join("\n")).toContain(wt)
    expect(loadSchedules(file)).toEqual([])
  })

  test("removing a schedule retains a dirty linked working copy", () => {
    const { repo, file, paths, backend } = setup()
    const wt = path.join(paths.worktrees, "nightly")
    fs.mkdirSync(paths.worktrees, { recursive: true })
    git(repo, "worktree", "add", "--detach", wt)
    fs.writeFileSync(path.join(wt, "unsaved.txt"), "keep this")
    const lines = removeSchedule("nightly", { backend, file, git: realGit, paths })
    expect(lines.join("\n")).toContain(wt)
    expect(fs.readFileSync(path.join(wt, "unsaved.txt"), "utf8")).toBe("keep this")
    expect(loadSchedules(file)).toEqual([])
  })

  test("removing a schedule preserves a worktree with MERGE_HEAD or REBASE_HEAD", () => {
    for (const marker of ["MERGE_HEAD", "REBASE_HEAD"]) {
      const { repo, file, backend } = setup()
      const sub = path.join(tmp, marker)
      const paths = { worktrees: path.join(sub, "wt"), locks: path.join(sub, "locks") }
      const wt = path.join(paths.worktrees, "nightly")
      fs.mkdirSync(paths.worktrees, { recursive: true })
      git(repo, "worktree", "add", "--detach", wt)
      const wtGit = git(wt, "rev-parse", "--absolute-git-dir").trim()
      fs.writeFileSync(path.join(wtGit, marker), git(repo, "rev-parse", "HEAD"))
      const lines = removeSchedule("nightly", { backend, file, git: realGit, paths })
      expect(lines.join("\n")).toContain("Working copy kept")
      expect(fs.existsSync(wt)).toBe(true)
      expect(fs.existsSync(path.join(paths.locks, "nightly.lock.guard.sqlite"))).toBe(false)
    }
  })

  test("scheduled removal preserves a detached commit even if the working tree is clean", () => {
    const { repo, file, paths, backend } = setup()
    const wt = path.join(paths.worktrees, "nightly")
    fs.mkdirSync(paths.worktrees, { recursive: true })
    git(repo, "worktree", "add", "--detach", wt)
    fs.writeFileSync(path.join(wt, "a.txt"), "detached changes")
    git(wt, "commit", "-am", "pending recovery")
    const head = git(wt, "rev-parse", "HEAD")
    const lines = removeSchedule("nightly", { backend, file, git: realGit, paths })
    expect(lines.join("\n")).toContain(wt)
    expect(git(wt, "rev-parse", "HEAD")).toBe(head)
  })

  test("ignored files (build output) do not keep the working copy on removal", () => {
    const { repo, file, paths, backend } = setup()
    const wt = path.join(paths.worktrees, "nightly")
    fs.mkdirSync(paths.worktrees, { recursive: true })
    git(repo, "worktree", "add", "--detach", wt)
    fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "\nlocal.txt\n")
    fs.writeFileSync(path.join(wt, "local.txt"), "ignored work")
    expect(git(wt, "status", "--porcelain")).toBe("")
    const lines = removeSchedule("nightly", { backend, file, git: realGit, paths })
    expect(lines.join("\n")).not.toContain("Working copy kept")
    expect(fs.existsSync(wt)).toBe(false)
  })

  test("unknown name throws", () => {
    const { file, paths, backend } = setup()
    expect(() => removeSchedule("nope", { backend, file, git: realGit, paths })).toThrow(ScheduleError)
  })

  test("an OS entry already gone still drops the schedule", () => {
    const { file, paths, backend, calls } = setup()
    removeSchedule("nightly", { backend, file, git: realGit, paths })
    saveSchedules([{ ...({} as Schedule), name: "nightly", dir: tmp }] as Schedule[], file)
    removeSchedule("nightly", { backend, file, git: realGit, paths })
    expect(calls.remove).toEqual(["nightly", "nightly"])
    expect(loadSchedules(file)).toEqual([])
  })

  test("a failing OS removal keeps the schedule", () => {
    const { file, paths } = setup()
    const { backend } = fakeBackend({ failRemove: true })
    expect(() => removeSchedule("nightly", { backend, file, git: realGit, paths })).toThrow("boom")
    expect(loadSchedules(file).length).toBe(1)
  })
})

describe("a hand-edited bad name never reaches a path", () => {
  test("remove and uninstall refuse a store holding ../x and delete nothing outside", () => {
    const file = path.join(tmp, "s.json")
    const paths = { worktrees: path.join(tmp, "wt"), locks: path.join(tmp, "locks") }
    // path.join(worktrees, "../x") is this folder: it must survive
    const victim = path.join(tmp, "x")
    fs.mkdirSync(victim, { recursive: true })
    fs.writeFileSync(path.join(victim, "keep"), "1")
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, schedules: [{ name: "../x", prompt: "p", at: "daily 10:00", dir: tmp, branch: "main", quiet: false, bin: "/b", path: "", created: 1 }] }),
    )
    const { backend, calls } = fakeBackend()
    expect(() => removeSchedule("../x", { backend, file, git: realGit, paths })).toThrow(ScheduleError)
    const out: string[] = []
    removeAllSchedules((l) => out.push(l), { backend: () => backend, git: realGit, file, paths })
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('invalid name ("../x")')
    expect(calls.remove).toEqual([])
    expect(fs.existsSync(path.join(victim, "keep"))).toBe(true)
  })
})

describe("pickBin", () => {
  test("keeps a PATH link that leads to this binary (brew, nvm, volta, pnpm)", () => {
    const real = (p: string) => (p === "/opt/homebrew/bin/praex" ? "/opt/homebrew/Cellar/praex/1.2.3/bin/praex" : p)
    expect(pickBin("/opt/homebrew/Cellar/praex/1.2.3/bin/praex", "/opt/homebrew/bin/praex", real)).toBe("/opt/homebrew/bin/praex")
  })
  test("keeps the running binary when PATH has another praex, none, or a broken link", () => {
    expect(pickBin("/a/praex", "/b/praex", (p) => p)).toBe("/a/praex")
    expect(pickBin("/a/praex", null, (p) => p)).toBe("/a/praex")
    expect(
      pickBin("/a/praex", "/b/praex", () => {
        throw new Error("ENOENT")
      }),
    ).toBe("/a/praex")
  })
  test("real links on disk", () => {
    const dir = fs.mkdtempSync(path.join(tmp, "bin-"))
    const target = path.join(dir, "Cellar-praex")
    fs.writeFileSync(target, "")
    const link = path.join(dir, "praex")
    fs.symlinkSync(target, link)
    expect(pickBin(target, link)).toBe(link)
  })
})

describe("cmdline", () => {
  test.skipIf(process.platform === "win32")("a live `schedule run <name>` process is recognized from its real command line", async () => {
    const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(5000)", "schedule", "run", "probe"], { stdout: "ignore", stderr: "ignore" })
    try {
      let line: string | undefined
      for (let i = 0; i < 50 && !line?.includes("probe"); i++) {
        await Bun.sleep(100)
        line = cmdline(child.pid)
      }
      expect(isScheduleRun(line ?? "", "probe")).toBe(true)
      expect(isScheduleRun(line ?? "", "other")).toBe(false)
    } finally {
      child.kill()
    }
  })
  test("Windows gives no command line (the runner keeps the age rule there)", () => {
    expect(cmdline(process.pid, "win32")).toBeUndefined()
  })
  test.skipIf(process.platform === "win32")("a process that is gone gives no command line", () => {
    const p = Bun.spawnSync(["true"])
    expect(p.exitCode).toBe(0)
    expect(cmdline(p.pid)).toBeUndefined()
  })
})

describe("removeAllSchedules (uninstall)", () => {
  test("goes on after a failure and prints a line for it", () => {
    const file = path.join(tmp, "s.json")
    const mk = (name: string): Schedule => ({
      name, prompt: "p", at: "daily 10:00", dir: tmp, branch: "main", quiet: false, bin: "/b", path: "", created: 1,
    })
    saveSchedules([mk("a"), mk("b")], file)
    const removed: string[] = []
    const backend: Backend = {
      install: () => {},
      remove: (n) => {
        if (n === "a") throw new ScheduleError("denied")
        removed.push(n)
      },
      exists: () => true,
      hint: () => undefined,
    }
    const out: string[] = []
    removeAllSchedules((l) => out.push(l), {
      backend: () => backend,
      git: () => ({ code: 0, stdout: "" }),
      file,
      paths: { worktrees: path.join(tmp, "wt"), locks: path.join(tmp, "locks") },
    })
    expect(removed).toEqual(["b"])
    expect(out).toEqual(["Could not remove the schedule a: denied"])
  })

  test("one hand-edited bad name does not stop the others from being removed", () => {
    const file = path.join(tmp, "s.json")
    const good = { name: "good", prompt: "p", at: "daily 10:00", dir: tmp, branch: "main", quiet: false, bin: "/b", path: "", created: 1 }
    fs.writeFileSync(file, JSON.stringify({ version: 1, schedules: [{ ...good, name: "Bad Name" }, good] }))
    const { backend, calls } = fakeBackend()
    const out: string[] = []
    removeAllSchedules((l) => out.push(l), {
      backend: () => backend,
      git: () => ({ code: 0, stdout: "" }),
      file,
      paths: { worktrees: path.join(tmp, "wt"), locks: path.join(tmp, "locks") },
    })
    expect(calls.remove).toEqual(["good"])
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('invalid name ("Bad Name")')
    // the bad entry stays in the file as written: nothing was removed for it
    expect(JSON.parse(fs.readFileSync(file, "utf8")).schedules.map((s: { name: string }) => s.name)).toEqual(["Bad Name"])
  })
})

const sched = (over: Partial<Schedule> = {}): Schedule => ({
  name: "nightly", prompt: "p", at: "daily 09:00", dir: "/home/u/proj", branch: "main",
  quiet: false, bin: "/b", path: "", created: 1, ...over,
})
const rec = (over: Partial<RunRecord> = {}): RunRecord => ({
  name: "nightly", started: new Date(2026, 11, 9, 9, 0).getTime(), ended: new Date(2026, 11, 9, 9, 3).getTime(),
  result: "ok", exitCode: 0, sessionID: "ses_1", branch: "praex/schedule/nightly/20261209-0900",
  filesChanged: 2, refused: 1, summary: "", ...over,
})

describe("listLines and runsLines", () => {
  const now = new Date(2026, 11, 10, 8, 0)
  test("empty list", () => {
    expect(listLines([], [], () => true, now)).toEqual([
      'No schedules. Add one with praex schedule add "<prompt>" --at "weekdays 09:00".',
    ])
  })
  test("shows name, when, folder, branch, next run, last result", () => {
    const text = listLines([sched()], [rec()], () => true, now, () => true).join("\n")
    for (const part of ["nightly", "daily at 09:00", "/home/u/proj", "main", "today at 09:00", "ok"])
      expect(text).toContain(part)
    expect(text).not.toContain("timer missing")
  })
  test("no runs yet and a missing timer", () => {
    const text = listLines([sched()], [], () => false, now, () => true).join("\n")
    expect(text).toContain("no runs yet")
    expect(text).toContain("timer missing: remove it and add it again")
    expect(text).not.toContain("binary not found")
  })
  test("a missing praex binary is flagged", () => {
    const text = listLines([sched({ bin: "/gone/praex" })], [], () => true, now, (f) => f !== "/gone/praex").join("\n")
    expect(text).toContain("  praex binary not found at /gone/praex: remove it and add it again")
    expect(listLines([sched()], [], () => true, now, () => true).join("\n")).not.toContain("binary not found")
  })
  test("runs", () => {
    const text = runsLines([rec(), rec({ branch: null, result: "no-changes", sessionID: "ses_2", refused: 0 })]).join("\n")
    for (const part of ["2026-12-09 09:00", "nightly", "ok", "3m", "praex/schedule/nightly/20261209-0900", "refused 1", "ses_1", "no changes", "ses_2"])
      expect(text).toContain(part)
    const failed = runsLines([rec({ branch: null, result: "failed", reason: "branch not found" })])[0]
    expect(failed).toContain("no branch")
    expect(failed).not.toContain("no changes")
    expect(failed).toContain("branch not found")
    expect(runsLines([])).toEqual(["No runs yet."])
  })
})
