import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { ScheduleError } from "../../src/schedule/grammar"
import type { Schedule } from "../../src/schedule/store"
import { backendFor, realExec, type Exec } from "../../src/schedule/backend"
import { renderTaskXml } from "../../src/schedule/backend/schtasks"
import { renderUnits } from "../../src/schedule/backend/systemd"
import { renderPlist } from "../../src/schedule/backend/launchd"

const sched = (extra: Partial<Schedule> = {}): Schedule => ({
  name: "nightly",
  prompt: "do the thing",
  at: "weekdays 09:00",
  dir: "/home/u/My Repo",
  branch: "main",
  quiet: false,
  bin: "/opt/my apps/praex",
  path: "/usr/bin",
  created: 0,
  ...extra,
})

const dirs: string[] = []
const tmpdir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "praex-backend-"))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

type Result = { code: number; stdout?: string; stderr?: string }
function fake(script: (cmd: string, args: string[]) => Result | undefined = () => undefined) {
  const calls: string[] = []
  const exec: Exec = (cmd, args) => {
    calls.push([cmd, ...args].join(" "))
    const r = script(cmd, args)
    return { code: r?.code ?? 0, stdout: r?.stdout ?? "", stderr: r?.stderr ?? "" }
  }
  return { calls, exec }
}

describe("linux", () => {
  const setup = (script?: Parameters<typeof fake>[0]) => {
    const home = tmpdir()
    const f = fake(script)
    const b = backendFor({ platform: "linux", home, exec: f.exec, uid: 1000, logs: tmpdir(), tmp: tmpdir() })
    const unitDir = path.join(home, ".config", "systemd", "user")
    return { home, unitDir, b, ...f }
  }

  test("install writes both units then reloads and enables the timer", () => {
    const { b, unitDir, calls } = setup()
    b.install(sched())
    const u = renderUnits(sched())
    expect(fs.readFileSync(path.join(unitDir, "praex-schedule-nightly.service"), "utf8")).toBe(u.service)
    expect(fs.readFileSync(path.join(unitDir, "praex-schedule-nightly.timer"), "utf8")).toBe(u.timer)
    expect(calls).toEqual([
      "systemctl --user show-environment",
      "systemctl --user daemon-reload",
      "systemctl --user enable --now praex-schedule-nightly.timer",
    ])
    expect(b.exists("nightly")).toBe(true)
  })

  test("install over existing files overwrites them", () => {
    const { b, unitDir } = setup()
    b.install(sched())
    b.install(sched({ at: "daily 07:00" }))
    expect(fs.readFileSync(path.join(unitDir, "praex-schedule-nightly.timer"), "utf8")).toContain("*-*-* 07:00:00")
  })

  test("remove disables, deletes both files, reloads", () => {
    const { b, unitDir, calls } = setup()
    b.install(sched())
    calls.length = 0
    b.remove("nightly")
    expect(calls).toEqual([
      "systemctl --user disable --now praex-schedule-nightly.timer",
      "systemctl --user daemon-reload",
    ])
    expect(fs.existsSync(path.join(unitDir, "praex-schedule-nightly.service"))).toBe(false)
    expect(fs.existsSync(path.join(unitDir, "praex-schedule-nightly.timer"))).toBe(false)
    expect(b.exists("nightly")).toBe(false)
  })

  test("remove with no files succeeds, even when disable fails", () => {
    const { b } = setup((_c, a) => (a.includes("disable") ? { code: 1, stderr: "not loaded" } : undefined))
    expect(() => b.remove("ghost")).not.toThrow()
    expect(() => b.remove("ghost")).not.toThrow()
  })

  test("install without systemd user session throws a plain message", () => {
    const { b, calls } = setup((_c, a) => (a.includes("show-environment") ? { code: 1, stderr: "Failed to connect" } : undefined))
    expect(() => b.install(sched())).toThrow("Scheduled runs need systemd on Linux (systemctl --user is not available here).")
    try {
      b.install(sched())
    } catch (e) {
      expect(e).toBeInstanceOf(ScheduleError)
    }
    expect(calls.some((c) => c.includes("enable"))).toBe(false)
  })

  test("a failing enable throws the first stderr line", () => {
    const { b } = setup((_c, a) => (a.includes("enable") ? { code: 1, stderr: "Unit is masked\nmore detail" } : undefined))
    expect(() => b.install(sched())).toThrow("Unit is masked")
    try {
      b.install(sched())
    } catch (e) {
      expect(e).toBeInstanceOf(ScheduleError)
      expect((e as Error).message).not.toContain("more detail")
    }
  })

  test("hint shows the linger line only when linger is off", () => {
    const user = os.userInfo().username
    const no = setup((c, a) => (c === "loginctl" ? { code: 0, stdout: "Linger=no\n" } : undefined))
    expect(no.b.hint()).toContain(`loginctl enable-linger ${user}`)
    expect(no.calls).toContain(`loginctl show-user ${user} -p Linger`)
    const yes = setup((c) => (c === "loginctl" ? { code: 0, stdout: "Linger=yes\n" } : undefined))
    expect(yes.b.hint()).toBeUndefined()
    const bad = setup((c) => (c === "loginctl" ? { code: 1, stderr: "x" } : undefined))
    expect(bad.b.hint()).toBeUndefined()
  })
})

