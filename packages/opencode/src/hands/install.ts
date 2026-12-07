import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"

export type Browser = "chrome" | "chromium" | "brave" | "edge"

export const HOST_NAME = "com.praex.hands"

/** Chrome extension IDs allowed to start the host. The first one is the development key. */
export const EXTENSION_IDS: string[] = ["hiknbbociplfeajhnafkobokmbkpmbfe"]

export interface RegistryWriter {
  set(key: string, value: string): void
  remove(key: string): void
  has(key: string): boolean
}

/** Writes the per-user native messaging keys with the reg tool. Missing keys on remove are ignored. */
export function windowsRegistry(): RegistryWriter {
  return {
    set(key, value) {
      const res = spawnSync("reg", ["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"], { stdio: "ignore" })
      if (res.status !== 0) throw new Error(`Could not write registry key ${key}`)
    },
    remove(key) {
      spawnSync("reg", ["delete", key, "/f"], { stdio: "ignore" })
    },
    has(key) {
      return spawnSync("reg", ["query", key], { stdio: "ignore" }).status === 0
    },
  }
}

const BROWSERS: Browser[] = ["chrome", "chromium", "brave", "edge"]

// Browser profile root per platform, relative to home, and the Windows registry parent.
const LINUX: Record<Browser, string> = {
  chrome: ".config/google-chrome",
  chromium: ".config/chromium",
  brave: ".config/BraveSoftware/Brave-Browser",
  edge: ".config/microsoft-edge",
}
const DARWIN: Record<Browser, string> = {
  chrome: "Library/Application Support/Google/Chrome",
  chromium: "Library/Application Support/Chromium",
  brave: "Library/Application Support/BraveSoftware/Brave-Browser",
  edge: "Library/Application Support/Microsoft Edge",
}
const WIN_PROFILE: Record<Browser, string> = {
  chrome: "AppData/Local/Google/Chrome",
  chromium: "AppData/Local/Chromium",
  brave: "AppData/Local/BraveSoftware/Brave-Browser",
  edge: "AppData/Local/Microsoft/Edge",
}
const WIN_KEY: Record<Browser, string> = {
  chrome: "Google\\Chrome",
  chromium: "Chromium",
  brave: "BraveSoftware\\Brave-Browser",
  edge: "Microsoft\\Edge",
}
const registryKey = (browser: Browser) => `HKCU\\Software\\${WIN_KEY[browser]}\\NativeMessagingHosts\\${HOST_NAME}`

const winDir = (home: string) => path.join(home, "AppData", "Local", "praex", "hands")

/** Where each browser looks for native host manifests. On Windows all browsers share one folder. */
export function browserDirs(platform: NodeJS.Platform, home: string): { browser: Browser; dir: string }[] {
  return BROWSERS.map((browser) => ({
    browser,
    dir:
      platform === "win32"
        ? winDir(home)
        : path.join(home, platform === "darwin" ? DARWIN[browser] : LINUX[browser], "NativeMessagingHosts"),
  }))
}

function profileExists(platform: NodeJS.Platform, home: string, browser: Browser): boolean {
  const root = platform === "win32" ? WIN_PROFILE[browser] : platform === "darwin" ? DARWIN[browser] : LINUX[browser]
  return fs.existsSync(path.join(home, root))
}

const launcherName = (platform: NodeJS.Platform) => (platform === "win32" ? "praex-hands-host.cmd" : "praex-hands-host.sh")
const manifestName = `${HOST_NAME}.json`

function launcherText(platform: NodeJS.Platform, binary: string, args: string[]): string {
  const parts = [binary, ...args]
  if (platform === "win32") {
    const q = parts.map((p) => `"${p.replace(/%/g, "%%")}"`).join(" ")
    return `@echo off\r\n${q} hands host %*\r\n`
  }
  const q = parts.map((p) => `"${p.replace(/(["\\$`])/g, "\\$1")}"`).join(" ")
  return `#!/bin/sh\nexec ${q} hands host "$@"\n`
}

export interface InstallOptions {
  platform: NodeJS.Platform
  home: string
  /** Absolute path of the program the launcher runs. */
  binary: string
  /** Arguments placed between the program and `hands host` (for source runs). */
  args?: string[]
  extensionIds: string[]
  registry?: RegistryWriter
  /** Only write for browsers whose profile folder exists. */
  onlyExisting?: boolean
}

