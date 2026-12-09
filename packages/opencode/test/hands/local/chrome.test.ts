import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import type { Cdp } from "../../../src/hands/local/cdp"
import { createChrome, TEST_TAB_BASE, type PageEvent } from "../../../src/hands/local/chrome"
import { launch, makeProfileDir, type Launched } from "../../../src/hands/local/launch"
import { chromeBinary } from "../e2e/harness"

const binary = chromeBinary()
const FIRST_TAB = TEST_TAB_BASE

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until<T>(what: string, fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms
  while (true) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await sleep(25)
  }
}

/** A connection that answers every command with an empty result: enough for the parts that never reach a browser. */
function idleCdp(): Cdp {
  return {
    send: async (method: string) => (method === "Target.getTargets" ? { targetInfos: [] } : {}) as any,
    on: () => () => {},
    close() {},
    closed: new Promise<void>(() => {}),
  }
}

/** storage.get outside expect(): inside it, the matcher's type becomes get's result type and the keys no longer fit. */
const read = (area: chrome.storage.StorageArea, keys?: string | string[] | Record<string, unknown> | null) => area.get(keys)

test("storage.local keeps values in memory per stand-in", async () => {
  const a = createChrome(idleCdp())
  const b = createChrome(idleCdp())
  const local = a.chrome.storage.local
  await local.set({ stopped: true, list: [1, 2] })
  expect(await read(local, "stopped")).toEqual({ stopped: true })
  expect(await read(local, ["stopped", "missing"])).toEqual({ stopped: true })
  expect(await read(local, { missing: 7, stopped: false })).toEqual({ missing: 7, stopped: true })
  expect(await read(local, null)).toEqual({ stopped: true, list: [1, 2] })
  expect(await read(local)).toEqual({ stopped: true, list: [1, 2] })
  // A stored value is a copy: changing the object afterwards does not change what is kept.
  const docs = { "1": 2 }
  await a.chrome.storage.session.set({ docs })
  docs["1"] = 9
  expect(await read(a.chrome.storage.session, ["docs"])).toEqual({ docs: { "1": 2 } })
  // session and local are separate areas, and each stand-in has its own.
  expect(await read(a.chrome.storage.session, "stopped")).toEqual({})
  expect(await read(b.chrome.storage.local, null)).toEqual({})
  a.dispose()
  b.dispose()
})

test("only the surface the extension modules use is there", () => {
  const { chrome, dispose } = createChrome(idleCdp())
  expect(Object.keys(chrome).sort()).toEqual(["debugger", "runtime", "storage", "tabGroups", "tabs", "webNavigation", "windows"])
  expect(chrome.runtime.lastError).toBeUndefined()
  expect((chrome.runtime as any).connectNative).toBeUndefined()
  expect((chrome as any).alarms).toBeUndefined()
  expect(Object.keys(chrome.storage).sort()).toEqual(["local", "session"])
  expect(Object.keys(chrome.tabGroups)).toEqual(["update"])
  expect(Object.keys(chrome.webNavigation)).toEqual(["onCreatedNavigationTarget"])
  expect(chrome.windows.WINDOW_ID_NONE).toBe(-1)
  dispose()
})

/**
 * With PRAEX_TEST_CDP_TRACE=1, every command to the browser, its answer, each event's name and the browser's exit are
 * logged with the time since launch: for finding where a run on another machine stops.
 */
function traced(browser: Launched): Cdp {
  if (process.env.PRAEX_TEST_CDP_TRACE !== "1") return browser.cdp
  const start = Date.now()
  const log = (line: string) => console.log(`[cdp +${Date.now() - start} ms] ${line}`)
  void browser.exited.then(() => log("the browser exited"))
  void browser.cdp.closed.then(() => log("the pipe closed"))
  return {
    send(method, params, sessionId) {
      log(`-> ${method}${sessionId ? ` (${sessionId.slice(0, 8)})` : ""}`)
      return browser.cdp.send(method, params, sessionId).then(
        (r) => (log(`<- ${method} ok`), r),
        (e: Error) => {
          log(`<- ${method} failed: ${e.message}`)
          throw e
        },
      )
    },
    on: (fn) => browser.cdp.on((e) => (log(`event ${e.method}${e.sessionId ? ` (${e.sessionId.slice(0, 8)})` : ""}`), fn(e))),
    close: () => browser.cdp.close(),
    closed: browser.cdp.closed,
  }
}

