import fs from "fs"
import os from "os"
import path from "path"
import { ScheduleError } from "../grammar"
import { SchedulePaths, type Schedule } from "../store"
import { label, renderPlist } from "./launchd"
import { renderTaskXml, taskName } from "./schtasks"
import { renderUnits, unitName } from "./systemd"

export type Exec = (cmd: string, args: string[]) => { code: number; stdout: string; stderr: string }

export interface Backend {
  install(s: Schedule): void
  remove(name: string): void
  exists(name: string): boolean
  hint(): string | undefined
}

// 10 Dec: never throws; a missing command is a non-zero code with the error text in stderr.
export const realExec: Exec = (cmd, args) => {
  try {
    const r = Bun.spawnSync([cmd, ...args], { stdout: "pipe", stderr: "pipe" })
    return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
  } catch (e) {
    return { code: 127, stdout: "", stderr: e instanceof Error ? e.message : String(e) }
  }
}

const firstLine = (s: string) => s.split(/\r?\n/).find((l) => l.trim())?.trim() ?? ""

function must(exec: Exec, cmd: string, args: string[]) {
  const r = exec(cmd, args)
  if (r.code !== 0) throw new ScheduleError(firstLine(r.stderr) || firstLine(r.stdout) || `${cmd} failed with code ${r.code}`)
}

const rmQuiet = (file: string) => fs.rmSync(file, { force: true })

type Opts = { platform: NodeJS.Platform; home: string; exec: Exec; uid?: number; logs?: string; tmp?: string }

function linux(o: Opts): Backend {
  const dir = path.join(o.home, ".config", "systemd", "user")
  const files = (name: string) => ({
    service: path.join(dir, `${unitName(name)}.service`),
    timer: path.join(dir, `${unitName(name)}.timer`),
  })
  const ctl = (...a: string[]) => o.exec("systemctl", ["--user", ...a])
  return {
    install(s) {
      if (ctl("show-environment").code !== 0)
        throw new ScheduleError("Scheduled runs need systemd on Linux (systemctl --user is not available here).")
      const f = files(s.name)
      const u = renderUnits(s)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(f.service, u.service)
      fs.writeFileSync(f.timer, u.timer)
      must(o.exec, "systemctl", ["--user", "daemon-reload"])
      must(o.exec, "systemctl", ["--user", "enable", "--now", `${unitName(s.name)}.timer`])
    },
    remove(name) {
      const f = files(name)
      ctl("disable", "--now", `${unitName(name)}.timer`)
      rmQuiet(f.service)
      rmQuiet(f.timer)
      ctl("daemon-reload")
    },
    exists: (name) => fs.existsSync(files(name).timer),
    hint() {
      const user = os.userInfo().username
      const r = o.exec("loginctl", ["show-user", user, "-p", "Linger"])
      if (r.code !== 0 || !/Linger=no/.test(r.stdout)) return undefined
      return `Scheduled runs only fire while you are logged in. To run them when logged out, run: loginctl enable-linger ${user}`
    },
  }
}

function darwin(o: Opts): Backend {
  const dir = path.join(o.home, "Library", "LaunchAgents")
  const plist = (name: string) => path.join(dir, `${label(name)}.plist`)
  const uid = o.uid ?? process.getuid?.() ?? 0
  const logs = o.logs ?? SchedulePaths.logs()
  return {
    install(s) {
      fs.mkdirSync(dir, { recursive: true })
      fs.mkdirSync(logs, { recursive: true })
      const file = plist(s.name)
      fs.writeFileSync(file, renderPlist(s, path.join(logs, `${s.name}.log`)))
      // 10 Dec: bootout first so a re-add over a loaded job reloads it; a job that is not loaded fails, ignored.
      o.exec("launchctl", ["bootout", `gui/${uid}/${label(s.name)}`])
      must(o.exec, "launchctl", ["bootstrap", `gui/${uid}`, file])
    },
    remove(name) {
      o.exec("launchctl", ["bootout", `gui/${uid}/${label(name)}`])
      rmQuiet(plist(name))
    },
    exists: (name) => fs.existsSync(plist(name)),
    hint: () => undefined,
  }
}

function windows(o: Opts): Backend {
  const tmp = o.tmp ?? os.tmpdir()
  const missing = (s: string) => /cannot find|does not exist/i.test(s)
  return {
    install(s) {
      fs.mkdirSync(tmp, { recursive: true })
      const file = path.join(tmp, `praex-schedule-${s.name}-${process.pid}-${Date.now()}.xml`)
      // 10 Dec: the XML declares UTF-16, so the file is UTF-16LE with a BOM.
      const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(renderTaskXml(s, new Date()), "utf16le")])
      fs.writeFileSync(file, body)
      try {
        must(o.exec, "schtasks", ["/Create", "/F", "/TN", taskName(s.name), "/XML", file])
      } finally {
        rmQuiet(file)
      }
    },
    remove(name) {
      const r = o.exec("schtasks", ["/Delete", "/F", "/TN", taskName(name)])
      if (r.code === 0 || missing(r.stderr + r.stdout)) return
      // 10 Dec: the message is localized, so a failed delete is judged by a Query: no task left means success.
      if (o.exec("schtasks", ["/Query", "/TN", taskName(name)]).code !== 0) return
      throw new ScheduleError(firstLine(r.stderr) || firstLine(r.stdout))
    },
    exists: (name) => o.exec("schtasks", ["/Query", "/TN", taskName(name)]).code === 0,
    hint: () => undefined,
  }
}

export function backendFor(opts: Opts): Backend {
  if (opts.platform === "linux") return linux(opts)
  if (opts.platform === "darwin") return darwin(opts)
  if (opts.platform === "win32") return windows(opts)
  throw new ScheduleError(`Scheduled runs are not supported on ${opts.platform}.`)
}
