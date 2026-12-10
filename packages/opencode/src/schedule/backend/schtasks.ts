import { parseWhen } from "../grammar"
import type { Schedule } from "../store"
import { xml } from "./xml"

export const taskName = (name: string) => `\\Praex\\${name}`

const DAY_TAGS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const pad = (n: number) => String(n).padStart(2, "0")

// 10 Dec: returns the XML as a string; the UTF-16 encoding for schtasks happens in the backend.
export function renderTaskXml(s: Schedule, start: Date): string {
  const w = parseWhen(s.at)
  const date = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`
  const trigger =
    w.kind === "weekly"
      ? [
          `    <CalendarTrigger>`,
          `      <StartBoundary>${date}T${pad(w.hour)}:${pad(w.minute)}:00</StartBoundary>`,
          `      <Enabled>true</Enabled>`,
          `      <ScheduleByWeek>`,
          `        <WeeksInterval>1</WeeksInterval>`,
          `        <DaysOfWeek>`,
          ...w.days.map((d) => `          <${DAY_TAGS[d]} />`),
          `        </DaysOfWeek>`,
          `      </ScheduleByWeek>`,
          `    </CalendarTrigger>`,
        ]
      : [
          `    <CalendarTrigger>`,
          `      <StartBoundary>${date}T00:${pad(w.minute)}:00</StartBoundary>`,
          `      <Enabled>true</Enabled>`,
          `      <Repetition>`,
          `        <Interval>PT${w.every}H</Interval>`,
          `        <Duration>P1D</Duration>`,
          `      </Repetition>`,
          `      <ScheduleByDay>`,
          `        <DaysInterval>1</DaysInterval>`,
          `      </ScheduleByDay>`,
          `    </CalendarTrigger>`,
        ]
  return [
    `<?xml version="1.0" encoding="UTF-16"?>`,
    `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
    `  <Triggers>`,
    ...trigger,
    `  </Triggers>`,
    `  <Principals>`,
    `    <Principal id="Author">`,
    `      <LogonType>InteractiveToken</LogonType>`,
    `      <RunLevel>LeastPrivilege</RunLevel>`,
    `    </Principal>`,
    `  </Principals>`,
    `  <Settings>`,
    `    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
    `    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`,
    `    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`,
    `    <StartWhenAvailable>true</StartWhenAvailable>`,
    `    <ExecutionTimeLimit>PT2H</ExecutionTimeLimit>`,
    `    <Enabled>true</Enabled>`,
    `  </Settings>`,
    `  <Actions Context="Author">`,
    `    <Exec>`,
    `      <Command>${xml(s.bin)}</Command>`,
    `      <Arguments>${xml(`schedule run ${s.name}`)}</Arguments>`,
    `    </Exec>`,
    `  </Actions>`,
    `</Task>`,
    "",
  ].join("\n")
}