describe.skipIf(!binary)("over a real browser", () => {
  let browser: Launched
  let profile: string
  let stand: ReturnType<typeof createChrome>
  let c: typeof globalThis.chrome
  const pageEvents: PageEvent[] = []
  let server: ReturnType<typeof Bun.serve>
  let base: string

  const page = (title: string, body = "") =>
    new Response(`<!doctype html><title>${title}</title><body>${body}</body>`, { headers: { "content-type": "text/html" } })

  beforeAll(async () => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url)
        const name = u.pathname.slice(1) || "root"
        if (name === "opener") return page("Opener", `<a id="link" target="_blank" href="/popup-link">open</a>`)
        if (name === "throws") return page("Throws", `<script>setTimeout(() => { throw new Error("boom from the page") }, 0)</script>`)
        if (name === "outer") return page("Outer", `<iframe src="http://localhost:${server.port}/inner"></iframe>`)
        return page(`Title ${name}`, `<p>${name}</p>`)
      },
    })
    base = `http://127.0.0.1:${server.port}`
    profile = makeProfileDir()
    browser = await launch({ profileDir: profile, env: { ...process.env, PRAEX_BROWSER: binary! } })
    stand = createChrome(traced(browser), { onPageEvent: (e) => pageEvents.push(e) })
    c = stand.chrome
  }, 60_000)

  afterAll(async () => {
    stand?.dispose()
    await browser?.close()
    server?.stop(true)
    if (profile) fs.rmSync(profile, { recursive: true, force: true })
  }, 60_000)

  /** A tab at `path`, loaded. */
  async function opened(path: string) {
    const tab = await c.tabs.create({ url: base + path, active: false })
    await until(`${path} to load`, async () => {
      const t = await c.tabs.get(tab.id!)
      return t.status === "complete" && t.url === base + path && t
    })
    return tab.id!
  }

  test("tabs.create gives ids from 2^31 and fires onCreated", async () => {
    const created: chrome.tabs.Tab[] = []
    const onCreated = (t: chrome.tabs.Tab) => void created.push(t)
    c.tabs.onCreated.addListener(onCreated)
    const a = await c.tabs.create({ url: "about:blank", active: false })
    const b = await c.tabs.create({ url: "about:blank", active: false })
    c.tabs.onCreated.removeListener(onCreated)
    expect(a.id!).toBeGreaterThanOrEqual(FIRST_TAB)
    expect(b.id!).toBeGreaterThan(a.id!)
    expect(created.map((t) => t.id)).toEqual([a.id, b.id])
    expect(created[0].windowId).toBe(1)
    const got = await c.tabs.get(a.id!)
    expect(got).toMatchObject({ id: a.id, windowId: 1, url: "about:blank", status: "complete" })
    expect(got.pendingUrl).toBeUndefined()
    expect(stand.isTab(a.id!)).toBe(true)
    expect(stand.isTab(FIRST_TAB - 1)).toBe(false)
    expect(stand.tabIds()).toEqual(expect.arrayContaining([a.id!, b.id!]))
    // The blank page the browser started with is not a tab.
    expect(stand.tabIds().every((id) => id >= FIRST_TAB)).toBe(true)
    await c.tabs.remove([a.id!, b.id!])
  })

  test("tabs.update to an address reports loading then complete with the new url and title", async () => {
    const tab = await c.tabs.create({ url: "about:blank", active: false })
    const seen: { info: chrome.tabs.OnUpdatedInfo; tab: chrome.tabs.Tab }[] = []
    const onUpdated = (id: number, info: chrome.tabs.OnUpdatedInfo, t: chrome.tabs.Tab) => {
      if (id === tab.id) seen.push({ info, tab: t })
    }
    c.tabs.onUpdated.addListener(onUpdated)
    const url = base + "/one"
    const returned = await c.tabs.update(tab.id!, { url })
    expect(returned).toMatchObject({ id: tab.id, status: "loading", pendingUrl: url })
    await until("complete", () => seen.some((s) => s.info.status === "complete"))
    c.tabs.onUpdated.removeListener(onUpdated)
    const loading = seen.findIndex((s) => s.info.status === "loading")
    const complete = seen.findIndex((s) => s.info.status === "complete")
    expect(loading).toBeGreaterThanOrEqual(0)
    expect(loading).toBeLessThan(complete)
    expect(seen[loading].tab.pendingUrl).toBe(url)
    expect(seen.some((s) => s.info.url === url)).toBe(true)
    expect(seen[complete].tab).toMatchObject({ url, title: "Title one", status: "complete" })
    const now = await c.tabs.get(tab.id!)
    expect(now).toMatchObject({ url, title: "Title one", status: "complete" })
    expect(now.pendingUrl).toBeUndefined()
    await c.tabs.remove(tab.id!)
  })

  test("tabs.get of a closed tab rejects; onRemoved fired once", async () => {
    const id = await opened("/closing")
    const removed: [number, chrome.tabs.OnRemovedInfo][] = []
    const onRemoved = (tabId: number, info: chrome.tabs.OnRemovedInfo) => void removed.push([tabId, info])
    c.tabs.onRemoved.addListener(onRemoved)
    await c.tabs.remove(id)
    await expect(c.tabs.get(id)).rejects.toThrow(`No tab with id: ${id}.`)
    await sleep(300)
    c.tabs.onRemoved.removeListener(onRemoved)
    expect(removed).toEqual([[id, { windowId: 1, isWindowClosing: false }]])
    expect(stand.isTab(id)).toBe(false)
    expect(stand.tabIds()).not.toContain(id)
    await expect(c.tabs.remove(id)).rejects.toThrow(`No tab with id: ${id}.`)
  })

  test("unknown tabs and windows fail with Chrome's messages", async () => {
    await expect(c.tabs.get(5)).rejects.toThrow("No tab with id: 5.")
    await expect(c.tabs.update(5, { active: true })).rejects.toThrow("No tab with id: 5.")
    await expect(c.debugger.attach({ tabId: 5 }, "1.3")).rejects.toThrow("No tab with given id 5.")
    await expect(c.debugger.sendCommand({ tabId: 5 }, "Runtime.evaluate", { expression: "1" })).rejects.toThrow("No tab with given id 5.")
    await expect(c.windows.get(2)).rejects.toThrow("No window with id: 2.")
  })

  test("debugger.attach then sendCommand Runtime.evaluate returns the value", async () => {
    const id = await opened("/eval")
    await expect(c.debugger.sendCommand({ tabId: id }, "Runtime.evaluate", { expression: "1" })).rejects.toThrow(
      `Debugger is not attached to the tab with id: ${id}.`,
    )
    await c.debugger.attach({ tabId: id }, "1.3")
    const r = (await c.debugger.sendCommand({ tabId: id }, "Runtime.evaluate", { expression: "1 + 1", returnByValue: true })) as any
    expect(r.result).toMatchObject({ type: "number", value: 2 })
    // tabs.ts treats this wording as fine: the attachment is already there.
    await expect(c.debugger.attach({ tabId: id }, "1.3")).rejects.toThrow(/already attached/)
    // Headless: tabs.ts sends this on every attach.
    await c.debugger.sendCommand({ tabId: id }, "Emulation.setFocusEmulationEnabled", { enabled: true })
    // A browser error comes back as a rejection with the browser's message. Not checked on Windows yet: there, in this
    // test under bun test, the reply to a failing command on this session never arrived and the browser went silent,
    // while the same commands through launch() and connectPipe in a plain script got their error replies on the same
    // machine (Chrome and Edge 158). Not yet known whether the stand-in or the test runner holds it up.
    if (process.platform !== "win32")
      await expect(c.debugger.sendCommand({ tabId: id }, "Page.navigate", { url: "not a url" })).rejects.toThrow(
        "Cannot navigate to invalid URL",
      )
    await c.debugger.detach({ tabId: id })
    await c.tabs.remove(id)
  })

  test("debugger.onEvent carries {tabId} and no sessionId for the attached session's events", async () => {
    const id = await opened("/before")
    const events: [chrome.debugger.DebuggerSession, string, any][] = []
    const onEvent = (source: chrome.debugger.DebuggerSession, method: string, params?: any) => void events.push([source, method, params])
    c.debugger.onEvent.addListener(onEvent)
    await c.debugger.attach({ tabId: id }, "1.3")
    await c.debugger.sendCommand({ tabId: id }, "Page.enable")
    await c.tabs.update(id, { url: base + "/after" })
    const nav = await until("Page.frameNavigated", () =>
      events.find(([, m, p]) => m === "Page.frameNavigated" && !p.frame.parentId && p.frame.url === base + "/after"),
    )
    c.debugger.onEvent.removeListener(onEvent)
    expect(nav[0]).toEqual({ tabId: id })
    expect(events.every(([s]) => s.tabId === id && !("sessionId" in s))).toBe(true)
    // Before the attachment's own Page.enable, the stand-in's own page events are not passed to the debugger listeners.
    expect(events.some(([, m]) => m === "Network.requestWillBeSent")).toBe(false)
    await c.debugger.detach({ tabId: id })
    await c.tabs.remove(id)
  })

  test("debugger.detach fires onDetach with reason 'target_closed' only when the tab closes", async () => {
    const order: string[] = []
    const onDetach = (source: chrome.debugger.Debuggee, reason: string) => void order.push(`detach ${source.tabId} ${reason}`)
    const onRemoved = (tabId: number) => void order.push(`removed ${tabId}`)
    c.debugger.onDetach.addListener(onDetach)
    c.tabs.onRemoved.addListener(onRemoved)

    const a = await opened("/detach-a")
    await c.debugger.attach({ tabId: a }, "1.3")
    await c.debugger.detach({ tabId: a })
    await sleep(300)
    expect(order).toEqual([])
    await expect(c.debugger.sendCommand({ tabId: a }, "Runtime.evaluate", { expression: "1" })).rejects.toThrow(/not attached/)
    await expect(c.debugger.detach({ tabId: a })).rejects.toThrow(`Debugger is not attached to the tab with id: ${a}.`)
    // Attaching again after a detach works.
    await c.debugger.attach({ tabId: a }, "1.3")
    await c.debugger.detach({ tabId: a })

    const b = await opened("/detach-b")
    await c.debugger.attach({ tabId: b }, "1.3")
    await c.tabs.remove(b)
    await until("onRemoved", () => order.includes(`removed ${b}`))
    await sleep(200)
    c.debugger.onDetach.removeListener(onDetach)
    c.tabs.onRemoved.removeListener(onRemoved)
    expect(order).toEqual([`detach ${b} target_closed`, `removed ${b}`])
    await c.tabs.remove(a)
  })

  test("window.open makes a new tab and webNavigation.onCreatedNavigationTarget names the opener", async () => {
    const opener = await opened("/opener")
    await c.debugger.attach({ tabId: opener }, "1.3")
    const created: chrome.tabs.Tab[] = []
    const targets: chrome.webNavigation.WebNavigationSourceCallbackDetails[] = []
    const updates: [number, chrome.tabs.OnUpdatedInfo, chrome.tabs.Tab][] = []
    const onCreated = (t: chrome.tabs.Tab) => void created.push(t)
    const onTarget = (d: chrome.webNavigation.WebNavigationSourceCallbackDetails) => void targets.push(d)
    const onUpdated = (id: number, info: chrome.tabs.OnUpdatedInfo, t: chrome.tabs.Tab) => void updates.push([id, info, t])
    c.tabs.onCreated.addListener(onCreated)
    c.webNavigation.onCreatedNavigationTarget.addListener(onTarget)
    c.tabs.onUpdated.addListener(onUpdated)

    // A page script with a user gesture (headless Chrome blocks popups without one).
    await c.debugger.sendCommand({ tabId: opener }, "Runtime.evaluate", { expression: `window.open("/popup-script"); 1`, userGesture: true })
    const first = await until("the window.open tab", () => created[0])
    const nav = await until("onCreatedNavigationTarget", () => targets.find((t) => t.tabId === first.id))
    expect(first.id!).toBeGreaterThan(opener)
    expect(first.openerTabId).toBe(opener)
    expect(nav).toMatchObject({ sourceTabId: opener, tabId: first.id })
    // navigation.ts reads the new tab's first address from tab.pendingUrl or info.url of its first update.
    const firstUrl = await until("the new tab's first address", () => {
      const u = updates.find(([id, info, t]) => id === first.id && (info.url ?? t.pendingUrl))
      return u && (u[1].url ?? u[2].pendingUrl)
    })
    expect(firstUrl).toBe(base + "/popup-script")
    await until("the new tab to load", async () => {
      const t = await c.tabs.get(first.id!)
      return t.status === "complete" && t.url === base + "/popup-script"
    })

    // A target=_blank link (no opener access) is the same.
    await c.debugger.sendCommand({ tabId: opener }, "Runtime.evaluate", { expression: `document.getElementById("link").click(); 1`, userGesture: true })
    const second = await until("the link's tab", () => created[1])
    await until("its onCreatedNavigationTarget", () => targets.find((t) => t.tabId === second.id && t.sourceTabId === opener))
    await until("the link's tab to load", async () => (await c.tabs.get(second.id!)).url === base + "/popup-link")

    c.tabs.onCreated.removeListener(onCreated)
    c.webNavigation.onCreatedNavigationTarget.removeListener(onTarget)
    c.tabs.onUpdated.removeListener(onUpdated)
    await c.tabs.remove([first.id!, second.id!, opener])
  })

  test("windows.getLastFocused gives one normal window; tabGroups.update and tabs.group resolve", async () => {
    const a = await c.tabs.create({ url: "about:blank", active: false })
    const w = await c.windows.getLastFocused({ windowTypes: ["normal"] })
    expect(w).toMatchObject({ id: 1, type: "normal", focused: true })
    const all = await c.windows.getAll({ windowTypes: ["normal"] })
    expect(all.map((x) => x.id)).toEqual([1])
    const populated = await c.windows.get(1, { populate: true })
    expect(populated.tabs!.map((t) => t.id)).toContain(a.id)
    await c.windows.update(1, { focused: true })
    await expect(c.windows.update(2, { focused: true })).rejects.toThrow("No window with id: 2.")
    const groupId = await c.tabs.group({ tabIds: [a.id!], createProperties: { windowId: 1 } })
    expect(typeof groupId).toBe("number")
    expect(await c.tabs.group({ tabIds: [a.id!], groupId })).toBe(groupId)
    await c.tabGroups.update(groupId, { title: "Praex", color: "purple" })
    expect((await c.tabs.get(a.id!)).groupId).toBe(groupId)
    await c.tabs.ungroup(a.id!)
    expect((await c.tabs.get(a.id!)).groupId).toBe(-1)
    await expect(c.tabs.group({ tabIds: [5] })).rejects.toThrow("No tab with id: 5.")
    // The active tab is the one created or activated last.
    const b = await c.tabs.create({ url: "about:blank", active: false })
    const activated: chrome.tabs.OnActivatedInfo[] = []
    const onActivated = (info: chrome.tabs.OnActivatedInfo) => void activated.push(info)
    c.tabs.onActivated.addListener(onActivated)
    expect((await c.tabs.query({ active: true, windowId: 1 })).map((t) => t.id)).toEqual([b.id])
    await c.tabs.update(a.id!, { active: true })
    expect((await c.tabs.query({ active: true })).map((t) => t.id)).toEqual([a.id])
    expect((await c.tabs.get(a.id!)).active).toBe(true)
    expect((await c.tabs.get(b.id!)).active).toBe(false)
    expect(activated).toEqual([{ tabId: a.id!, windowId: 1 }])
    expect(await c.tabs.query({ active: true, windowId: 7 })).toEqual([])
    c.tabs.onActivated.removeListener(onActivated)
    await c.tabs.remove([a.id!, b.id!])
  })

  test("onPageEvent hears Runtime.exceptionThrown from the page", async () => {
    const id = await opened("/throws")
    const hit = await until("Runtime.exceptionThrown", () =>
      pageEvents.find((e) => e.tabId === id && e.method === "Runtime.exceptionThrown"),
    )
    expect(JSON.stringify(hit.params)).toContain("boom from the page")
    await c.tabs.remove(id)
  })

  test("a navigation the debugger refuses ends complete with the old address and no pendingUrl", async () => {
    const id = await opened("/kept")
    await c.debugger.attach({ tabId: id }, "1.3")
    const onEvent = (source: chrome.debugger.DebuggerSession, method: string, params?: any) => {
      if (source.tabId === id && method === "Fetch.requestPaused")
        void c.debugger.sendCommand({ tabId: id }, "Fetch.failRequest", { requestId: params.requestId, errorReason: "Aborted" })
    }
    c.debugger.onEvent.addListener(onEvent)
    await c.debugger.sendCommand({ tabId: id }, "Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Request" }] })
    const statuses: string[] = []
    const onUpdated = (tabId: number, info: chrome.tabs.OnUpdatedInfo) => void (tabId === id && info.status && statuses.push(info.status))
    c.tabs.onUpdated.addListener(onUpdated)
    await c.tabs.update(id, { url: base + "/refused" })
    await until("complete after the refusal", () => statuses.includes("complete"))
    c.tabs.onUpdated.removeListener(onUpdated)
    c.debugger.onEvent.removeListener(onEvent)
    const t = await c.tabs.get(id)
    expect(t).toMatchObject({ url: base + "/kept", status: "complete" })
    expect(t.pendingUrl).toBeUndefined()
    await c.debugger.detach({ tabId: id })
    await c.tabs.remove(id)
  })

  test("goBack and reload act on the tab", async () => {
    const id = await opened("/first")
    await c.tabs.update(id, { url: base + "/second" })
    await until("second", async () => (await c.tabs.get(id)).status === "complete" && (await c.tabs.get(id)).url === base + "/second")
    await c.tabs.goBack(id)
    await until("back on first", async () => {
      const t = await c.tabs.get(id)
      return t.status === "complete" && t.url === base + "/first"
    })
    const statuses: string[] = []
    const onUpdated = (tabId: number, info: chrome.tabs.OnUpdatedInfo) => void (tabId === id && info.status && statuses.push(info.status))
    c.tabs.onUpdated.addListener(onUpdated)
    await c.tabs.reload(id)
    await until("reloaded", () => statuses.join() === "loading,complete")
    c.tabs.onUpdated.removeListener(onUpdated)
    await c.tabs.remove(id)
    await expect(c.tabs.goBack(id)).rejects.toThrow(`No tab with id: ${id}.`)
  })

  test("debugger.getTargets lists a cross-site frame by its id with its address", async () => {
    const id = await opened("/outer")
    await c.debugger.attach({ tabId: id }, "1.3")
    const inner = `http://localhost:${server.port}/inner`
    const frame = await until("the frame target", async () => (await c.debugger.getTargets()).find((t) => t.url === inner))
    expect(frame.type).toBe("other")
    expect(typeof frame.id).toBe("string")
    expect(frame.tabId).toBeUndefined()
    const pageTarget = (await c.debugger.getTargets()).find((t) => t.tabId === id)
    expect(pageTarget).toMatchObject({ type: "page", url: base + "/outer", attached: true })
    await c.debugger.detach({ tabId: id })
    expect((await c.debugger.getTargets()).find((t) => t.tabId === id)?.attached).toBe(false)
    await c.tabs.remove(id)
  })

  test("dispose forgets the tabs and stops the events", async () => {
    const id = await opened("/last")
    const removed: number[] = []
    c.tabs.onRemoved.addListener((tabId) => void removed.push(tabId))
    stand.dispose()
    expect(stand.tabIds()).toEqual([])
    expect(stand.isTab(id)).toBe(false)
    await expect(c.tabs.get(id)).rejects.toThrow(`No tab with id: ${id}.`)
    await sleep(200)
    expect(removed).toEqual([])
  })
})
