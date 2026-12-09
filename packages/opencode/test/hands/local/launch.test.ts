import { afterEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { findBrowser, launch, makeProfileDir, sweepProfiles, NO_BROWSER, ROOT } from "../../../src/hands/local/launch"
import { chromeBinary } from "../e2e/harness"

const chrome = chromeBinary()

const base = (over: Partial<Parameters<typeof findBrowser>[0]> = {}) => ({
  env: {},
  platform: "linux" as NodeJS.Platform,
  home: "/home/u",
  exists: () => false,
  which: () => undefined,
  ...over,
})

test("exact texts", () => {
  expect(NO_BROWSER).toBe("The test browser needs Chrome, Chromium, Edge or Brave. None was found. Install one, or set PRAEX_BROWSER to its path.")
  expect(ROOT).toBe("Chrome will not run as root with its sandbox on. Run Praex as a normal user, or set PRAEX_BROWSER_NO_SANDBOX=1 to run it without the sandbox.")
})

test("PRAEX_BROWSER wins", () => {
  const r = findBrowser(base({ env: { PRAEX_BROWSER: "/x/chrome" }, exists: (p) => p === "/x/chrome", which: () => "/usr/bin/chromium" }))
  expect(r).toBe("/x/chrome")
})

test("linux search order", () => {
  const known: Record<string, string> = { chromium: "/usr/bin/chromium", "google-chrome": "/usr/bin/google-chrome" }
  expect(findBrowser(base({ which: (n) => known[n] }))).toBe("/usr/bin/google-chrome")
  const order: string[] = []
  findBrowser(base({ which: (n) => (order.push(n), undefined) }))
  expect(order).toEqual(["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"])
})

test("mac bundles, /Applications before ~/Applications", () => {
  const sys = "/Applications/Chromium.app/Contents/MacOS/Chromium"
  const usr = "/Users/u/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  const mac = (exists: (p: string) => boolean) => findBrowser(base({ platform: "darwin", home: "/Users/u", exists }))
  expect(mac((p) => p === sys || p === usr)).toBe(sys)
  expect(mac((p) => p === usr)).toBe(usr)
})

test("nothing found gives undefined, launch gives NO_BROWSER", async () => {
  expect(findBrowser(base())).toBeUndefined()
  await expect(launch({ profileDir: "/nonexistent", env: { PATH: "/nonexistent" } })).rejects.toThrow(NO_BROWSER)
})

test("root without the opt-in gives ROOT", async () => {
  const bin = process.execPath
  await expect(launch({ profileDir: "/nonexistent", env: { PRAEX_BROWSER: bin }, uid: () => 0 })).rejects.toThrow(ROOT)
})

const cmdlineCount = (needle: string) => {
  let n = 0
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      if (fs.readFileSync(`/proc/${name}/cmdline`, "utf8").includes(needle)) n++
    } catch {}
  }
  return n
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      for (const sub of fs.readdirSync(d)) fs.chmodSync(path.join(d, sub), 0o700)
      fs.chmodSync(d, 0o700)
    } catch {}
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe.skipIf(!chrome)("real browser", () => {
  test("launch answers Browser.getVersion and close leaves no process", async () => {
    const dir = makeProfileDir()
    dirs.push(dir)
    expect(dir.startsWith(path.join(os.tmpdir(), `praex-test-browser-${process.pid}-`))).toBe(true)
    const b = await launch({ profileDir: dir, env: { ...process.env, PRAEX_BROWSER: chrome! } })
    const v = await b.cdp.send<{ product: string }>("Browser.getVersion")
    expect(v.product).toMatch(/Chrome/)
    expect(b.pid).toBeGreaterThan(0)
    expect(cmdlineCount(dir)).toBeGreaterThan(0)
    await b.close()
    await b.exited
    expect(cmdlineCount(dir)).toBe(0)
  }, 60000)

  test("kill() signals the browser and its group while they run, and nothing once they have ended", async () => {
    const dir = makeProfileDir()
    dirs.push(dir)
    const b = await launch({ profileDir: dir, env: { ...process.env, PRAEX_BROWSER: chrome! } })
    const kills = spyOn(process, "kill")
    const sent = () => kills.mock.calls.filter(([, signal]) => signal !== 0 && signal !== undefined)
    try {
      b.kill()
      expect(sent()).toEqual([
        [-b.pid, "SIGKILL"],
        [b.pid, "SIGKILL"],
      ])
      await b.exited
      const end = Date.now() + 5_000
      while (true) {
        try {
          process.kill(-b.pid, 0)
        } catch {
          break
        }
        if (Date.now() > end) throw new Error("The browser's process group did not end within 5 seconds")
        await new Promise((r) => setTimeout(r, 25))
      }
      kills.mockClear()
      // Both ids are free now and may name another process later: kill() leaves them alone.
      b.kill()
      expect(sent()).toEqual([])
    } finally {
      kills.mockRestore()
      await b.close()
    }
  }, 60000)

  test("a dead owner's profile is swept", () => {
    const dead = path.join(os.tmpdir(), "praex-test-browser-999999999-x")
    fs.mkdirSync(dead, { recursive: true })
    const own = makeProfileDir()
    dirs.push(own, dead)
    sweepProfiles()
    expect(fs.existsSync(dead)).toBe(false)
    expect(fs.existsSync(own)).toBe(true)
  })

  test("an unremovable or foreign entry does not stop the sweep", () => {
    const stuck = path.join(os.tmpdir(), "praex-test-browser-999999998-a")
    fs.mkdirSync(path.join(stuck, "inner"), { recursive: true })
    fs.writeFileSync(path.join(stuck, "inner", "f"), "x")
    fs.chmodSync(path.join(stuck, "inner"), 0o500)
    const gone = path.join(os.tmpdir(), "praex-test-browser-999999997-z")
    fs.mkdirSync(gone, { recursive: true })
    dirs.push(stuck, gone)
    expect(() => sweepProfiles()).not.toThrow()
    expect(fs.existsSync(gone)).toBe(false)
    expect(fs.existsSync(path.join(stuck, "inner", "f"))).toBe(true)
  })

  test("a symlink entry is skipped", () => {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "praex-sweep-target-"))
    fs.writeFileSync(path.join(target, "keep"), "x")
    const link = path.join(os.tmpdir(), "praex-test-browser-999999996-l")
    fs.symlinkSync(target, link)
    dirs.push(target, link)
    sweepProfiles()
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(fs.existsSync(path.join(target, "keep"))).toBe(true)
  })
})