describe("darwin", () => {
  const setup = (script?: Parameters<typeof fake>[0]) => {
    const home = tmpdir()
    const logs = path.join(tmpdir(), "logs")
    const f = fake(script)
    const b = backendFor({ platform: "darwin", home, exec: f.exec, uid: 501, logs, tmp: tmpdir() })
    const plist = path.join(home, "Library", "LaunchAgents", "ai.praex.schedule.nightly.plist")
    return { home, logs, plist, b, ...f }
  }

  test("install writes the plist, boots out (ignored) then bootstraps", () => {
    const { b, plist, logs, calls } = setup((_c, a) => (a[0] === "bootout" ? { code: 3, stderr: "No such process" } : undefined))
    b.install(sched())
    expect(fs.readFileSync(plist, "utf8")).toBe(renderPlist(sched(), path.join(logs, "nightly.log")))
    expect(fs.existsSync(logs)).toBe(true)
    expect(calls).toEqual([
      "launchctl bootout gui/501/ai.praex.schedule.nightly",
      `launchctl bootstrap gui/501 ${plist}`,
    ])
    expect(b.exists("nightly")).toBe(true)
    expect(b.hint()).toBeUndefined()
  })

  test("remove boots out and deletes the plist; twice is fine", () => {
    const { b, plist, calls } = setup()
    b.install(sched())
    calls.length = 0
    b.remove("nightly")
    expect(calls).toEqual(["launchctl bootout gui/501/ai.praex.schedule.nightly"])
    expect(fs.existsSync(plist)).toBe(false)
    expect(() => b.remove("nightly")).not.toThrow()
  })

  test("a failing bootstrap throws the first stderr line", () => {
    const { b } = setup((_c, a) => (a[0] === "bootstrap" ? { code: 5, stderr: "Bootstrap failed: 5\nextra" } : undefined))
    expect(() => b.install(sched())).toThrow("Bootstrap failed: 5")
  })
})

describe("win32", () => {
  const setup = (script?: Parameters<typeof fake>[0]) => {
    const tmp = tmpdir()
    let bytes: Buffer | undefined
    let file: string | undefined
    const f = fake((c, a) => {
      if (a[0] === "/Create") {
        file = a[a.indexOf("/XML") + 1]
        bytes = fs.readFileSync(file)
      }
      return script?.(c, a)
    })
    const b = backendFor({ platform: "win32", home: tmpdir(), exec: f.exec, logs: tmpdir(), tmp })
    return { tmp, b, get bytes() { return bytes }, get file() { return file }, ...f }
  }

  test("install writes UTF-16LE with a BOM, creates the task, deletes the temp file", () => {
    const t = setup()
    t.b.install(sched())
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0]).toBe(`schtasks /Create /F /TN \\Praex\\nightly /XML ${t.file}`)
    expect(path.dirname(t.file!)).toBe(t.tmp)
    const bytes = t.bytes!
    expect(bytes[0]).toBe(0xff)
    expect(bytes[1]).toBe(0xfe)
    const text = bytes.subarray(2).toString("utf16le")
    // the start date is "now", so compare against the render for the date in the file
    const m = /<StartBoundary>(\d{4})-(\d{2})-(\d{2})T/.exec(text)!
    const start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    expect(text).toBe(renderTaskXml(sched(), start))
    expect(fs.existsSync(t.file!)).toBe(false)
  })

  test("a failing create throws the first stderr line and still deletes the temp file", () => {
    const t = setup((_c, a) => (a[0] === "/Create" ? { code: 1, stderr: "ERROR: Access is denied.\nmore" } : undefined))
    expect(() => t.b.install(sched())).toThrow("ERROR: Access is denied.")
    expect(fs.existsSync(t.file!)).toBe(false)
  })

  test("exists queries the task", () => {
    const yes = setup()
    expect(yes.b.exists("nightly")).toBe(true)
    expect(yes.calls).toEqual(["schtasks /Query /TN \\Praex\\nightly"])
    const no = setup(() => ({ code: 1, stderr: "ERROR: The system cannot find the file specified." }))
    expect(no.b.exists("nightly")).toBe(false)
  })

  test("remove deletes the task and treats cannot find as success", () => {
    const t = setup()
    t.b.remove("nightly")
    expect(t.calls).toEqual(["schtasks /Delete /F /TN \\Praex\\nightly"])
    const gone = setup(() => ({ code: 1, stderr: "ERROR: The system cannot find the file specified." }))
    expect(() => gone.b.remove("nightly")).not.toThrow()
    // localized text: judged by the Query exit code
    const de = (queryCode: number) =>
      setup((_c, a) =>
        a[0] === "/Delete"
          ? { code: 1, stderr: "FEHLER: Das System kann die angegebene Datei nicht finden.\nmehr" }
          : a[0] === "/Query"
            ? { code: queryCode, stderr: "x" }
            : undefined,
      )
    const goneDe = de(1)
    expect(() => goneDe.b.remove("nightly")).not.toThrow()
    expect(goneDe.calls).toEqual(["schtasks /Delete /F /TN \\Praex\\nightly", "schtasks /Query /TN \\Praex\\nightly"])
    const stillThere = de(0)
    expect(() => stillThere.b.remove("nightly")).toThrow("FEHLER: Das System kann die angegebene Datei nicht finden.")
  })
})

describe("realExec", () => {
  test("a missing command does not throw", () => {
    const r = realExec("praex-no-such-command-xyz", [])
    expect(r.code).not.toBe(0)
    expect(r.stderr.length).toBeGreaterThan(0)
  })
  test("runs a real harmless command", () => {
    const r = realExec(process.execPath, ["--version"])
    expect(r.code).toBe(0)
    expect(r.stdout.length).toBeGreaterThan(0)
  })
})

test("unsupported platform throws", () => {
  expect(() => backendFor({ platform: "freebsd", home: "/x", exec: fake().exec })).toThrow(ScheduleError)
})