/** Writes manifests and launchers. `written` lists every file written, manifests and launchers. */
export function install(opts: InstallOptions): { written: string[]; browsers: string[] } {
  const written: string[] = []
  const browsers: string[] = []
  const registry = opts.platform === "win32" ? (opts.registry ?? windowsRegistry()) : undefined
  const text = launcherText(opts.platform, opts.binary, opts.args ?? [])
  for (const { browser, dir } of browserDirs(opts.platform, opts.home)) {
    if (opts.onlyExisting && !profileExists(opts.platform, opts.home, browser)) continue
    const launcher = path.join(dir, launcherName(opts.platform))
    const manifest = path.join(dir, manifestName)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(launcher, text, { mode: 0o755 })
    if (opts.platform !== "win32") fs.chmodSync(launcher, 0o755)
    fs.writeFileSync(
      manifest,
      JSON.stringify(
        {
          name: HOST_NAME,
          description: "Praex browser control",
          path: launcher,
          type: "stdio",
          allowed_origins: opts.extensionIds.map((id) => `chrome-extension://${id}/`),
        },
        null,
        2,
      ),
    )
    for (const file of [manifest, launcher]) if (!written.includes(file)) written.push(file)
    registry?.set(registryKey(browser), manifest)
    browsers.push(browser)
  }
  return { written, browsers }
}

export interface UninstallOptions {
  platform: NodeJS.Platform
  home: string
  registry?: RegistryWriter
  onlyExisting?: boolean
}

/** Removes what install wrote. `removed` lists files deleted and registry keys cleared. */
export function uninstall(opts: UninstallOptions): { removed: string[] } {
  const removed: string[] = []
  const registry = opts.platform === "win32" ? (opts.registry ?? windowsRegistry()) : undefined
  for (const { browser, dir } of browserDirs(opts.platform, opts.home)) {
    for (const name of [manifestName, launcherName(opts.platform)]) {
      const file = path.join(dir, name)
      if (!fs.existsSync(file) || removed.includes(file)) continue
      fs.rmSync(file, { force: true })
      removed.push(file)
    }
    if (registry) {
      const key = registryKey(browser)
      registry.remove(key)
      removed.push(key)
    }
  }
  if (opts.platform === "win32") {
    const dir = winDir(opts.home)
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
  }
  return { removed }
}

// On Windows all browsers share one manifest, so a browser counts only when its registry key exists too.
function registered(opts: { platform: NodeJS.Platform; home: string; registry?: RegistryWriter }) {
  const out: { browser: Browser; manifest: string }[] = []
  const registry = opts.platform === "win32" ? (opts.registry ?? windowsRegistry()) : undefined
  for (const { browser, dir } of browserDirs(opts.platform, opts.home)) {
    const manifest = path.join(dir, manifestName)
    if (!fs.existsSync(manifest)) continue
    if (registry && !registry.has(registryKey(browser))) continue
    out.push({ browser, manifest })
  }
  return out
}

export function isInstalled(opts: { platform: NodeJS.Platform; home: string; registry?: RegistryWriter }): boolean {
  return registered(opts).length > 0
}

/** Browsers with a host manifest, and whether any launcher points at a program that no longer exists. */
export function hostStatus(opts: { platform: NodeJS.Platform; home: string; registry?: RegistryWriter }): {
  browsers: string[]
  moved: boolean
} {
  const browsers: string[] = []
  let moved = false
  for (const { browser, manifest } of registered(opts)) {
    browsers.push(browser)
    try {
      const launcher = JSON.parse(fs.readFileSync(manifest, "utf8")).path as string
      const binary = firstPath(fs.readFileSync(launcher, "utf8"))
      if (binary && !fs.existsSync(binary)) moved = true
    } catch {
      moved = true
    }
  }
  return { browsers, moved }
}

// The first quoted absolute path in a launcher is the program it runs.
function firstPath(text: string): string | undefined {
  const win = text.startsWith("@echo")
  for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const p = win ? m[1].replace(/%%/g, "%") : m[1].replace(/\\(["\\$`])/g, "$1")
    if (path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p)) return p
  }
  return undefined
}
