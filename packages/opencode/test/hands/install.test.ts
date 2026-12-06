import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { browserDirs, hostStatus, install, isInstalled, uninstall, type RegistryWriter } from "../../src/hands/install"

const roots: string[] = []
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hands-install-"))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const fakeRegistry = () => {
  const keys = new Map<string, string>()
  const calls: string[] = []
  const writer: RegistryWriter = {
    set: (key, value) => {
      calls.push(`set ${key}`)
      keys.set(key, value)
    },
    remove: (key) => {
      calls.push(`remove ${key}`)
      keys.delete(key)
    },
    has: (key) => keys.has(key),
  }
  return { writer, keys, calls }
}

const IDS = ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]
const BIN = "/opt/my apps/praex"

const manifests = (home: string, platform: NodeJS.Platform) =>
  browserDirs(platform, home)
    .map((b) => path.join(b.dir, "com.praex.hands.json"))
    .filter((f) => fs.existsSync(f))

describe("browserDirs", () => {
  test("linux", () => {
    expect(browserDirs("linux", "/h")).toEqual([
      { browser: "chrome", dir: "/h/.config/google-chrome/NativeMessagingHosts" },
      { browser: "chromium", dir: "/h/.config/chromium/NativeMessagingHosts" },
      { browser: "brave", dir: "/h/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts" },
      { browser: "edge", dir: "/h/.config/microsoft-edge/NativeMessagingHosts" },
    ])
  })
  test("darwin", () => {
    const dirs = browserDirs("darwin", "/h").map((b) => b.dir)
    expect(dirs).toEqual([
      "/h/Library/Application Support/Google/Chrome/NativeMessagingHosts",
      "/h/Library/Application Support/Chromium/NativeMessagingHosts",
      "/h/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts",
      "/h/Library/Application Support/Microsoft Edge/NativeMessagingHosts",
    ])
  })
  test("win32 shares one manifest folder", () => {
    const dirs = browserDirs("win32", "/h").map((b) => b.dir)
    expect(new Set(dirs)).toEqual(new Set(["/h/AppData/Local/praex/hands"]))
  })
})

describe("install on linux", () => {
  test("writes a manifest and launcher for each existing browser only", () => {
    const home = tmp()
    fs.mkdirSync(path.join(home, ".config/google-chrome"), { recursive: true })
    fs.mkdirSync(path.join(home, ".config/BraveSoftware/Brave-Browser"), { recursive: true })
    const res = install({ platform: "linux", home, binary: BIN, extensionIds: IDS, onlyExisting: true })
    expect(res.browsers.sort()).toEqual(["brave", "chrome"])
    const files = manifests(home, "linux")
    expect(files.length).toBe(2)
    expect(res.written.filter((f) => f.endsWith("com.praex.hands.json")).sort()).toEqual([...files].sort())
    for (const file of files) {
      const m = JSON.parse(fs.readFileSync(file, "utf8"))
      expect(m.name).toBe("com.praex.hands")
      expect(m.type).toBe("stdio")
      expect(m.allowed_origins).toEqual(IDS.map((id) => `chrome-extension://${id}/`))
      expect(path.isAbsolute(m.path)).toBe(true)
      const stat = fs.statSync(m.path)
      expect(stat.mode & 0o111).not.toBe(0)
      const text = fs.readFileSync(m.path, "utf8")
      expect(text).toContain(BIN)
      expect(text).toContain(`exec "${BIN}" hands host`)
      expect(text).toContain(" hands host")
    }
    expect(fs.existsSync(path.join(home, ".config/chromium"))).toBe(false)
    expect(isInstalled({ platform: "linux", home })).toBe(true)
  })

  test("without onlyExisting every browser gets a manifest", () => {
    const home = tmp()
    install({ platform: "linux", home, binary: BIN, extensionIds: IDS })
    expect(manifests(home, "linux").length).toBe(4)
  })

  test("extra launcher arguments come before hands host", () => {
    const home = tmp()
    install({ platform: "linux", home, binary: "/usr/bin/bun", args: ["run", "/src/my app/index.ts"], extensionIds: IDS })
    const file = manifests(home, "linux")[0]
    const text = fs.readFileSync(JSON.parse(fs.readFileSync(file, "utf8")).path, "utf8")
    expect(text).toContain('exec "/usr/bin/bun" "run" "/src/my app/index.ts" hands host "$@"')
  })

  test("isInstalled is false on an empty home", () => {
    expect(isInstalled({ platform: "linux", home: tmp() })).toBe(false)
  })
})

describe("install on darwin", () => {
  test("uses Library/Application Support", () => {
    const home = tmp()
    fs.mkdirSync(path.join(home, "Library/Application Support/Google/Chrome"), { recursive: true })
    const res = install({ platform: "darwin", home, binary: BIN, extensionIds: IDS, onlyExisting: true })
    expect(res.browsers).toEqual(["chrome"])
    expect(fs.existsSync(path.join(home, "Library/Application Support/Google/Chrome/NativeMessagingHosts/com.praex.hands.json"))).toBe(true)
  })
})

