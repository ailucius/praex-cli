import { parseWhen, type When } from "../grammar"
import { XDG_NAMES, type Schedule } from "../store"

// 10 Dec: the unit only ever runs `<bin> schedule run <name>`; the prompt never goes into a unit file.
export const unitName = (name: string) => `praex-schedule-${name}`

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const pad = (n: number) => String(n).padStart(2, "0")

export function onCalendar(w: When): string[] {
  if (w.kind === "hourly") {
    const hour = w.every === 1 ? "*" : `00/${w.every}`
    return [`*-*-* ${hour}:${pad(w.minute)}:00`]
  }
  const time = `${pad(w.hour)}:${pad(w.minute)}:00`
  if (w.days.length === 7) return [`*-*-* ${time}`]
  return [`${w.days.map((d) => DAYS[d]).join(",")} *-*-* ${time}`]
}

// systemd: quote with ", escape \ and ", and double % (specifier char).
const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`
// 10 Dec: ExecStart also expands $NAME, so a literal $ is $$. Environment= does not expand $ (systemd.exec(5)): there
// it stays single.
const execQuote = (s: string) => quote(s).replace(/\$/g, () => "$$")

export function renderUnits(s: Schedule): { service: string; timer: string } {
  const service = [
    "[Unit]",
    `Description=Praex scheduled run: ${s.name}`,
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${execQuote(s.bin)} schedule run ${s.name}`,
    `Environment=${quote(`PATH=${s.path}`)}`,
    ...XDG_NAMES.flatMap((k) => (s.xdg?.[k] ? [`Environment=${quote(`${k}=${s.xdg[k]}`)}`] : [])),
    "",
  ].join("\n")
  const timer = [
    "[Unit]",
    `Description=Praex schedule timer: ${s.name}`,
    "",
    "[Timer]",
    ...onCalendar(parseWhen(s.at)).map((c) => `OnCalendar=${c}`),
    "Persistent=true",
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n")
  return { service, timer }
}
