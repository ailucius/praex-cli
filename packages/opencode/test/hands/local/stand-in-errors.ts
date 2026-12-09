// A check run with plain bun, not bun test: bun test/hands/local/stand-in-errors.ts (browser from PRAEX_HANDS_CHROME or
// the Playwright cache). The product relies on Chrome's error replies (a stale ref's DOM.resolveNode, a scroll to a ref,
// a click on empty space). Under bun test on a Windows runner one such reply never arrived (chrome.test.ts), so this
// runs the product's own path in a plain process, as Praex runs: launch(), the stand-in, a tab, an attached debugger,
// commands that fail, each of which must reject within 5 s with Chrome's error, and a command after them that answers.
import fs from "node:fs"
import { createChrome } from "../../../src/hands/local/chrome"
import { launch, makeProfileDir } from "../../../src/hands/local/launch"
import { chromeBinary } from "../e2e/harness"

const LIMIT_MS = 5_000
const binary = chromeBinary()
if (!binary) throw new Error("No browser: set PRAEX_HANDS_CHROME.")

const failures: string[] = []
const check = (ok: boolean, line: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${line}`)
  if (!ok) failures.push(line)
}
type Settled<T> = { value?: T; error?: Error; late?: true; ms: number }

/** How `work` ended within the limit: its value, its error, or that nothing came. */
const settle = async <T>(work: Promise<T>): Promise<Settled<T>> => {
  const start = Date.now()
  const out: Omit<Settled<T>, "ms"> = await Promise.race([
    work.then(
      (value) => ({ value }),
      (error: Error) => ({ error }),
    ),
    new Promise<{ late: true }>((r) => setTimeout(() => r({ late: true }), LIMIT_MS)),
  ])
  return { ...out, ms: Date.now() - start }
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response("<!doctype html><title>Errors</title><button>Go</button>", { headers: { "content-type": "text/html" } }),
})
const profile = makeProfileDir()
const browser = await launch({ profileDir: profile, env: { ...process.env, PRAEX_BROWSER: binary } })
const stand = createChrome(browser.cdp)
const c = stand.chrome
try {
  const version = await browser.cdp.send<{ product: string }>("Browser.getVersion")
  console.log(`browser: ${binary} (${version.product})`)

  const tab = await c.tabs.create({ url: `http://127.0.0.1:${server.port}/`, active: false })
  const tabId = tab.id!
  const end = Date.now() + 10_000
  while ((await c.tabs.get(tabId)).status !== "complete" && Date.now() < end) await new Promise((r) => setTimeout(r, 50))
  check((await c.tabs.get(tabId)).status === "complete", "the tab loaded")

  await c.debugger.attach({ tabId }, "1.3")
  // As the extension's tabs.ts does on every attach: the hang under bun test came after this.
  await c.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true })

  for (const [label, method, params, expected] of [
    ["an unknown method", "No.such", {}, /wasn't found/],
    ["DOM.resolveNode of a node that does not exist (a stale ref)", "DOM.resolveNode", { backendNodeId: 2_000_000_000 }, /node/i],
    ["Page.navigate to an invalid address", "Page.navigate", { url: "not a url" }, /Cannot navigate to invalid URL/],
  ] as const) {
    const r = await settle(c.debugger.sendCommand({ tabId }, method, params))
    const said = r.late ? `nothing within ${LIMIT_MS} ms` : r.error ? `"${r.error.message}"` : `a result: ${JSON.stringify(r.value)}`
    check(!!r.error && expected.test(r.error.message), `${label} rejects with Chrome's error in ${r.ms} ms: ${said}`)
  }

  const after = await settle(c.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: "1 + 1", returnByValue: true }))
  const value = (after.value as { result?: { value?: unknown } } | undefined)?.result?.value
  check(value === 2, `Runtime.evaluate after them answers in ${after.ms} ms: ${after.late ? "nothing" : JSON.stringify(value ?? after.error?.message)}`)
} finally {
  stand.dispose()
  await browser.close()
  server.stop(true)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
}

console.log(failures.length ? `${failures.length} check(s) failed` : "all checks passed")
process.exit(failures.length ? 1 : 0)
