import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ScheduleError } from "../../src/schedule/grammar"
import {
  appendRun,
  loadSchedules,
  NAME_RE,
  readRuns,
  saveSchedules,
  slugName,
  type RunRecord,
  type Schedule,
} from "../../src/schedule/store"

const roots: string[] = []
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "schedule-store-"))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const sched = (name: string): Schedule => ({
  name,
  prompt: "run the tests",
  at: "every day at 09:00",
  dir: "/repo",
  branch: "main",
  quiet: false,
  bin: "/usr/bin/praex",
  path: "/usr/bin",
  created: 1,
})

const run = (name: string, n: number): RunRecord => ({
  name,
  started: n,
  ended: n + 1,
  result: "ok",
  exitCode: 0,
  sessionID: null,
  branch: null,
  filesChanged: 0,
  refused: 0,
  summary: `run ${n}`,
})

describe("schedules file", () => {
  test("round-trips with version 1 and mode 0600, no temp file left", () => {
    const dir = tmp()
    const file = path.join(dir, "schedules.json")
    const list = [sched("a"), { ...sched("b"), model: "praex/faber" }]
    saveSchedules(list, file)
    expect(loadSchedules(file)).toEqual(list)
    const raw = JSON.parse(fs.readFileSync(file, "utf8"))
    expect(raw.version).toBe(1)
    expect(raw.schedules).toHaveLength(2)
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(dir)).toEqual(["schedules.json"])
  })

  test("creates missing parent folders", () => {
    const dir = tmp()
    const file = path.join(dir, "deep", "er", "schedules.json")
    saveSchedules([sched("a")], file)
    expect(loadSchedules(file)).toHaveLength(1)
  })

  test("a missing file loads as empty", () => {
    expect(loadSchedules(path.join(tmp(), "nope.json"))).toEqual([])
  })

  test("a corrupt file throws ScheduleError naming the file", () => {
    const file = path.join(tmp(), "schedules.json")
    fs.writeFileSync(file, "{not json")
    expect(() => loadSchedules(file)).toThrow(ScheduleError)
    expect(() => loadSchedules(file)).toThrow(file)
  })

  test("an entry with a bad name is refused before any path is built from it", () => {
    const dir = tmp()
    const file = path.join(dir, "schedules.json")
    for (const bad of [{ ...sched("ok"), name: "../x" }, { ...sched("ok"), name: "Bad Name" }, null, { prompt: "no name" }]) {
      fs.writeFileSync(file, JSON.stringify({ version: 1, schedules: [sched("fine"), bad] }))
      expect(() => loadSchedules(file)).toThrow(ScheduleError)
    }
    fs.writeFileSync(file, JSON.stringify({ version: 1, schedules: [{ ...sched("ok"), name: "../x" }] }))
    expect(() => loadSchedules(file)).toThrow('invalid name ("../x")')
  })

  test("an older record without xdg still loads; xdg round-trips", () => {
    const dir = tmp()
    const file = path.join(dir, "schedules.json")
    const old = sched("old")
    const pinned = { ...sched("new"), xdg: { XDG_CONFIG_HOME: "/c" } }
    saveSchedules([old, pinned], file)
    const back = loadSchedules(file)
    expect(back[0]).toEqual(old)
    expect("xdg" in back[0]).toBe(false)
    expect(back[1].xdg).toEqual({ XDG_CONFIG_HOME: "/c" })
  })

  test("a file with the wrong shape throws ScheduleError", () => {
    const file = path.join(tmp(), "schedules.json")
    fs.writeFileSync(file, JSON.stringify({ version: 1, schedules: "x" }))
    expect(() => loadSchedules(file)).toThrow(ScheduleError)
  })
})

describe("slugName", () => {
  test("cuts a long prompt at a word, at most 32 chars", () => {
    const n = slugName("Update deps and run the tests every morning", [])
    expect(n).toBe("update-deps-and-run-the-tests")
    expect(NAME_RE.test(n)).toBe(true)
  })

  test("adds -2 then -3 when taken", () => {
    expect(slugName("Update deps and run the tests every morning", ["update-deps-and-run-the-tests"])).toBe(
      "update-deps-and-run-the-tests-2",
    )
    expect(
      slugName("Update deps and run the tests every morning", [
        "update-deps-and-run-the-tests",
        "update-deps-and-run-the-tests-2",
      ]),
    ).toBe("update-deps-and-run-the-tests-3")
  })

  test("suffixed names stay within 32 chars", () => {
    const base = "abcdefghij-abcdefghij-abcdefghij"
    expect(base.length).toBe(32)
    const n = slugName(base, [base])
    expect(n.length).toBeLessThanOrEqual(32)
    expect(NAME_RE.test(n)).toBe(true)
    expect(n.endsWith("-2")).toBe(true)
  })

  test("falls back to schedule", () => {
    expect(slugName("!!!", [])).toBe("schedule")
    expect(slugName("!!!", ["schedule"])).toBe("schedule-2")
  })
})

describe("run history", () => {
  test("keeps the newest 1000 lines by default", () => {
    const file = path.join(tmp(), "schedule", "runs.jsonl")
    for (let i = 1; i <= 1005; i++) appendRun(run("a", i), file)
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
    expect(lines).toHaveLength(1000)
    expect(JSON.parse(lines[0]).started).toBe(6)
    expect(JSON.parse(lines[999]).started).toBe(1005)
  })

  test("readRuns filters by name, newest first, with a limit", () => {
    const file = path.join(tmp(), "runs.jsonl")
    appendRun(run("a", 1), file)
    appendRun(run("b", 2), file)
    appendRun(run("a", 3), file)
    appendRun(run("a", 4), file)
    expect(readRuns({ file, name: "a", limit: 2 }).map((r) => r.started)).toEqual([4, 3])
    expect(readRuns({ file }).map((r) => r.started)).toEqual([4, 3, 2, 1])
  })

  test("an unreadable history is different from a new one", () => {
    expect(() => readRuns({ file: tmp() })).toThrow(ScheduleError)
  })

  test("a torn final record does not swallow the next run", () => {
    const file = path.join(tmp(), "runs.jsonl")
    appendRun(run("a", 1), file)
    fs.appendFileSync(file, '{"name":"a"')
    appendRun(run("a", 2), file)
    expect(readRuns({ file }).map((r) => r.started)).toEqual([2, 1])
  })

  test("skips malformed lines and reads a missing file as empty", () => {
    const dir = tmp()
    const file = path.join(dir, "runs.jsonl")
    expect(readRuns({ file })).toEqual([])
    appendRun(run("a", 1), file)
    fs.appendFileSync(file, "garbage\n")
    appendRun(run("a", 2), file)
    expect(readRuns({ file }).map((r) => r.started)).toEqual([2, 1])
  })
})
