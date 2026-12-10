import { describe, expect, test } from "bun:test"
import { parseWhen } from "../../src/schedule/grammar"
import type { Schedule } from "../../src/schedule/store"
import { calendarIntervals, label, renderPlist } from "../../src/schedule/backend/launchd"
import { renderTaskXml, taskName } from "../../src/schedule/backend/schtasks"
import { onCalendar, renderUnits, unitName } from "../../src/schedule/backend/systemd"
import { xml } from "../../src/schedule/backend/xml"

const sched = (at: string, extra: Partial<Schedule> = {}): Schedule => ({
  name: "nightly",
  prompt: "do the thing",
  at,
  dir: "/home/u/My Repo",
  branch: "main",
  quiet: false,
  bin: "/opt/my apps/praex",
  path: "/usr/bin:/opt/100%/bin",
  created: 0,
  ...extra,
})

describe("systemd", () => {
  test("names", () => expect(unitName("nightly")).toBe("praex-schedule-nightly"))

  test("onCalendar", () => {
    expect(onCalendar(parseWhen("weekdays 09:00"))).toEqual(["Mon,Tue,Wed,Thu,Fri *-*-* 09:00:00"])
    expect(onCalendar(parseWhen("daily 09:00"))).toEqual(["*-*-* 09:00:00"])
    expect(onCalendar(parseWhen("mon,wed 07:05"))).toEqual(["Mon,Wed *-*-* 07:05:00"])
    expect(onCalendar(parseWhen("hourly :15"))).toEqual(["*-*-* *:15:00"])
    expect(onCalendar(parseWhen("every 6h"))).toEqual(["*-*-* 00/6:00:00"])
  })

  test("units quote the binary and double percent signs", () => {
    const { service, timer } = renderUnits(sched("weekdays 09:00"))
    expect(service).toContain("Type=oneshot")
    expect(service).toContain('ExecStart="/opt/my apps/praex" schedule run nightly')
    expect(service).toContain('Environment="PATH=/usr/bin:/opt/100%%/bin"')
    expect(service).not.toContain("do the thing")
    expect(timer).toContain("Persistent=true")
    expect(timer).toContain("OnCalendar=Mon,Tue,Wed,Thu,Fri *-*-* 09:00:00")
    expect(timer).toContain("WantedBy=timers.target")
  })

  test("a $ in the binary path is doubled in ExecStart only; Environment keeps it single", () => {
    const { service } = renderUnits(sched("daily 09:00", { bin: "/opt/my$dir/praex", path: "/a$b/bin" }))
    expect(service).toContain('ExecStart="/opt/my$$dir/praex" schedule run nightly')
    expect(service).toContain('Environment="PATH=/a$b/bin"')
  })

  test("pinned XDG folders become Environment lines next to PATH, in a fixed order", () => {
    const { service } = renderUnits(
      sched("daily 09:00", { xdg: { XDG_STATE_HOME: "/s t/state", XDG_CONFIG_HOME: '/c"fg/100%' } }),
    )
    const env = service.split("\n").filter((l) => l.startsWith("Environment="))
    expect(env).toEqual([
      'Environment="PATH=/usr/bin:/opt/100%%/bin"',
      'Environment="XDG_CONFIG_HOME=/c\\"fg/100%%"',
      'Environment="XDG_STATE_HOME=/s t/state"',
    ])
  })

  test("an older record without xdg renders only PATH", () => {
    const { service } = renderUnits(sched("daily 09:00"))
    expect(service.split("\n").filter((l) => l.startsWith("Environment="))).toEqual(['Environment="PATH=/usr/bin:/opt/100%%/bin"'])
  })
})

