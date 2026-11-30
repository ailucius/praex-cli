import { describe, expect, test } from "bun:test"
import { createNetLog, previousNetLog } from "./net-log"

const LIMIT = 100
const PATH = "/logs/network.netlog"

// Behaves like Electron's netLog. With `sandboxed`, like Electron 45 on macOS: a size-limited
// start is refused, the refused exporter stays in place until stopLogging() (which rejects), and
// starting again before that throws.
function fakeElectronNetLog(sandboxed: boolean) {
  const calls: string[] = []
  const state = { exporter: false, running: false }
  return {
    calls,
    get currentlyLogging() {
      return state.exporter
    },
    async startLogging(path: string, options: { captureMode: "default"; maxFileSize?: number }) {
      if (state.exporter) throw new TypeError("There is already a net log running")
      calls.push(`start ${path} ${options.maxFileSize === undefined ? "unlimited" : `limit ${options.maxFileSize}`}`)
      state.exporter = true
      if (sandboxed && options.maxFileSize !== undefined) throw new Error("net::ERR_INSUFFICIENT_RESOURCES")
      state.running = true
    },
    async stopLogging() {
      calls.push("stop")
      const running = state.running
      state.exporter = false
      state.running = false
      if (!running) throw new Error("net::ERR_UNEXPECTED")
    },
  }
}

function setup(sandboxed: boolean) {
  const electron = fakeElectronNetLog(sandboxed)
  const sizes = new Map<string, number>()
  const renames: string[] = []
  const logs: string[] = []
  const netLog = createNetLog({
    netLog: electron,
    limit: LIMIT,
    size: (path) => sizes.get(path),
    rename: (from, to) => renames.push(`${from} -> ${to}`),
    log: (message, extra, level) => logs.push(`${level ?? "info"}: ${message} ${JSON.stringify(extra)}`),
  })
  return { electron, sizes, renames, logs, netLog }
}

describe("createNetLog", () => {
  test("uses Chromium's size limit where it works, and then never caps the log itself", async () => {
    const ctx = setup(false)
    await ctx.netLog.start(PATH)
    ctx.sizes.set(PATH, LIMIT * 5)
    await ctx.netLog.cap()

    expect(ctx.electron.calls).toEqual([`start ${PATH} limit 100`])
    expect(ctx.renames).toEqual([])
    expect(ctx.logs).toEqual([`info: net log started {"path":"${PATH}","limited":true}`])
  })

  test("falls back to a log without a limit when the size-limited start is refused", async () => {
    const ctx = setup(true)
    await ctx.netLog.start(PATH)

    expect(ctx.electron.calls).toEqual([`start ${PATH} limit 100`, "stop", `start ${PATH} unlimited`])
    expect(ctx.electron.currentlyLogging).toBe(true)
    expect(ctx.logs[0]).toContain("warn: size-limited net log refused")
    expect(ctx.logs[0]).toContain("net::ERR_INSUFFICIENT_RESOURCES")
    expect(ctx.logs[1]).toBe(`info: net log started {"path":"${PATH}","limited":false}`)
  })

  test("leaves a fallback log alone while it is under the limit", async () => {
    const ctx = setup(true)
    await ctx.netLog.start(PATH)
    ctx.electron.calls.length = 0
    ctx.sizes.set(PATH, LIMIT - 1)
    await ctx.netLog.cap()

    expect(ctx.electron.calls).toEqual([])
    expect(ctx.renames).toEqual([])
  })

  test("starts a fallback log over at the limit and keeps the part before as the previous file", async () => {
    const ctx = setup(true)
    await ctx.netLog.start(PATH)
    ctx.electron.calls.length = 0
    ctx.sizes.set(PATH, LIMIT)
    await ctx.netLog.cap()

    expect(ctx.electron.calls).toEqual(["stop", `start ${PATH} unlimited`])
    expect(ctx.renames).toEqual([`${PATH} -> /logs/network.previous.netlog`])
    expect(previousNetLog(PATH)).toBe("/logs/network.previous.netlog")
  })

  test("does nothing when a net log is already running, or after it was stopped", async () => {
    const ctx = setup(true)
    await ctx.netLog.start(PATH)
    ctx.electron.calls.length = 0
    await ctx.netLog.start(PATH)
    expect(ctx.electron.calls).toEqual([])

    await ctx.electron.stopLogging()
    ctx.sizes.set(PATH, LIMIT * 2)
    await ctx.netLog.cap()
    expect(ctx.electron.calls).toEqual(["stop"])
    expect(ctx.renames).toEqual([])
  })
})