describe("install on win32", () => {
  test("manifest in the praex folder, cmd launcher, registry key per browser", () => {
    const home = tmp()
    fs.mkdirSync(path.join(home, "AppData/Local/Google/Chrome"), { recursive: true })
    const reg = fakeRegistry()
    const res = install({
      platform: "win32",
      home,
      binary: "C:\\Program Files\\praex\\praex.exe",
      extensionIds: IDS,
      registry: reg.writer,
      onlyExisting: true,
    })
    expect(res.browsers).toEqual(["chrome"])
    const manifest = path.join(home, "AppData/Local/praex/hands/com.praex.hands.json")
    expect(fs.existsSync(manifest)).toBe(true)
    const m = JSON.parse(fs.readFileSync(manifest, "utf8"))
    expect(m.path.endsWith(".cmd")).toBe(true)
    const text = fs.readFileSync(m.path, "utf8")
    expect(text.startsWith("@echo off")).toBe(true)
    expect(text).toContain('"C:\\Program Files\\praex\\praex.exe" hands host %*')
    expect(reg.keys.get("HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.praex.hands")).toBe(manifest)
    expect(reg.keys.size).toBe(1)
  })
})

describe("uninstall", () => {
  test("linux removes what install wrote and nothing else", () => {
    const home = tmp()
    const dir = path.join(home, ".config/google-chrome/NativeMessagingHosts")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "other.host.json"), "{}")
    const res = install({ platform: "linux", home, binary: BIN, extensionIds: IDS, onlyExisting: true })
    const out = uninstall({ platform: "linux", home })
    expect(out.removed.sort()).toEqual([...res.written].sort())
    expect(fs.readdirSync(dir)).toEqual(["other.host.json"])
    expect(isInstalled({ platform: "linux", home })).toBe(false)
  })

  test("win32 removes files and registry keys", () => {
    const home = tmp()
    const reg = fakeRegistry()
    install({ platform: "win32", home, binary: "C:\\praex.exe", extensionIds: IDS, registry: reg.writer })
    expect(reg.keys.size).toBe(4)
    const out = uninstall({ platform: "win32", home, registry: reg.writer })
    expect(reg.keys.size).toBe(0)
    expect(out.removed.length).toBeGreaterThanOrEqual(6)
    expect(fs.existsSync(path.join(home, "AppData/Local/praex/hands/com.praex.hands.json"))).toBe(false)
  })

  test("is quiet when nothing is installed", () => {
    expect(uninstall({ platform: "linux", home: tmp() }).removed).toEqual([])
  })
})

describe("hostStatus", () => {
  test("lists browsers and reports a moved binary", () => {
    const home = tmp()
    fs.mkdirSync(path.join(home, ".config/chromium"), { recursive: true })
    const gone = path.join(home, "gone", "praex")
    install({ platform: "linux", home, binary: gone, extensionIds: IDS, onlyExisting: true })
    const s = hostStatus({ platform: "linux", home })
    expect(s.browsers).toEqual(["chromium"])
    expect(s.moved).toBe(true)
  })

  test("not moved when the binary exists", () => {
    const home = tmp()
    fs.mkdirSync(path.join(home, ".config/chromium"), { recursive: true })
    const bin = path.join(home, "my bin", "praex")
    fs.mkdirSync(path.dirname(bin))
    fs.writeFileSync(bin, "")
    install({ platform: "linux", home, binary: bin, extensionIds: IDS, onlyExisting: true })
    expect(hostStatus({ platform: "linux", home }).moved).toBe(false)
  })

  test("win32 reports only browsers whose registry key exists", () => {
    const home = tmp()
    const reg = fakeRegistry()
    install({ platform: "win32", home, binary: "C:\\praex.exe", extensionIds: IDS, registry: reg.writer })
    reg.writer.remove("HKCU\\Software\\Chromium\\NativeMessagingHosts\\com.praex.hands")
    reg.writer.remove("HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.praex.hands")
    expect(hostStatus({ platform: "win32", home, registry: reg.writer }).browsers).toEqual(["chrome", "brave"])
  })

  test("win32 manifest without registry keys is not installed", () => {
    const home = tmp()
    const reg = fakeRegistry()
    install({ platform: "win32", home, binary: "C:\\praex.exe", extensionIds: IDS, registry: reg.writer })
    expect(isInstalled({ platform: "win32", home, registry: reg.writer })).toBe(true)
    reg.keys.clear()
    expect(isInstalled({ platform: "win32", home, registry: reg.writer })).toBe(false)
    expect(hostStatus({ platform: "win32", home, registry: reg.writer }).browsers).toEqual([])
  })

  test("empty when nothing is installed", () => {
    expect(hostStatus({ platform: "linux", home: tmp() })).toEqual({ browsers: [], moved: false })
  })
})
