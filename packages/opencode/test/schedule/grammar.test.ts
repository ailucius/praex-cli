import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { describeWhen, nextRun, parseWhen, ScheduleError } from "../../src/schedule/grammar"

// The tests set their own zone so the DST days are real on any runner. Dates are only
// built inside tests, after beforeAll. bun runs all files in one process, so restore after.
let previousTZ: string | undefined
beforeAll(() => {
  previousTZ = process.env.TZ
  process.env.TZ = "Europe/Sarajevo"
})
afterAll(() => {
  if (previousTZ === undefined) delete process.env.TZ
  else process.env.TZ = previousTZ
})

describe("schedule grammar", () => {
  test("daily and weekdays", () => {
    expect(parseWhen("daily 09:00")).toEqual({ kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6], hour: 9, minute: 0 })
    expect(parseWhen("Weekdays 18:30")).toEqual({ kind: "weekly", days: [1, 2, 3, 4, 5], hour: 18, minute: 30 })
  })

  test("day lists", () => {
    expect(parseWhen("mon,wed,fri 07:05")).toEqual({ kind: "weekly", days: [1, 3, 5], hour: 7, minute: 5 })
    const w = parseWhen("sun,mon,sun 00:00")
    expect(w.kind === "weekly" && w.days).toEqual([0, 1])
  })

  test("hourly and every Nh", () => {
    expect(parseWhen("hourly")).toEqual({ kind: "hourly", every: 1, minute: 0 })
    expect(parseWhen("hourly :15")).toEqual({ kind: "hourly", every: 1, minute: 15 })
    expect(parseWhen("every 6h")).toEqual({ kind: "hourly", every: 6, minute: 0 })
  })

  test("rejections list the forms", () => {
    for (const bad of [
      "daily 9:00",
      "daily 24:00",
      "every 5h",
      "monday 09:00",
      "*/5 * * * *",
      "",
      "daily 09:00 extra",
      "hourly :60",
    ])
      expect(() => parseWhen(bad)).toThrow(
        /Use one of: daily HH:MM, weekdays HH:MM, mon,wed,fri HH:MM, hourly, hourly :MM, every Nh/,
      )
    expect(() => parseWhen("nope")).toThrow(ScheduleError)
  })

  test("describe", () => {
    expect(describeWhen(parseWhen("weekdays 09:00"))).toBe("weekdays at 09:00")
    expect(describeWhen(parseWhen("daily 09:00"))).toBe("daily at 09:00")
    expect(describeWhen(parseWhen("mon,fri 09:00"))).toBe("Mon, Fri at 09:00")
    expect(describeWhen(parseWhen("hourly :15"))).toBe("every hour at :15")
    expect(describeWhen(parseWhen("every 2h"))).toBe("every 2 hours at :00")
  })

  test("nextRun edges", () => {
    const at = (s: string) => new Date(s) // local time strings, no Z
    expect(nextRun(parseWhen("daily 09:00"), at("2026-12-10T09:00:00"))).toEqual(at("2026-12-11T09:00:00"))
    expect(nextRun(parseWhen("weekdays 09:00"), at("2026-12-11T10:00:00"))).toEqual(at("2026-12-14T09:00:00")) // Fri -> Mon
    expect(nextRun(parseWhen("sun 23:59"), at("2026-12-13T23:59:30"))).toEqual(at("2026-12-20T23:59:00"))
    expect(nextRun(parseWhen("every 6h"), at("2026-12-10T23:10:00"))).toEqual(at("2026-12-11T00:00:00"))
    expect(nextRun(parseWhen("hourly :15"), at("2026-12-10T08:15:00"))).toEqual(at("2026-12-10T09:15:00"))
  })

  test("nextRun across DST", () => {
    // 29 Mar 2026: 02:00 -> 03:00 in Europe/Sarajevo; 02:30 does not exist that day
    expect(nextRun(parseWhen("daily 02:30"), new Date("2026-03-28T03:00:00"))).toEqual(new Date("2026-03-30T02:30:00"))
    // 25 Oct 2026: 03:00 -> 02:00; daily 09:00 still lands at 09:00 local
    expect(nextRun(parseWhen("daily 09:00"), new Date("2026-10-24T10:00:00"))).toEqual(new Date("2026-10-25T09:00:00"))
  })
})
