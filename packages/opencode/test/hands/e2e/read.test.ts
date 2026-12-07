import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chromeBinary, startBrowser, withSite } from "./harness"

const chrome = chromeBinary()

type Tab = { tabId: number; url: string; title: string }
type Read = { text: string; next?: number }

describe.skipIf(!chrome)(`e2e read (Chrome: ${chrome ?? "none found; set PRAEX_HANDS_CHROME"})`, () => {
  let browser: Awaited<ReturnType<typeof startBrowser>>
  const call = async <T>(session: string, method: Parameters<typeof browser.client.call>[1], params: Record<string, unknown> = {}) =>
    browser.client.call<T>(session, method, await withSite(browser.client, session, method, params), { timeoutMs: 30_000 })
  // The praex side approves a site before it opens it: the extension holds the first load of a site the session has not used.
  const open = async (session: string, path: string) => {
    await call(session, "origins.allow", { origin: browser.site.a.origin })
    return call<Tab>(session, "tabs.open", { url: new URL(path, browser.site.a).href })
  }

  beforeAll(async () => {
    browser = await startBrowser()
  }, 60_000)

  afterAll(async () => {
    await browser?.stop()
  }, 60_000)

  test("open puts the tab in the session and read shows a button with a ref", async () => {
    const tab = await open("ses_read", "long")
    expect(tab.title).toBe("Long page")
    const read = await call<Read>("ses_read", "read", { tabId: tab.tabId })
    expect(read.text.startsWith(`<page url="${new URL("long", browser.site.a).href}" title="Long page">`)).toBe(true)
    expect(read.text).toContain('button "Save and publish" [e')
    expect(read.text.trimEnd().endsWith("</page>")).toBe(true)
  }, 60_000)

  test("the opened tab is in a purple Praex group and not active", async () => {
    const tab = await open("ses_group", "")
    const info = (await browser.evalInWorker(
      `chrome.tabs.get(${tab.tabId}).then(async (t) => ({ active: t.active, group: t.groupId >= 0 ? await chrome.tabGroups.get(t.groupId) : null }))`,
    )) as { active: boolean; group: { title: string; color: string } | null }
    expect(info.active).toBe(false)
    expect(info.group).toMatchObject({ title: "Praex", color: "purple" })
  }, 60_000)

  test("each session lists only its own tabs and cannot read another's", async () => {
    const a = await open("ses_one", "")
    const b = await open("ses_two", "long")
    const one = await call<{ tabs: (Tab & { selected: boolean })[] }>("ses_one", "tabs.list")
    const two = await call<{ tabs: (Tab & { selected: boolean })[] }>("ses_two", "tabs.list")
    expect(one.tabs.map((t) => t.tabId)).toEqual([a.tabId])
    expect(two.tabs.map((t) => t.tabId)).toEqual([b.tabId])
    expect(one.tabs[0].selected).toBe(true)
    await expect(call("ses_one", "read", { tabId: b.tabId })).rejects.toMatchObject({ code: "tab_closed" })
    await expect(call("ses_one", "screenshot", { tabId: b.tabId })).rejects.toMatchObject({ code: "tab_closed" })
    // a tab that does not exist at all gives the same answer as one that belongs to someone else
    await expect(call("ses_one", "read", { tabId: 987654 })).rejects.toMatchObject({ code: "tab_closed" })
  }, 60_000)

  test("a big page (5,000 buttons, about 15k nodes) reads in under 3 s, under the cap, with a next", async () => {
    const tab = await open("ses_big", "big")
    const started = performance.now()
    const first = await call<Read>("ses_big", "read", { tabId: tab.tabId })
    const took = performance.now() - started
    console.log(`big read: ${Math.round(took)} ms`)
    expect(took).toBeLessThan(3000)
    expect(first.text.length).toBeLessThanOrEqual(24_000)
    expect(first.next).toBeGreaterThan(0)
  }, 60_000)

  test("a huge page (20,000 buttons) honors the cap, next, from and max clamp, and does not hang (under 10 s)", async () => {
    const tab = await open("ses_huge", "huge")
    const started = performance.now()
    const first = await call<Read>("ses_huge", "read", { tabId: tab.tabId })
    const took = performance.now() - started
    console.log(`huge read: ${Math.round(took)} ms`)
    expect(took).toBeLessThan(10_000)
    expect(first.text.length).toBeLessThanOrEqual(24_000)
    expect(first.next).toBeGreaterThan(0)
    const second = await call<Read>("ses_huge", "read", { tabId: tab.tabId, from: first.next })
    expect(second.text.length).toBeLessThanOrEqual(24_000)
    const lastOfFirst = first.text.split("\n").filter((l) => l.startsWith("- ")).at(-1)!
    const firstOfSecond = second.text.split("\n").find((l) => l.startsWith("- "))!
    const n = (l: string) => Number(/Item (\d+)/.exec(l)![1])
    expect(n(firstOfSecond)).toBe(n(lastOfFirst) + 1)
    const big = await call<Read>("ses_huge", "read", { tabId: tab.tabId, max: 1_000_000 })
    expect(big.text.length).toBeLessThanOrEqual(24_000)
  }, 60_000)

  test("query finds one element on a long page", async () => {
    const tab = await open("ses_query", "long")
    const read = await call<Read>("ses_query", "read", { tabId: tab.tabId, query: "save and" })
    expect(read.text.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(1)
  }, 60_000)

  test("same-origin iframe content is in the read", async () => {
    const tab = await open("ses_frame", "iframe")
    const read = await call<Read>("ses_frame", "read", { tabId: tab.tabId })
    expect(read.text).toContain('button "Button inside frame" [e')
    expect(read.text).toContain("Inside the frame.")
  }, 60_000)

  test("screenshot returns a PNG", async () => {
    const tab = await open("ses_shot", "long")
    const { png } = await call<{ png: string }>("ses_shot", "screenshot", { tabId: tab.tabId })
    const bytes = Buffer.from(png, "base64")
    expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(bytes.length).toBeGreaterThan(500)
  }, 60_000)

  test("scroll down moves the page and a ref scrolls into view", async () => {
    const tab = await open("ses_scroll", "scrollpos")
    const before = await call<Read>("ses_scroll", "read", { tabId: tab.tabId })
    expect(before.text).toContain('text "scrollY=0"')
    await call("ses_scroll", "scroll", { tabId: tab.tabId, direction: "down" })
    const after = await call<Read>("ses_scroll", "read", { tabId: tab.tabId })
    const y = Number(/scrollY=(\d+)/.exec(after.text)?.[1])
    expect(y).toBeGreaterThan(0)
    await call("ses_scroll", "scroll", { tabId: tab.tabId, direction: "up" })
    const up = await call<Read>("ses_scroll", "read", { tabId: tab.tabId })
    expect(Number(/scrollY=(\d+)/.exec(up.text)?.[1])).toBeLessThan(y)

    const long = await open("ses_scroll", "long")
    const text = (await call<Read>("ses_scroll", "read", { tabId: long.tabId })).text
    const ref = /button "Save and publish" \[(e[\d-]+)\]/.exec(text)![1]
    await call("ses_scroll", "scroll", { tabId: long.tabId, ref })
    const scrolled = (await browser.evalInWorker(
      `chrome.debugger.sendCommand({ tabId: ${long.tabId} }, "Runtime.evaluate", { expression: "scrollY", returnByValue: true }).then((r) => r.result.value)`,
    )) as number
    expect(scrolled).toBeGreaterThan(0)
    await expect(call("ses_scroll", "scroll", { tabId: long.tabId, ref: "e999999" })).rejects.toMatchObject({ code: "stale_ref" })
  }, 60_000)

  test("navigate, select, close and release keep to the session", async () => {
    const tab = await open("ses_nav", "")
    const nav = await call<{ url: string; title: string }>("ses_nav", "navigate", { tabId: tab.tabId, url: new URL("long", browser.site.a).href })
    expect(nav.title).toBe("Long page")
    const back = await call<{ url: string; title: string }>("ses_nav", "navigate", { tabId: tab.tabId, action: "back" })
    expect(back.url).toBe(new URL("", browser.site.a).href)
    const reload = await call<{ title: string }>("ses_nav", "navigate", { tabId: tab.tabId, action: "reload" })
    expect(reload.title).toBe("Praex Hands test site")

    const other = await open("ses_nav", "long")
    await call("ses_nav", "tabs.select", { tabId: tab.tabId })
    const list = await call<{ tabs: { tabId: number; selected: boolean }[] }>("ses_nav", "tabs.list")
    expect(list.tabs.find((t) => t.selected)?.tabId).toBe(tab.tabId)

    const events: unknown[] = []
    const off = browser.client.on("tab.closed", (e) => events.push(e))
    await browser.evalInWorker(`chrome.tabs.remove(${other.tabId}).then(() => true)`) // the user closes it
    for (let i = 0; i < 50 && events.length === 0; i++) await new Promise((r) => setTimeout(r, 100))
    off()
    expect(events).toHaveLength(1)
    await expect(call("ses_nav", "read", { tabId: other.tabId })).rejects.toMatchObject({ code: "tab_closed" })

    await call("ses_nav", "tabs.close", { tabId: tab.tabId })
    await expect(call("ses_nav", "read", { tabId: tab.tabId })).rejects.toMatchObject({ code: "tab_closed" })

    const kept = await open("ses_rel", "long")
    await call("ses_rel", "read", { tabId: kept.tabId })
    await call("ses_rel", "session.release")
    expect(await browser.evalInWorker(`chrome.tabs.get(${kept.tabId}).then((t) => !!t.id)`)).toBe(true) // stays open
    await expect(call("ses_rel", "read", { tabId: kept.tabId })).rejects.toMatchObject({ code: "tab_closed" })
  }, 60_000)
})
