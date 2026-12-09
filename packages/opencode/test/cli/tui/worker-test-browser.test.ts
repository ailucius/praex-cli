import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { rpc } from "../../../src/cli/tui/worker"
import { Rpc } from "../../../src/util/rpc"
import { NetworkGuard } from "../../lib/network-guard"
import { chromeBinary } from "../../hands/e2e/harness"

// The TUI runs the server and the tools in a worker thread. A worker hears neither the process's exit nor its signals,
// so the test browser must end in the worker's own shutdown. This runs the real worker, with a test browser it opened.

const chrome = chromeBinary()

/** Live (non-zombie) processes whose command line names `needle`. */
function processesWith(needle: string): number {
  let count = 0
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      if (!fs.readFileSync(`/proc/${name}/cmdline`, "utf8").includes(needle)) continue
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8")
      if (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z") count++
    } catch {}
  }
  return count
}

/** Pids of live processes whose command line names `needle` (the test's own profile directory). */
function pidsWith(needle: string): number[] {
  const pids: number[] = []
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      if (fs.readFileSync(`/proc/${name}/cmdline`, "utf8").includes(needle)) pids.push(Number(name))
    } catch {}
  }
  return pids
}

async function until<T>(what: string, fn: () => T | undefined | false, ms: number): Promise<T> {
  const end = Date.now() + ms
  while (true) {
    const value = fn()
    if (value !== undefined && value !== false) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

describe.skipIf(!chrome)("the TUI worker's shutdown", () => {
  let server: ReturnType<typeof Bun.serve>
  let scratch: string
  beforeAll(() => {
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<title>App</title><h1>App</h1>", { headers: { "content-type": "text/html" } }) })
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "worker-test-browser-"))
  })
  afterAll(() => {
    server.stop(true)
    fs.rmSync(scratch, { recursive: true, force: true })
  })

  test("closes the test browser and removes its profile", async () => {
    const base = `http://127.0.0.1:${server.port}`
    const out = path.join(scratch, "profile.txt")
    // Loaded in the worker before it: the worker's own test browser opens a page, then names its profile.
    const setup = path.join(scratch, "setup.ts")
    const backend = path.resolve(import.meta.dir, "../../../src/hands/local/backend.ts")
    fs.writeFileSync(
      setup,
      `import fs from "node:fs"
       import { getTestBrowser } from ${JSON.stringify(backend)}
       const b = getTestBrowser()
       await b.call("worker", "origins.allow", { origin: ${JSON.stringify(base)} })
       await b.call("worker", "tabs.open", { url: ${JSON.stringify(base + "/")} })
       fs.writeFileSync(${JSON.stringify(out)}, b.profile() ?? "")`,
    )
    const file = path.resolve(import.meta.dir, "../../../src/cli/tui/worker.ts")
    const worker = new Worker(file, { preload: [NetworkGuard.preload, setup], env: { ...process.env, PRAEX_BROWSER: chrome } } as WorkerOptions)
    let dir = ""
    try {
      const client = Rpc.client<typeof rpc>(worker)
      dir = await until("the worker's test browser", () => fs.existsSync(out) && fs.readFileSync(out, "utf8"), 30_000)
      expect(fs.existsSync(dir)).toBe(true)
      expect(processesWith(dir)).toBeGreaterThan(0)
      // As the TUI ends: shutdown, within its 5 seconds.
      const started = Date.now()
      await client.call("shutdown", undefined)
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(fs.existsSync(dir)).toBe(false)
      await until("the browser's processes to end", () => processesWith(dir) === 0, 5_000)
    } finally {
      worker.terminate()
      // If the test failed before shutdown, the Chrome it started may still run: kill those processes only.
      if (dir) {
        for (const pid of pidsWith(dir)) {
          try {
            process.kill(pid, "SIGKILL")
          } catch {}
        }
      }
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
