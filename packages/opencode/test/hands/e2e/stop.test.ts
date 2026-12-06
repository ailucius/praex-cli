import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { chromeBinary, startBrowser } from "./harness"
import { hits } from "./site"

const chrome = chromeBinary()

type Tab = { tabId: number; url: string; title: string }
type StateResult = { connected: boolean; stopped: boolean; sessions: { session: string; title?: string; tabs: number }[] }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe.skipIf(!chrome)(`e2e stop and resume (Chrome: ${chrome ?? "none found; set PRAEX_HANDS_CHROME"})`, () => {
  let browser: Awaited<ReturnType<typeof startBrowser>>
  const call = <T>(session: string, method: Parameters<typeof browser.client.call>[1], params: Record<string, unknown> = {}, title?: string) =>
    browser.client.call<T>(session, method, params, { timeoutMs: 30_000, ...(title ? { title } : {}) })
  const worker = (expression: string) => browser.evalInWorker(expression)
  const open = async (session: string, path: string, title?: string) => {
    await call(session, "origins.allow", { origin: browser.site.a.origin }, title)
    return call<Tab>(session, "tabs.open", { url: new URL(path, browser.site.a).href })
  }
  const read = async (session: string, tabId: number) => (await call<{ text: string }>(session, "read", { tabId })).text
  const refOf = (text: string, line: RegExp) => new RegExp(`${line.source} \\[(e\\d+)\\]`).exec(text)![1]
  /** True while the extension's debugger is attached to the tab. */
  const attached = async (tabId: number) =>
    (await worker(`chrome.debugger.getTargets().then((t) => t.some((x) => x.tabId === ${tabId} && x.attached))`)) as boolean
  const groupOf = async (tabId: number) =>
    (await worker(
      `chrome.tabs.get(${tabId}).then(async (t) => ({ groupId: t.groupId, title: t.groupId >= 0 ? (await chrome.tabGroups.get(t.groupId)).title : null }))`,
    )) as { groupId: number; title: string | null }
  const stateNow = () => call<StateResult>("ses_state", "state")
  const outside = async (path: string) =>
    (await worker(`chrome.tabs.create({ url: ${JSON.stringify(new URL(path, browser.site.a).href)}, active: false }).then((t) => t.id)`)) as number

  beforeAll(async () => {
    browser = await startBrowser()
  }, 60_000)

  afterAll(async () => {
    await browser?.stop()
  }, 60_000)

  test("stop detaches the tab, new calls fail with stopped, hello and state still answer, and resume brings it back", async () => {
    const tab = await open("ses_stop", "long")
    expect(await read("ses_stop", tab.tabId)).toContain("Long page")
    expect(await attached(tab.tabId)).toBe(true)

    await worker("self.praexHands.stop().then(() => true)")
    try {
      expect(await attached(tab.tabId)).toBe(false)
      const error = (await call("ses_stop", "read", { tabId: tab.tabId }).catch((e) => e)) as { code: string; message: string }
      expect(error.code).toBe("stopped")
      expect(error.message).toBe("Browser control is off. Ask the user to turn it back on in the Praex extension.")
      await expect(call("ses_stop", "tabs.list")).rejects.toMatchObject({ code: "stopped" })
      await expect(call("ses_stop", "tabs.open", { url: browser.site.a.href })).rejects.toMatchObject({ code: "stopped" })
      expect((await call<{ version: number }>("ses_stop", "hello")).version).toBe(1)
      expect((await stateNow()).stopped).toBe(true)
      expect(await attached(tab.tabId)).toBe(false) // a refused call does not re-attach
    } finally {
      await worker("self.praexHands.resume().then(() => true)")
    }
    expect((await stateNow()).stopped).toBe(false)
    expect(await read("ses_stop", tab.tabId)).toContain("Long page") // the tab is still in the session and attaches again
    expect(await attached(tab.tabId)).toBe(true)
  }, 90_000)

  test("a click waiting on a slow page fails with stopped as soon as the user stops", async () => {
    const tab = await open("ses_inflight", "gotoslow")
    const ref = refOf(await read("ses_inflight", tab.tabId), /button "Open report"/)
    const pending = call("ses_inflight", "click", { tabId: tab.tabId, ref }).then(
      () => ({ code: "resolved", message: "", at: 0 }),
      (e: { code: string; message: string }) => ({ code: e.code, message: e.message, at: performance.now() }),
    )
    await sleep(1500) // the click has landed and the slow page is loading
    const stoppedAt = performance.now()
    await worker("self.praexHands.stop().then(() => true)")
    try {
      const result = await pending
      expect(result.code).toBe("stopped")
      expect(result.message).toBe("The user stopped browser control.")
      expect(result.at - stoppedAt).toBeLessThan(2000)
      expect(await attached(tab.tabId)).toBe(false)
    } finally {
      await worker("self.praexHands.resume().then(() => true)")
    }
  }, 90_000)

  test("stop refuses a held navigation: the other site is never asked for its page", async () => {
    const b = browser.site.b
    const paused: string[] = []
    const off = browser.client.on("navigation.paused", (e) => {
      if (e.session === "ses_held") paused.push(String(e.params.origin))
    })
    const tab = await open("ses_held", "link-b")
    const ref = refOf(await read("ses_held", tab.tabId), /link "Open site b"/)
    const start = hits.length
    const pending = call("ses_held", "click", { tabId: tab.tabId, ref }).then(
      () => "resolved",
      (e: { code: string }) => e.code,
    )
    try {
      for (let i = 0; i < 100 && paused.length === 0; i++) await sleep(100)
      expect(paused).toEqual([b.origin]) // held, with nobody answering
      await worker("self.praexHands.stop().then(() => true)")
      expect(await pending).toBe("stopped")
      await sleep(500)
      expect(hits.slice(start).filter((h) => h.startsWith(b.origin))).toEqual([])
    } finally {
      off()
      await worker("self.praexHands.resume().then(() => true)")
    }
    const tabs = (await call<{ tabs: { url: string }[] }>("ses_held", "tabs.list")).tabs
    expect(tabs.map((t) => t.url)).toEqual([new URL("link-b", browser.site.a).href]) // the tab did not move
  }, 90_000)

  test("the user cancelling the debugging bar (canceled_by_user) stops browser control", async () => {
    const tab = await open("ses_cancel", "long")
    expect(await attached(tab.tabId)).toBe(true)
    await worker(`self.praexHands.detached(${tab.tabId}, "canceled_by_user").then(() => true)`)
    try {
      expect((await stateNow()).stopped).toBe(true)
      expect(await attached(tab.tabId)).toBe(false)
      await expect(call("ses_cancel", "read", { tabId: tab.tabId })).rejects.toMatchObject({ code: "stopped" })
    } finally {
      await worker("self.praexHands.resume().then(() => true)")
    }
  }, 60_000)

  test("a detach for any other reason does not stop browser control", async () => {
    const tab = await open("ses_other", "long")
    await worker(`self.praexHands.detached(${tab.tabId}, "replaced_with_devtools").then(() => true)`)
    expect((await stateNow()).stopped).toBe(false)
  }, 60_000)

  test("share hands over a tab opened outside the group: attached, grouped, listed, counted", async () => {
    const tabId = await outside("long")
    expect((await groupOf(tabId)).groupId).toBe(-1)
    await call("ses_share", "origins.allow", { origin: browser.site.a.origin }, "Shared session")
    await worker(`self.praexHands.share(${tabId}, "ses_share").then(() => true)`)
    const tabs = (await call<{ tabs: { tabId: number; url: string }[] }>("ses_share", "tabs.list")).tabs
    expect(tabs.map((t) => t.tabId)).toContain(tabId)
    expect(await groupOf(tabId)).toMatchObject({ title: "Praex" })
    expect(await attached(tabId)).toBe(true)
    expect(await read("ses_share", tabId)).toContain("Long page")
    const row = (await stateNow()).sessions.find((s) => s.session === "ses_share")
    expect(row).toMatchObject({ title: "Shared session", tabs: 1 })
    // a tab opened later by the agent lands in the same group
    const opened = await call<Tab>("ses_share", "tabs.open", { url: browser.site.a.href })
    expect((await groupOf(opened.tabId)).groupId).toBe((await groupOf(tabId)).groupId)
  }, 90_000)

  test("share refuses while stopped and refuses pages that are not http or https", async () => {
    const tabId = await outside("long")
    await worker("self.praexHands.stop().then(() => true)")
    try {
      await expect(worker(`self.praexHands.share(${tabId}, "ses_refuse").then(() => true)`)).rejects.toThrow("Browser control is off")
    } finally {
      await worker("self.praexHands.resume().then(() => true)")
    }
    const blank = (await worker(`chrome.tabs.create({ url: "about:blank", active: false }).then((t) => t.id)`)) as number
    await expect(worker(`self.praexHands.share(${blank}, "ses_refuse").then(() => true)`)).rejects.toThrow("Only web pages can be shared")
  }, 60_000)

  test("stop sharing returns the tab to the user: detached, out of the group, out of the session", async () => {
    const tabId = await outside("link-b")
    await call("ses_unshare", "origins.allow", { origin: browser.site.a.origin })
    await worker(`self.praexHands.share(${tabId}, "ses_unshare").then(() => true)`)
    expect((await call<{ tabs: unknown[] }>("ses_unshare", "tabs.list")).tabs).toHaveLength(1)

    // a navigation to an unused site is held for the shared tab; taking the tab back refuses it
    const b = browser.site.b
    const paused: string[] = []
    const off = browser.client.on("navigation.paused", (e) => {
      if (e.session === "ses_unshare") paused.push(String(e.params.origin))
    })
    const ref = refOf(await read("ses_unshare", tabId), /link "Open site b"/)
    const start = hits.length
    const pending = call("ses_unshare", "click", { tabId, ref }).then(
      () => "resolved",
      (e: { code: string }) => e.code,
    )
    try {
      for (let i = 0; i < 100 && paused.length === 0; i++) await sleep(100)
      expect(paused).toEqual([b.origin])
      await worker(`self.praexHands.unshare(${tabId}).then(() => true)`)
      await pending // the call ends one way or the other
      await sleep(500)
      expect(hits.slice(start).filter((h) => h.startsWith(b.origin))).toEqual([])
    } finally {
      off()
    }
    expect(await attached(tabId)).toBe(false)
    expect((await groupOf(tabId)).groupId).toBe(-1)
    expect((await call<{ tabs: unknown[] }>("ses_unshare", "tabs.list")).tabs).toEqual([])
    expect((await stateNow()).sessions.find((s) => s.session === "ses_unshare")?.tabs).toBe(0)
    expect(await worker(`chrome.tabs.get(${tabId}).then((t) => t.url)`)).toBe(new URL("link-b", browser.site.a).href) // the tab itself is untouched
    await expect(call("ses_unshare", "read", { tabId })).rejects.toMatchObject({ code: "tab_closed" })
  }, 90_000)

  test("state lists each session with its title and tab count", async () => {
    const tab = await open("ses_rows", "long", "Ćevapi research")
    const result = await stateNow()
    expect(result.connected).toBe(true)
    expect(result.sessions.find((s) => s.session === "ses_rows")).toMatchObject({ title: "Ćevapi research", tabs: 1 })
    expect(tab.tabId).toBeGreaterThan(0)
  }, 60_000)

  /** Runs `expression` in the extension's popup page, which is where the popup's own messages come from. */
  const inPopup = async (expression: string) => {
    const port = fs.readFileSync(path.join(browser.info.userDataDir, "DevToolsActivePort"), "utf8").split("\n")[0].trim()
    const url = `chrome-extension://${browser.info.extensionId}/popup.html`
    const target = (await (await fetch(`http://127.0.0.1:${port}/json/new?${url}`, { method: "PUT" })).json()) as { id: string; webSocketDebuggerUrl: string }
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    try {
      await new Promise((r) => (ws.onopen = r))
      let id = 0
      const pending = new Map<number, (v: any) => void>()
      ws.onmessage = (e) => {
        const msg = JSON.parse(String(e.data))
        pending.get(msg.id)?.(msg)
      }
      const evaluate = (code: string) =>
        new Promise<any>((resolve) => {
          pending.set(++id, resolve)
          ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: code, awaitPromise: true, returnByValue: true } }))
        })
      // the page is still loading right after it opens
      for (let i = 0; i < 50 && (await evaluate("typeof chrome !== 'undefined' && !!chrome.runtime?.id")).result.result.value !== true; i++) await sleep(100)
      const reply = await evaluate(expression)
      return reply.result.result.value
    } finally {
      ws.close()
      await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`)
    }
  }

  test("the popup's messages reach stop, resume, share and unshare", async () => {
    const send = (message: object) => inPopup(`chrome.runtime.sendMessage(${JSON.stringify(message)})`)
    const tab = await open("ses_popup", "long", "Popup session")
    const loose = await outside("trusted")

    const first = await send({ type: "hands.state" })
    expect(first.ok).toBe(true)
    expect(first.state).toMatchObject({ connected: true, stopped: false, busy: false })
    expect(first.state.sessions.find((r: { session: string }) => r.session === "ses_popup")).toMatchObject({ title: "Popup session", tabs: 1, tabIds: [tab.tabId] })

    expect((await send({ type: "hands.share", tabId: loose, session: "ses_popup" })).state.sessions.find((r: { session: string }) => r.session === "ses_popup").tabs).toBe(2)
    expect((await send({ type: "hands.unshare", tabId: loose })).state.sessions.find((r: { session: string }) => r.session === "ses_popup").tabs).toBe(1)

    expect((await send({ type: "hands.stop" })).state.stopped).toBe(true)
    const refused = await send({ type: "hands.share", tabId: loose, session: "ses_popup" })
    expect(refused).toMatchObject({ ok: false, state: { stopped: true } })
    expect(refused.error).toContain("Browser control is off")
    expect((await send({ type: "hands.resume" })).state.stopped).toBe(false)
  }, 90_000)
})
