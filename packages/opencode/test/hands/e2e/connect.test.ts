import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import { PROTOCOL_VERSION } from "../../../src/hands/protocol"
import { chromeBinary, groupAlive, startBrowser } from "./harness"

const chrome = chromeBinary()

describe.skipIf(!chrome)(`e2e connect (Chrome: ${chrome ?? "none found; set PRAEX_HANDS_CHROME"})`, () => {
  let browser: Awaited<ReturnType<typeof startBrowser>>

  beforeAll(async () => {
    browser = await startBrowser()
  }, 60_000)

  afterAll(async () => {
    await browser?.stop()
  }, 60_000)

  test(
    "client hello reaches the extension and answers with the protocol version",
    async () => {
      const result = await browser.client.call<{ version: number; extension: string }>("ses_e2e", "hello", {}, { timeoutMs: 15_000 })
      expect(result.version).toBe(PROTOCOL_VERSION)
      expect(typeof result.extension).toBe("string")
    },
    60_000,
  )

  test(
    "the reconnect alarm is cleared once the host talks to the extension",
    async () => {
      await browser.evalInWorker(`chrome.alarms.create("hands-reconnect", { periodInMinutes: 0.5 }).then(() => true)`)
      expect(await browser.evalInWorker(`chrome.alarms.get("hands-reconnect").then((a) => !!a)`)).toBe(true)
      await browser.client.call("ses_e2e", "hello", {}, { timeoutMs: 15_000 })
      expect(await browser.evalInWorker(`chrome.alarms.get("hands-reconnect").then((a) => !!a)`)).toBe(false)
    },
    60_000,
  )

  test(
    "unimplemented methods answer failed",
    async () => {
      await expect(browser.client.call("ses_e2e", "origins.allow", {}, { timeoutMs: 15_000 })).rejects.toMatchObject({ code: "failed" })
    },
    60_000,
  )

  test(
    "evalInWorker reaches the service worker",
    async () => {
      expect(await browser.evalInWorker("1 + 1")).toBe(2)
    },
    60_000,
  )

  test(
    "stop leaves no process in Chrome's group and removes the socket",
    async () => {
      const { pgid, socket } = browser.info
      await browser.stop()
      expect(groupAlive(pgid)).toBe(false)
      expect(fs.existsSync(socket)).toBe(false)
    },
    60_000,
  )
})
