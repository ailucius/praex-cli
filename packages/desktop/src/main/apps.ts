import { execFile } from "node:child_process"
import { access, readFile, readdir } from "node:fs/promises"
import { dirname, extname, join, win32 } from "node:path"
import util from "node:util"

const execFilePromise = util.promisify(execFile)

const exists = (path: string) =>
  access(path)
    .then(() => true)
    .catch(() => false)

function isUnsafeAppName(appName: string): boolean {
  return !appName || appName.includes("/") || appName.includes("\\") || appName.includes("..")
}

export function checkAppExists(appName: string) {
  if (process.platform === "win32") return checkWindowsApp(appName)
  if (process.platform === "linux") return checkLinuxApp(appName)
  return checkMacosApp(appName)
}

type LinuxProbe = {
  which: (cmd: string) => Promise<boolean>
  exists: (path: string) => Promise<boolean>
  home?: string
}

const defaultLinuxProbe: LinuxProbe = {
  which: (cmd) =>
    execFilePromise("which", [cmd])
      .then(() => true)
      .catch(() => false),
  exists,
  home: process.env.HOME,
}

const LINUX_APP_ALIASES: Record<string, string> = {
  "Sublime Text": "subl",
}

export async function checkLinuxApp(appName: string, probe: LinuxProbe = defaultLinuxProbe): Promise<boolean> {
  if (isUnsafeAppName(appName)) return false
  const bin = LINUX_APP_ALIASES[appName] ?? appName
  if (await probe.which(bin)) return true

  const locations = [
    `/usr/bin/${bin}`,
    `/usr/local/bin/${bin}`,
    `/snap/bin/${bin}`,
    `/var/lib/flatpak/exports/bin/${bin}`,
  ]
  if (probe.home) locations.push(join(probe.home, ".local/bin", bin))

  for (const location of locations) {
    if (await probe.exists(location)) return true
  }
  return false
}

export function resolveAppPath(appName: string) {
  if (process.platform !== "win32") return appName
  return resolveWindowsAppPath(appName)
}

async function checkMacosApp(appName: string) {
  if (isUnsafeAppName(appName)) return false
  const locations = [`/Applications/${appName}.app`, `/System/Applications/${appName}.app`]

  const home = process.env.HOME
  if (home) locations.push(`${home}/Applications/${appName}.app`)

  for (const location of locations) {
    if (await exists(location)) return true
  }

  return execFilePromise("which", [appName])
    .then(() => true)
    .catch(() => false)
}

export type WindowsProbe = {
  where: (cmd: string) => Promise<string[]>
  exists: (path: string) => Promise<boolean>
  readFile: (path: string) => Promise<string>
  readdir: (dir: string) => Promise<string[]>
  programFiles?: string
}

const defaultWindowsProbe: WindowsProbe = {
  where: async (cmd) => {
    try {
      const { stdout } = await execFilePromise("where", [cmd])
      return stdout
        .toString()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    } catch {
      return []
    }
  },
  exists,
  readFile: (path) => readFile(path, "utf8"),
  readdir: (dir) => readdir(dir),
  programFiles: process.env.ProgramFiles || "C:\\Program Files",
}

const WINDOWS_APP_COMMANDS: Record<string, readonly string[]> = {
  "Sublime Text": ["subl", "sublime_text"],
}

export async function checkWindowsApp(appName: string, probe: WindowsProbe = defaultWindowsProbe): Promise<boolean> {
  return (await resolveWindowsAppPath(appName, probe)) !== null
}

export async function resolveWindowsAppPath(
  appName: string,
  probe: WindowsProbe = defaultWindowsProbe,
): Promise<string | null> {
  if (isUnsafeAppName(appName)) return null

  const commands = WINDOWS_APP_COMMANDS[appName] ?? [appName]
  const paths: string[] = []
  for (const cmd of commands) {
    const hits = await probe.where(cmd).catch(() => [])
    for (const hit of hits) {
      if (hit && !paths.includes(hit)) paths.push(hit)
    }
  }

  if (paths.length === 0 && appName === "Sublime Text") {
    const programFiles = probe.programFiles || "C:\\Program Files"
    for (const candidate of [
      win32.join(programFiles, "Sublime Text", "sublime_text.exe"),
      win32.join(programFiles, "Sublime Text 3", "sublime_text.exe"),
    ]) {
      if (await probe.exists(candidate)) return candidate
    }
    return null
  }

  if (paths.length === 0) return null

  const hasExt = (filePath: string, ext: string) => win32.extname(filePath).toLowerCase() === `.${ext}`

  const exe = paths.find((filePath) => hasExt(filePath, "exe"))
  if (exe) return exe

  const resolveCmd = async (filePath: string) => {
    let content: string
    try {
      content = await probe.readFile(filePath)
    } catch {
      return null
    }
    for (const token of content.split('"').map((value: string) => value.trim())) {
      const lower = token.toLowerCase()
      if (!lower.includes(".exe")) continue

      const index = lower.indexOf("%~dp0")
      if (index >= 0) {
        const base = win32.dirname(filePath)
        const suffix = token.slice(index + 5)
        const resolved = suffix
          .replace(/\//g, "\\")
          .split("\\")
          .filter((part: string) => part && part !== ".")
          .reduce((current: string, part: string) => {
            if (part === "..") return win32.dirname(current)
            return win32.join(current, part)
          }, base)

        if (await probe.exists(resolved)) return resolved
      }

      if (await probe.exists(token)) return token
    }

    return null
  }

  const batchShims: string[] = []

  for (const filePath of paths) {
    if (hasExt(filePath, "cmd") || hasExt(filePath, "bat")) {
      batchShims.push(filePath)
      const resolved = await resolveCmd(filePath)
      if (resolved) return resolved
    }

    if (!win32.extname(filePath)) {
      const cmd = `${filePath}.cmd`
      if (await probe.exists(cmd)) {
        batchShims.push(cmd)
        const resolved = await resolveCmd(cmd)
        if (resolved) return resolved
      }

      const bat = `${filePath}.bat`
      if (await probe.exists(bat)) {
        batchShims.push(bat)
        const resolved = await resolveCmd(bat)
        if (resolved) return resolved
      }
    }
  }

  const key = appName
    .split("")
    .filter((value: string) => /[a-z0-9]/i.test(value))
    .map((value: string) => value.toLowerCase())
    .join("")

  if (key) {
    for (const filePath of paths) {
      const dirs = [
        win32.dirname(filePath),
        win32.dirname(win32.dirname(filePath)),
        win32.dirname(win32.dirname(win32.dirname(filePath))),
      ]
      for (const dir of dirs) {
        try {
          for (const entry of await probe.readdir(dir)) {
            const candidate = win32.join(dir, entry)
            if (!hasExt(candidate, "exe")) continue
            const stem = entry.replace(/\.exe$/i, "")
            const name = stem
              .split("")
              .filter((value: string) => /[a-z0-9]/i.test(value))
              .map((value: string) => value.toLowerCase())
              .join("")
            if (name.includes(key) || key.includes(name)) return candidate
          }
        } catch {
          continue
        }
      }
    }
  }

  // Prefer an explicit .cmd/.bat shim (launched safely via cmd.exe /d /c) over an extensionless POSIX script.
  if (batchShims.length > 0) return batchShims[0]
  const fallback = paths.find((filePath) => Boolean(extname(filePath)))
  return fallback ?? null
}
