import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import os from "node:os"
import { chromeBinary, startBrowser, withSite } from "./harness"

const chrome = chromeBinary()

/** Busy loops on every core: the stall below shows up under CPU load, not on an idle machine. */
function load(): () => void {
  const loops: ChildProcess[] = Array.from({ length: Math.min(os.cpus().length, 12) }, () =>
    spawn("sh", ["-c", "while :; do :; done"], { stdio: "ignore" }),
  )
  return () => loops.forEach((p) => p.kill("SIGKILL"))
}

// Heavy: it runs busy loops on up to 12 cores for about 30 s, which slows everything else on the machine. It runs only
// with PRAEX_HANDS_HEAVY=1, for example before a release or after a change to screenshots or navigation holds.
const heavy = process.env.PRAEX_HANDS_HEAVY === "1"

describe.skipIf(!chrome || !heavy)(`e2e screenshot after cross-origin navigation (Chrome: ${chrome ?? "none found; set PRAEX_HANDS_CHROME"}; set PRAEX_HANDS_HEAVY=1 to run)`, () => {
  let browser: Awaited<ReturnType<typeof startBrowser>>
  const id = "ses_shots"
  const call = async <T>(method: Parameters<typeof browser.client.call>[1], params: Record<string, unknown> = {}) =>
    browser.client.call<T>(id, method, await withSite(browser.client, id, method, params), { timeoutMs: 40_000 })
  const refOf = (text: string, line: RegExp) => new RegExp(`${line.source} \\[(e[\\d-]+)\\]`).exec(text)![1]

  beforeAll(async () => {
    browser = await startBrowser()
  }, 60_000)

  afterAll(async () => {
    await browser?.stop()
  }, 60_000)

  // A screenshot right after a cross-origin navigation of a tab that had earlier actions used to stay unanswered until the
  // extension's 15 s guard fired. Each round makes a fresh tab, acts on it, moves it to the other origin and takes the
  // picture at once.
  test("a screenshot straight after a cross-origin navigate of a used tab returns a picture, every time, under load", async () => {
    const stop = load()
    const failures: string[] = []
    try {
      for (let round = 0; round < 8; round++) {
        await call("origins.allow", { origin: browser.site.a.origin })
        await call("origins.allow", { origin: browser.site.b.origin })
        const tab = await call<{ tabId: number }>("tabs.open", { url: new URL("fields", browser.site.a).href })
        const text = (await call<{ text: string }>("read", { tabId: tab.tabId })).text
        await call("click", { tabId: tab.tabId, ref: refOf(text, /button "Plain button"/) })
        await call("type", { tabId: tab.tabId, ref: refOf(text, /textbox "Full name"/), text: "Zdravo" })
        await call("key", { tabId: tab.tabId, keys: "Escape" })
        await call("navigate", { tabId: tab.tabId, url: new URL("/", browser.site.b).href })
        const started = Date.now()
        const shot = await call<{ png: string }>("screenshot", { tabId: tab.tabId }).catch((e: Error) => ({ png: `ERR ${e.message}` }))
        const took = Date.now() - started
        if (shot.png.startsWith("ERR") || shot.png.length < 100 || took > 8_000) failures.push(`round ${round}: ${took} ms ${shot.png.slice(0, 60)}`)
        await call("tabs.close", { tabId: tab.tabId })
      }
    } finally {
      stop()
    }
    expect(failures).toEqual([])
  }, 600_000)
})
