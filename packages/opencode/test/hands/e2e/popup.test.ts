import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { HandsClient } from "../../../src/hands/client"
import { chromeBinary, startBrowser, type Popup } from "./harness"

const chrome = chromeBinary()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe.skipIf(!chrome)(`e2e popup (Chrome: ${chrome ?? "none found; set PRAEX_HANDS_CHROME"})`, () => {
  let browser: Awaited<ReturnType<typeof startBrowser>>
  const clients: HandsClient[] = []
  const popups: Popup[] = []

  beforeAll(async () => {
    browser = await startBrowser()
  }, 60_000)

  afterAll(async () => {
    for (const p of popups) await p.close()
    for (const c of clients) c.close()
    await browser?.stop()
  }, 60_000)

  const text = (popup: Popup, id: string) => popup.evaluate(`document.getElementById(${JSON.stringify(id)}).hidden ? null : document.getElementById(${JSON.stringify(id)}).textContent`)
  const until = async <T>(what: string, fn: () => Promise<T | undefined | false>) => {
    for (let i = 0; i < 60; i++) {
      const value = await fn()
      if (value) return value
      await sleep(100)
    }
    throw new Error(`Timed out waiting for ${what}`)
  }
  const state = (popup: Popup) =>
    popup.evaluate(`chrome.runtime.sendMessage({ type: "hands.state" }).then((r) => r.state)`) as Promise<{ connected: boolean; stopped: boolean }>

  test("the state follows the praex processes the host reports; Stop shows only while connected, Resume whenever stopped", async () => {
    const popup = await browser.openPopup()
    popups.push(popup)
    // the harness client is connected
    expect((await state(popup)).connected).toBe(true)
    await until("the popup to say connected", async () => (await text(popup, "connection")) === "Connected to Praex")
    expect(await text(popup, "control")).toBe("Stop")

    // the last praex process leaves: the host is still up, nothing is listening
    browser.client.close()
    await until("not connected", async () => !(await state(popup)).connected)
    await until("the popup to say not running", async () => (await text(popup, "connection")) === "Praex is not running")
    expect(await text(popup, "control")).toBe(null) // Stop would do nothing visible

    // stopped, still without praex: Resume is there
    await browser.evalInWorker("self.praexHands.stop().then(() => true)")
    await until("Resume", async () => (await text(popup, "control")) === "Resume")
    await browser.evalInWorker("self.praexHands.resume().then(() => true)")

    // a praex process comes back
    const again = await HandsClient.connect({ socket: browser.info.socket, timeoutMs: 5000 })
    clients.push(again)
    await until("connected again", async () => (await state(popup)).connected)
    await until("Stop again", async () => (await text(popup, "control")) === "Stop")
  }, 90_000)

  test("a share error stays until the next user action, and the open session picker is not rebuilt by the poll", async () => {
    const client = await HandsClient.connect({ socket: browser.info.socket, timeoutMs: 5000 })
    clients.push(client)
    const site = browser.site.a
    for (const [id, title] of [["ses_one", "First session"], ["ses_two", "Second session"]] as const) {
      await client.call(id, "origins.allow", { origin: site.origin }, { timeoutMs: 15_000, title })
    }
    // the active tab is a web page that does not exist, so a share is refused
    const popup = await browser.openPopup(
      `chrome.tabs.query = async () => [{ id: 987654, url: "https://example.test/page" }]`,
    )
    popups.push(popup)
    await until("two sessions in the picker", async () => (await popup.evaluate(`document.querySelectorAll("#session option").length`)) === 2)
    await popup.evaluate(`window.__option = document.querySelector("#session option"); true`)
    await until("the primary button enabled", async () => (await popup.evaluate(`!document.getElementById("primary").disabled`)) === true)
    await popup.evaluate(`document.getElementById("primary").click(); true`)
    await until("an error", async () => await text(popup, "error"))
    const shown = await text(popup, "error")
    await sleep(4000) // more than two polls
    expect(await text(popup, "error")).toBe(shown) // a poll does not wipe it
    expect(await popup.evaluate(`window.__option === document.querySelector("#session option")`)).toBe(true) // nor rebuild the picker
    // the next user action clears it
    await popup.evaluate(`document.getElementById("control").click(); true`)
    await until("the error to clear", async () => (await text(popup, "error")) === null)
    await browser.evalInWorker("self.praexHands.resume().then(() => true)")
  }, 90_000)

  test("on a tab a session uses, the note says Praex asks before it uses a new site in this tab", async () => {
    const client = await HandsClient.connect({ socket: browser.info.socket, timeoutMs: 5000 })
    clients.push(client)
    const url = browser.site.a.href
    await client.call("ses_note", "origins.allow", { origin: browser.site.a.origin }, { timeoutMs: 15_000 })
    const { tabId } = await client.call<{ tabId: number }>("ses_note", "tabs.open", { url }, { timeoutMs: 15_000 })
    // The page script is fixed text; the tab and its address reach it only as a number and a percent-encoded string.
    const popup = await browser.openPopup(
      `chrome.tabs.query = async () => [{ id: ${Number(tabId)}, url: decodeURIComponent("${encodeURIComponent(url)}") }]`,
    )
    popups.push(popup)
    await until("Stop sharing", async () => (await text(popup, "primary")) === "Stop sharing this tab")
    expect(await text(popup, "note")).toBe("Praex asks before it uses a new site in this tab.")
  }, 90_000)
})
