// 10 Dec: plain-words time grammar for `praex schedule`. No cron: a few forms, each with one meaning.

export type When =
  | { kind: "weekly"; days: number[]; hour: number; minute: number } // days: 0=Sun..6=Sat, sorted, unique
  | { kind: "hourly"; every: 1 | 2 | 3 | 4 | 6 | 8 | 12; minute: number } // hours aligned to midnight

export class ScheduleError extends Error {}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]
const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const EVERY = [2, 3, 4, 6, 8, 12] as const

const pad = (n: number) => String(n).padStart(2, "0")

function fail(text: string): never {
  throw new ScheduleError(
    `Unknown time "${text}". Use one of: daily HH:MM, weekdays HH:MM, mon,wed,fri HH:MM, hourly, hourly :MM, every Nh (N is 2, 3, 4, 6, 8 or 12).`,
  )
}

function clock(part: string | undefined): { hour: number; minute: number } | undefined {
  const m = part?.match(/^(\d{2}):(\d{2})$/)
  if (!m) return undefined
  const hour = Number(m[1])
  const minute = Number(m[2])
  if (hour > 23 || minute > 59) return undefined
  return { hour, minute }
}

export function parseWhen(text: string): When {
  const parts = text.trim().toLowerCase().split(/\s+/)
  const [head, rest, ...extra] = parts
  if (!head || extra.length) return fail(text)

  if (head === "hourly") {
    if (rest === undefined) return { kind: "hourly", every: 1, minute: 0 }
    const m = rest.match(/^:(\d{2})$/)
    if (!m || Number(m[1]) > 59) return fail(text)
    return { kind: "hourly", every: 1, minute: Number(m[1]) }
  }

  if (head === "every") {
    const m = rest?.match(/^(\d+)h$/)
    const n = m ? Number(m[1]) : 0
    if (!(EVERY as readonly number[]).includes(n)) return fail(text)
    return { kind: "hourly", every: n as 2 | 3 | 4 | 6 | 8 | 12, minute: 0 }
  }

  const t = clock(rest)
  if (!t) return fail(text)
  if (head === "daily") return { kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6], ...t }
  if (head === "weekdays") return { kind: "weekly", days: [1, 2, 3, 4, 5], ...t }

  const days = new Set<number>()
  for (const name of head.split(",")) {
    const i = DAYS.indexOf(name)
    if (i < 0) return fail(text)
    days.add(i)
  }
  return { kind: "weekly", days: [...days].sort((a, b) => a - b), ...t }
}

export function describeWhen(w: When): string {
  if (w.kind === "hourly") {
    const at = `:${pad(w.minute)}`
    return w.every === 1 ? `every hour at ${at}` : `every ${w.every} hours at ${at}`
  }
  const at = `${pad(w.hour)}:${pad(w.minute)}`
  if (w.days.length === 7) return `daily at ${at}`
  if (w.days.join() === "1,2,3,4,5") return `weekdays at ${at}`
  return `${w.days.map((d) => DAY_LABELS[d]).join(", ")} at ${at}`
}

// Local machine time, strictly after `now`. Walks local date fields; a time the clock skips
// (spring-forward gap) does not exist that day and is skipped.
export function nextRun(w: When, now: Date): Date {
  for (let offset = 0; offset < 9; offset++) {
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset)
    const hours = w.kind === "weekly" ? [w.hour] : Array.from({ length: 24 / w.every }, (_, i) => i * w.every)
    if (w.kind === "weekly" && !w.days.includes(base.getDay())) continue
    for (const hour of hours) {
      const c = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour, w.minute)
      if (c.getHours() !== hour || c.getMinutes() !== w.minute) continue
      if (c.getTime() > now.getTime()) return c
    }
  }
  throw new ScheduleError("Could not work out the next run time.")
}