describe("launchd", () => {
  test("label", () => expect(label("nightly")).toBe("ai.praex.schedule.nightly"))

  test("calendarIntervals", () => {
    const wk = calendarIntervals(parseWhen("weekdays 09:00"))
    expect(wk).toHaveLength(5)
    expect(wk.map((d) => d.Weekday)).toEqual([1, 2, 3, 4, 5])
    expect(wk.every((d) => d.Hour === 9 && d.Minute === 0)).toBe(true)
    expect(calendarIntervals(parseWhen("every 6h")).map((d) => d.Hour)).toEqual([0, 6, 12, 18])
    expect(calendarIntervals(parseWhen("hourly :15"))).toEqual([{ Minute: 15 }])
    expect(calendarIntervals(parseWhen("daily 09:00"))).toEqual([{ Hour: 9, Minute: 0 }])
  })

  test("plist is escaped and complete", () => {
    const p = renderPlist(sched("weekdays 09:00", { path: "/a&b:/c<d" }), "/logs/a&b.log")
    const args = p.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)![1]
    expect([...args.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1])).toEqual([
      "/opt/my apps/praex",
      "schedule",
      "run",
      "nightly",
    ])
    expect(p).toContain("<string>ai.praex.schedule.nightly</string>")
    expect(p).toContain("<key>EnvironmentVariables</key>")
    expect(p).toContain("<string>/a&amp;b:/c&lt;d</string>")
    expect(p).toContain("<key>StandardOutPath</key>\n  <string>/logs/a&amp;b.log</string>")
    expect(p).toContain("<key>StandardErrorPath</key>\n  <string>/logs/a&amp;b.log</string>")
    expect(p).not.toContain("do the thing")
  })

  test("pinned XDG folders go into EnvironmentVariables after PATH", () => {
    const p = renderPlist(sched("daily 09:00", { path: "/usr/bin", xdg: { XDG_DATA_HOME: "/d&x", XDG_CACHE_HOME: "/c" } }), "/l.log")
    const env = p.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)![1]
    expect([...env.matchAll(/<(key|string)>(.*?)<\/\1>/g)].map((m) => m[2])).toEqual([
      "PATH",
      "/usr/bin",
      "XDG_DATA_HOME",
      "/d&amp;x",
      "XDG_CACHE_HOME",
      "/c",
    ])
    const old = renderPlist(sched("daily 09:00", { path: "/usr/bin" }), "/l.log")
    expect(old).not.toContain("XDG_")
  })
})

describe("schtasks", () => {
  test("taskName", () => expect(taskName("nightly")).toBe("\\Praex\\nightly"))

  test("weekly task", () => {
    const x = renderTaskXml(sched("weekdays 09:00"), new Date(2026, 11, 10, 8, 30, 0))
    for (const d of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]) expect(x).toContain(`<${d} />`)
    expect(x).not.toContain("<Saturday />")
    expect(x).toContain("<StartBoundary>2026-12-10T09:00:00</StartBoundary>")
    expect(x).toContain("<StartWhenAvailable>true</StartWhenAvailable>")
    expect(x).toContain("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>")
    expect(x).toContain("<LogonType>InteractiveToken</LogonType>")
    expect(x).toContain("<Command>/opt/my apps/praex</Command>")
    expect(x).toContain("<Arguments>schedule run nightly</Arguments>")
    expect(x).not.toContain("do the thing")
  })

  test("hourly task repeats", () => {
    const x = renderTaskXml(sched("every 2h"), new Date(2026, 11, 10, 8, 30, 0))
    expect(x).toContain("<Interval>PT2H</Interval>")
    expect(x).toContain("<Duration>P1D</Duration>")
    expect(x).toContain("<DaysInterval>1</DaysInterval>")
    expect(x).toContain("<StartBoundary>2026-12-10T00:00:00</StartBoundary>")
  })

  test("escapes xml", () => {
    expect(xml(`a&b<c>"d'`)).toBe("a&amp;b&lt;c&gt;&quot;d&apos;")
    expect(renderTaskXml(sched("daily 09:00", { bin: "C:\\Program Files\\a&b\\praex.exe" }), new Date())).toContain(
      "<Command>C:\\Program Files\\a&amp;b\\praex.exe</Command>",
    )
  })
})
