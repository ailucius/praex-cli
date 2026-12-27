import { afterAll, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { NetworkGuard } from "../../lib/network-guard"

// Bun ends a worker thread at the first failure nobody handles, without a word to the screen: a background task of a
// plugin was enough, and Praex never answered again. This runs the real worker, in a program of its own: under
// `bun test` a worker ends at such a failure whatever it listens to.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "praex-worker-survives-"))
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }))
const source = (file: string) => JSON.stringify(path.resolve(import.meta.dir, "../../../src", file))

test.each([
  ["promise", `void Promise.reject(new Error("it failed"))`],
  ["timer", `setTimeout(() => { throw new Error("it failed") }, 5)`],
])(
  "the engine goes on after a failure in a background %s",
  async (kind, failure) => {
    const setup = path.join(scratch, `setup-${kind}.ts`)
    // fails once, as soon as the worker listens
    fs.writeFileSync(
      setup,
      `const timer = setInterval(() => {
  if (!globalThis.onmessage) return
  clearInterval(timer)
  ${failure}
}, 20)
`,
    )
    const program = path.join(scratch, `program-${kind}.ts`)
    fs.writeFileSync(
      program,
      `import { Rpc } from ${source("util/rpc.ts")}
const worker = new Worker(${source("cli/tui/worker.ts")}, { preload: ${JSON.stringify([NetworkGuard.preload, setup])} })
worker.addEventListener("close", () => { console.log("ended"); process.exit(0) })
const client = Rpc.client(worker)
const health = () => client.call("fetch", { url: "http://opencode.internal/global/health", method: "GET", headers: {} })
await health()
await Bun.sleep(500)
console.log("answers", (await health()).status)
process.exit(0)
`,
    )
    const child = Bun.spawn([process.execPath, "run", "--conditions=browser", program], {
      cwd: path.resolve(import.meta.dir, "../../.."),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 50_000,
    })
    expect((await new Response(child.stdout).text()).trim()).toBe("answers 200")
  },
  60_000,
)
