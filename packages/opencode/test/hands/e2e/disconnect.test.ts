import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { chromeBinary, startBrowser } from "./harness"

const chrome = chromeBinary()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const manifest = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, "../../../../hands-extension/manifest.json"), "utf8")) as { version: string }

/** The native host processes Chrome started for this test browser: they carry its socket path in their environment. */
function hostPids(socket: string): number[] {
  const pids: number[] = []
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const cmd = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0")
      if (!cmd.includes("hands") || !cmd.includes("host")) continue
      if (fs.readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(`PRAEX_HANDS_SOCKET=${socket}`)) pids.push(Number(name))
    } catch {}
  }
  return pids
}

describe.skipIf(!chrome || process.platform !== "linux")(`e2e host disconnect (Chrome: ${chrome ?? "none found; set PRAEX_HANDS_CHROME"})`, () => {
  let browser: Awaited<ReturnType<typeof startBrowser>>
  const id = "ses_host_gone"
  const call = <T>(method: Parameters<typeof browser.client.call>[1], params: Record<string, unknown> = {}) =>
    browser.client.call<T>(id, method, params, { timeoutMs: 30_000 })
  const worker = (expression: string) => browser.evalInWorker(expression)
  const attachedTabs = async () => (await worker(`chrome.debugger.getTargets().then((t) => t.filter((x) => x.tabId !== undefined && x.attached).map((x) => x.tabId))`)) as number[]

  beforeAll(async () => {
    browser = await startBrowser()
  }, 60_000)

  afterAll(async () => {
    await browser?.stop()
  }, 60_000)

  test("the state reply carries the extension version", async () => {
    expect((await call<{ version?: string }>("state")).version).toBe(manifest.version)
  }, 30_000)

  // Runs last: it ends the host the other tests use.
  test("when the host goes away, every session is released: no tab stays attached and a former session tab is not held", async () => {
    await call("origins.allow", { origin: browser.site.a.origin })
    const tab = await call<{ tabId: number }>("tabs.open", { url: new URL("refresh-b-slow", browser.site.a).href })
    const other = await call<{ tabId: number }>("tabs.open", { url: new URL("long", browser.site.a).href })
    expect((await attachedTabs()).sort()).toEqual([tab.tabId, other.tabId].sort())

    const pids = hostPids(browser.info.socket)
    expect(pids.length).toBeGreaterThan(0)
    for (const pid of pids) process.kill(pid, "SIGTERM")

    const end = Date.now() + 10_000
    while ((await attachedTabs()).length > 0 && Date.now() < end) await sleep(100)
    expect(await attachedTabs()).toEqual([])
    // the page sends itself to site b a few seconds after it loaded: nothing holds or refuses it now
    const url = async () => (await worker(`chrome.tabs.get(${tab.tabId}).then((t) => t.url || t.pendingUrl || "")`)) as string
    const until = Date.now() + 10_000
    while (!(await url()).startsWith(browser.site.b.origin) && Date.now() < until) await sleep(100)
    expect(await url()).toStartWith(browser.site.b.origin)
    // the tabs stay open and in their group
    const groups = JSON.parse(
      (await worker(`Promise.all([${tab.tabId}, ${other.tabId}].map((id) => chrome.tabs.get(id))).then((t) => JSON.stringify(t.map((x) => x.groupId)))`)) as string,
    ) as number[]
    expect(groups[0]).toBeGreaterThan(-1)
    expect(groups[1]).toBe(groups[0])
  }, 60_000)
})
