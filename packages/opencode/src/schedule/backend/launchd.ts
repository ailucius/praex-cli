import { parseWhen, type When } from "../grammar"
import { XDG_NAMES, type Schedule } from "../store"
import { xml } from "./xml"

export const label = (name: string) => `ai.praex.schedule.${name}`

type Interval = { Weekday?: number; Hour?: number; Minute: number }

// Weekday uses launchd numbering (0 = Sunday), the same as When.days.
export function calendarIntervals(w: When): Interval[] {
  if (w.kind === "hourly") {
    if (w.every === 1) return [{ Minute: w.minute }]
    const out: Interval[] = []
    for (let h = 0; h < 24; h += w.every) out.push({ Hour: h, Minute: w.minute })
    return out
  }
  if (w.days.length === 7) return [{ Hour: w.hour, Minute: w.minute }]
  return w.days.map((d) => ({ Weekday: d, Hour: w.hour, Minute: w.minute }))
}

export function renderPlist(s: Schedule, log: string): string {
  const str = (v: string) => `<string>${xml(v)}</string>`
  const dict = (i: Interval) =>
    [
      "    <dict>",
      ...(["Weekday", "Hour", "Minute"] as const)
        .filter((k) => i[k] !== undefined)
        .map((k) => `      <key>${k}</key>\n      <integer>${i[k]}</integer>`),
      "    </dict>",
    ].join("\n")
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  ${str(label(s.name))}`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...[s.bin, "schedule", "run", s.name].map((a) => `    ${str(a)}`),
    `  </array>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    `    <key>PATH</key>`,
    `    ${str(s.path)}`,
    ...XDG_NAMES.flatMap((k) => (s.xdg?.[k] ? [`    <key>${k}</key>`, `    ${str(s.xdg[k])}`] : [])),
    `  </dict>`,
    `  <key>StartCalendarInterval</key>`,
    `  <array>`,
    ...calendarIntervals(parseWhen(s.at)).map(dict),
    `  </array>`,
    `  <key>StandardOutPath</key>`,
    `  ${str(log)}`,
    `  <key>StandardErrorPath</key>`,
    `  ${str(log)}`,
    `</dict>`,
    `</plist>`,
    "",
  ].join("\n")
}
