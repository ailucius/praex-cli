import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import * as extensionTabs from "../../../../hands-extension/src/tabs"
import { HandsError } from "../../../src/hands/errors"
import { exitTestBrowsers, FILE_URL, IDLE_TAB, TestBrowser } from "../../../src/hands/local/backend"
import type { Cdp } from "../../../src/hands/local/cdp"
import { createChrome, TEST_TAB_BASE } from "../../../src/hands/local/chrome"
import { launch, makeProfileDir } from "../../../src/hands/local/launch"
import type { Event } from "../../../src/hands/protocol"
import { alive, chromeBinary, POSIX, processes, processesWith as idsWith } from "../e2e/harness"

const chrome = chromeBinary()
const env = { ...process.env, PRAEX_BROWSER: chrome }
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

let n = 0
const sid = () => `backend-test-${process.pid}-${++n}`

/** Live (non-zombie) processes whose command line names `needle`. */
const processesWith = (needle: string): number => idsWith(needle).length

/** The browser process this test process started on `dir` (its child; the browser's own helpers are the browser's). */
const browserPid = (dir: string): number | undefined => processes().find((p) => p.cmd.includes(dir) && p.ppid === process.pid)?.pid

/** A helper process of the browser on `dir` whose command line names `kind` (e.g. its network service). */
const helperPid = (dir: string, kind: string): number | undefined =>
  processes().find((p) => p.cmd.includes(dir) && p.cmd.includes(kind))?.pid

const profiles = (pid = process.pid) =>
  new Set(fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith(`praex-test-browser-${pid}-`)).map((d) => path.join(os.tmpdir(), d)))

/** For a failure message: a leftover folder's age and what is in it, each entry's time relative to `since`. */
function describeDir(dir: string, since: number): string {
  try {
    const st = fs.statSync(dir)
    const rel = (ms: number) => `${Math.round(ms - since)} ms`
    const entries = (fs.readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
      try {
        return `${name} (${rel(fs.lstatSync(path.join(dir, name)).mtimeMs)})`
      } catch {
        return `${name} (gone)`
      }
    })
    return `${dir}: born ${rel(st.birthtimeMs)}, changed ${rel(st.mtimeMs)} after close() returned; ${entries.length} entries: ${entries.slice(0, 60).join(", ")}`
  } catch (e) {
    return `${dir}: ${(e as Error).message}`
  }
}

/** The error a call rejects with, or "resolved". */
const failure = (p: Promise<unknown>) =>
  p.then(
    () => "resolved" as const,
    (e: unknown) => e,
  )

/** One section of a read's debug lines: the lines under `heading`, without the leading "- ". */
function section(text: string, heading: string): string[] | undefined {
  const at = text.indexOf(`\n\n${heading}\n`)
  if (at < 0) return undefined
  const rest = text.slice(at + heading.length + 3)
  const end = rest.indexOf("\n\n")
  return (end < 0 ? rest : rest.slice(0, end)).split("\n").map((l) => {
    expect(l.startsWith("- ")).toBe(true)
    return l.slice(2)
  })
}

const refOf = (text: string, role: string, name: string) => {
  const ref = new RegExp(`- ${role} "${name}" \\[(e\\d+-\\d+)\\]`).exec(text)?.[1]
  if (!ref) throw new Error(`No ${role} "${name}" in:\n${text}`)
  return ref
}

describe.skipIf(!chrome)("the test backend over a real browser", () => {
  let server: ReturnType<typeof Bun.serve>
  let base: string

  const html = (body: string, headers: Record<string, string> = {}) =>
    new Response(`<!doctype html><meta charset="utf-8">${body}`, { headers: { "content-type": "text/html", ...headers } })

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        switch (url.pathname) {
          case "/":
            return html(`<title>Shop</title>
              <script>fetch("/missing"); console.error("boom")</script>
              <h1 id="h">Shop</h1>
              <button onclick="document.getElementById('h').textContent = 'Clicked'">Go</button>
              <label>Name <input id="name"></label>`)
          case "/plain":
            return html(`<title>Plain</title><h1>Plain</h1>`)
          case "/noisy":
            return html(`<title>Noisy</title><h1>Noisy</h1><script>
              for (let i = 0; i < 15; i++) {
                console.error(String(i).padStart(2, "0") + "x".repeat(300))
                const x = new XMLHttpRequest()
                x.open("GET", "/missing/" + String(i).padStart(2, "0") + "y".repeat(300), false)
                x.send()
              }</script>`)
          case "/set":
            return html(`<title>Set</title><h1>Set</h1>`, { "set-cookie": "flavor=plum; Max-Age=3600; Path=/" })
          case "/cookie":
            return html(`<title>Cookie</title><h1>Cookie: ${req.headers.get("cookie") ?? "none"}</h1>`)
          case "/favicon.ico":
            return new Response(null, { status: 204 }) // the browser asks for it on every page; a 404 would be listed too
          case "/slow":
            await sleep(1_500)
            return html(`<title>Slow</title><h1>Slow</h1>`)
          case "/phone":
          case "/phone-fits":
          case "/phone-no-setting":
            return html(`<title>Phone</title>
              ${url.pathname === "/phone-no-setting" ? "" : '<meta name="viewport" content="width=device-width, initial-scale=1">'}
              <style>body { margin: 0 } .row { overflow-x: auto } .row div { width: 900px }</style>
              <h1 id="h"></h1>
              <button onclick="document.getElementById('h').textContent = 'Clicked'">Go</button>
              <div class="row"><div>A strip that scrolls on its own</div></div>
              ${url.pathname === "/phone" ? '<section><div id="wide" class="card big" style="width: 620px">Wide<p>Its text</p></div></section>' : ""}
              <script>
                console.error("loaded")
                const small = matchMedia("(max-width: 600px)").matches ? "Small" : "Large"
                document.getElementById("h").textContent = small + (matchMedia("(pointer: coarse)").matches ? " touch" : " mouse")
              </script>`)
          case "/heavy":
            return html(`<title>Heavy</title><link rel="stylesheet" href="/heavy.css?v=secret">
              <style>body, h1 { margin: 0 }</style>
              <div id="top"></div><h1 id="big" style="font-size: 80px">Heavy page</h1><p>Text</p>
              <script src="/heavy.js"></script>
              <script>
                addEventListener("load", () => setTimeout(() => {
                  const bar = Object.assign(document.createElement("div"), { id: "late", style: "height: 500px", textContent: "Late" })
                  document.getElementById("top").append(bar)
                }, 100))
              </script>`)
          case "/heavy.css":
            await sleep(400)
            return new Response("h1 { color: teal }", { headers: { "content-type": "text/css", "cache-control": "max-age=3600" } })
          case "/heavy.js":
            return new Response(`{ const end = performance.now() + 300; while (performance.now() < end); }//${"x".repeat(600_000)}`, {
              headers: { "content-type": "text/javascript", "cache-control": "max-age=3600" },
            })
          case "/later":
            return html(`<title>Later</title><h1>Later</h1><script>setTimeout(() => alert("Hello"), 2000)</script>`)
        }
        return new Response("not here", { status: 404 })
      },
    })
    base = `http://127.0.0.1:${server.port}`
  })
  afterAll(() => server.stop(true))

  /** Allows the test site for the session (the router does this before every open), then opens `p`. */
  const open = async (b: TestBrowser, session: string, p: string) => {
    await b.call(session, "origins.allow", { origin: base })
    return b.call<{ tabId: number; url: string; title: string }>(session, "tabs.open", { url: base + p })
  }
  const read = (b: TestBrowser, session: string, tabId: number, opts?: { timeoutMs?: number }) =>
    b.call<{ text: string }>(session, "read", { tabId, origin: base }, opts).then((r) => r.text)

  describe("one browser for several calls", () => {
    let b: TestBrowser
    beforeAll(() => {
      b = new TestBrowser({ env })
    })
    afterAll(async () => {
      await b.close()
    })

    test("tabs.open to a local address returns the tab and read shows the page", async () => {
      expect(b.started()).toBe(false)
      const s = sid()
      const tab = await open(b, s, "/")
      expect(tab.tabId).toBeGreaterThanOrEqual(FIRST_TAB)
      expect(tab.url).toBe(`${base}/`)
      expect(tab.title).toBe("Shop")
      expect(b.started()).toBe(true)
      expect(b.isTab(tab.tabId)).toBe(true)
      expect(b.isTab(12)).toBe(false)
      const text = await read(b, s, tab.tabId)
      expect(text).toContain(`heading "Shop"`)
    }, 60_000)

    test("click by ref changes the page", async () => {
      const s = sid()
      const { tabId } = await open(b, s, "/")
      const go = refOf(await read(b, s, tabId), "button", "Go")
      await b.call(s, "click", { tabId, origin: base, ref: go })
      expect(await read(b, s, tabId)).toContain(`heading "Clicked"`)
    }, 60_000)

    test("type fills the field", async () => {
      const s = sid()
      const { tabId } = await open(b, s, "/")
      const name = refOf(await read(b, s, tabId), "textbox", "Name")
      await b.call(s, "type", { tabId, origin: base, ref: name, text: "Ada" })
      expect(await read(b, s, tabId)).toContain(`textbox "Name" [${name}]: "Ada"`)
    }, 60_000)

    test("read lists new console errors and failed requests once", async () => {
      const s = sid()
      const { tabId } = await open(b, s, "/")
      // The page's fetch may answer a moment after its load event (on a Windows runner more than 300 ms after): the
      // lines are said once, so they are collected across reads.
      const errors: string[] = []
      const failed: string[] = []
      for (let i = 0; i < 50 && !(errors.length && failed.length); i++) {
        await sleep(100)
        const text = await read(b, s, tabId)
        if (!errors.length) expect(text).toContain("\n\nConsole errors:\n- boom")
        errors.push(...(section(text, "Console errors:") ?? []))
        failed.push(...(section(text, "Failed requests:") ?? []))
      }
      expect(errors).toEqual(["boom"])
      expect(failed).toEqual([`404 ${base}/missing`])
      const second = await read(b, s, tabId)
      expect(second).not.toContain("Console errors:")
      expect(second).not.toContain("Failed requests:")
      expect(second).not.toContain("Dialogs:")
    }, 60_000)

    test("each debug line is cut to 200 characters and each list to 10 lines", async () => {
      const s = sid()
      const { tabId } = await open(b, s, "/noisy")
      const text = await read(b, s, tabId)
      const errors = section(text, "Console errors:")!
      expect(errors).toHaveLength(10)
      errors.forEach((line, i) => {
        expect(line).toHaveLength(200)
        expect(line.startsWith(String(i).padStart(2, "0") + "xxx")).toBe(true)
      })
      const failed = section(text, "Failed requests:")!
      expect(failed).toHaveLength(10)
      failed.forEach((line, i) => {
        expect(line).toHaveLength(200)
        expect(line.startsWith(`404 ${base}/missing/${String(i).padStart(2, "0")}yyy`)).toBe(true)
      })
    }, 60_000)

    /** The width and height in a PNG's header. */
    const size = (png: string) => {
      const b = Buffer.from(png, "base64")
      return [b.readUInt32BE(16), b.readUInt32BE(20)]
    }
    const shot = (session: string, tabId: number) =>
      b.call<{ png: string }>(session, "screenshot", { tabId, origin: base }).then((r) => size(r.png))

    test("the phone view stays through screenshots and navigations, until the desktop view is asked for", async () => {
      const s = sid()
      const { tabId } = await open(b, s, "/phone")
      expect(await read(b, s, tabId)).toContain(`heading "Large mouse"`)
      const desktop = await shot(s, tabId)
      expect(desktop[0]).toBeGreaterThan(1200) // 1280, less the window's frame on Windows
      await b.call(s, "navigate", { tabId, action: "reload", view: "phone" })
      expect(await read(b, s, tabId)).toContain(`heading "Small touch"`)
      expect(await shot(s, tabId)).toEqual([390, 844])
      await b.call(s, "navigate", { tabId, url: `${base}/phone-fits` })
      expect(await read(b, s, tabId)).toContain(`heading "Small touch"`)
      expect(await shot(s, tabId)).toEqual([390, 844])
      await b.call(s, "navigate", { tabId, url: `${base}/phone`, view: "desktop" })
      expect(await read(b, s, tabId)).toContain(`heading "Large mouse"`)
      expect(await shot(s, tabId)).toEqual(desktop)
    }, 60_000)

    test("a tab opened in the phone view shows the page as a phone does, and its errors once", async () => {
      const s = sid()
      await b.call(s, "origins.allow", { origin: base })
      const { tabId } = await b.call<{ tabId: number }>(s, "tabs.open", { url: `${base}/phone`, view: "phone" })
      const text = await read(b, s, tabId)
      expect(text).toContain(`heading "Small touch"`)
      expect(section(text, "Console errors:")).toEqual(["loaded"])
    }, 60_000)

    test("a read in the phone view says what makes the page scroll sideways, and nothing when it fits", async () => {
      const s = sid()
      await b.call(s, "origins.allow", { origin: base })
      const { tabId } = await b.call<{ tabId: number }>(s, "tabs.open", { url: `${base}/phone`, view: "phone" })
      expect(section(await read(b, s, tabId), "Phone view (390x844):")).toEqual([
        "The page is 620 px wide, so it scrolls sideways. Too wide: div#wide.card.big (620 px).",
      ])
      await b.call(s, "navigate", { tabId, url: `${base}/phone-fits` })
      expect(section(await read(b, s, tabId), "Phone view (390x844):")).toEqual(["The page fits the width."])
      await b.call(s, "navigate", { tabId, url: `${base}/phone-no-setting` })
      expect(section(await read(b, s, tabId), "Phone view (390x844):")).toEqual([
        'Phones lay this page out 980 px wide and shrink it: it needs <meta name="viewport" content="width=device-width">.',
      ])
      await b.call(s, "navigate", { tabId, action: "reload", view: "desktop" })
      expect(await read(b, s, tabId)).not.toContain("Phone view")
    }, 60_000)

    test("the speed check names what is slow: waiting styles, big files, blocking scripts and moving content", async () => {
      const s = sid()
      await b.call(s, "origins.allow", { origin: base })
      const { tabId, speed } = await b.call<{ tabId: number; speed: string }>(s, "tabs.open", { url: `${base}/heavy`, speed: true })
      const lines = speed.split("\n")
      expect(lines[0]).toBe("Speed (loaded without cache, on this computer):")
      expect(speed).toMatch(/- Something shows after \d[\d,]* ms, the largest part \(h1#big\) after \d[\d,]* ms, loaded after \d[\d,]* ms\./)
      expect(speed).toMatch(/- Nothing shows before these are in: heavy\.css \([45]\d\d ms\)\.\n/)
      expect(speed).toMatch(/- Content moves while the page shows: 0\.\d+ \(good is under 0\.1\), mostly h1#big/)
      expect(speed).toMatch(/- Scripts block the page for \d[\d,]* ms \(good is under 200 ms\)\./)
      expect(speed).toMatch(/- 3 requests, 58\d KB\. Largest: heavy\.js 58\d KB/) // the cache is off, so the second load counts it in full
      expect(speed).not.toContain("secret")
      expect(await read(b, s, tabId)).toContain(`heading "Heavy page"`)
      // On a slow connection the page shows long before the script at its end is in: that one holds nothing up.
      const slow = await b.call<{ speed: string }>(s, "navigate", { tabId, action: "reload", view: "phone", speed: true })
      expect(slow.speed).toMatch(/- Nothing shows before these are in: heavy\.css \(\d+ ms\)\.\n/)
      expect(slow.speed).toMatch(/loaded after [3-9],\d{3} ms\./)
    }, 60_000)

    test("the speed check in the phone view is slowed down like a phone, only while it runs", async () => {
      const s = sid()
      const { tabId } = await open(b, s, "/phone")
      const send = spyOn((b as unknown as { standIn: { pageSend: (...a: unknown[]) => Promise<unknown> } }).standIn, "pageSend")
      try {
        const { speed } = await b.call<{ speed: string }>(s, "navigate", { tabId, url: `${base}/phone-fits`, view: "phone", speed: true })
        expect(speed.split("\n")[0]).toBe("Speed (loaded without cache, slowed down like a mid-range phone on a slow connection):")
        expect(speed).not.toContain("Content moves")
        expect(speed).not.toContain("Scripts block")
        expect(speed).toMatch(/- 1 request, \d+ KB\./)
        const last = (method: string) => send.mock.calls.filter((c) => c[1] === method).map((c) => c[2])
        expect(last("Emulation.setCPUThrottlingRate")).toEqual([{ rate: 4 }, { rate: 1 }])
        expect(last("Network.setCacheDisabled")).toEqual([{ cacheDisabled: true }, { cacheDisabled: false }])
        expect(last("Network.emulateNetworkConditions")).toEqual([
          { offline: false, latency: 150, downloadThroughput: 204_800, uploadThroughput: 96_000 },
          { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
        ])
      } finally {
        send.mockRestore()
      }
      expect(section(await read(b, s, tabId), "Console errors:")).toEqual(["loaded"])
    }, 60_000)

    test("clicks land in the phone view, also on a page the phone shrinks", async () => {
      const s = sid()
      await b.call(s, "origins.allow", { origin: base })
      const { tabId } = await b.call<{ tabId: number }>(s, "tabs.open", { url: `${base}/phone`, view: "phone" })
      for (const p of ["/phone", "/phone-no-setting"]) {
        await b.call(s, "navigate", { tabId, url: base + p })
        await b.call(s, "click", { tabId, origin: base, ref: refOf(await read(b, s, tabId), "button", "Go") })
        expect(await read(b, s, tabId)).toContain(`heading "Clicked"`)
      }
    }, 60_000)

    test("another session cannot change a tab's view", async () => {
      const s = sid()
      const { tabId } = await open(b, s, "/phone")
      expect(await failure(b.call(sid(), "navigate", { tabId, action: "reload", view: "phone" }))).toBeInstanceOf(HandsError)
      expect(await read(b, s, tabId)).toContain(`heading "Large mouse"`)
    }, 60_000)

    test("sessions keep their own tabs", async () => {
      const a = sid()
      const c = sid()
      const ta = await open(b, a, "/plain")
      const tc = await open(b, c, "/plain")
      const la = await b.call<{ tabs: { tabId: number; selected: boolean }[] }>(a, "tabs.list", {})
      const lc = await b.call<{ tabs: { tabId: number; selected: boolean }[] }>(c, "tabs.list", {})
      expect(la.tabs.map((t) => [t.tabId, t.selected])).toEqual([[ta.tabId, true]])
      expect(lc.tabs.map((t) => [t.tabId, t.selected])).toEqual([[tc.tabId, true]])
      // A page call of one session on the other's tab is refused as a closed tab, as in Hands.
      const err = await failure(read(b, a, tc.tabId))
      expect((err as HandsError).code).toBe("tab_closed")
    }, 60_000)

    test("a navigation to a site the session has not allowed is paused, and decide lets it through", async () => {
      const s = sid()
      const paused: Event[] = []
      const off = b.on("navigation.paused", (e) => {
        paused.push(e)
        void b.call(s, "navigation.decide", { requestId: e.params.requestId, allow: true })
      })
      try {
        // 127.0.0.1 and localhost are different origins: the second is not allowed yet.
        const { tabId } = await open(b, s, "/plain")
        const other = `http://localhost:${server.port}/plain`
        const moved = await b.call<{ url: string }>(s, "navigate", { tabId, url: other }, { timeoutMs: 20_000 })
        expect(moved.url).toBe(other)
        expect(paused.map((e) => [e.session, e.params.origin])).toEqual([[s, `http://localhost:${server.port}`]])
      } finally {
        off()
      }
    }, 60_000)

    test("a dialog on a tab with no debugger attached is closed and reported", async () => {
      const s = sid()
      const { tabId } = await open(b, s, "/later")
      // The session keeps the tab, the debugger is off it (as after a stop or before a popup is adopted).
      await extensionTabs.detach(tabId)
      await sleep(3_000) // the page's alert comes 2 s after its load
      const text = await read(b, s, tabId, { timeoutMs: 10_000 })
      expect(text).toContain(`heading "Later"`)
      expect(text).toContain(`\n\nDialogs:\n- alert "Hello" closed by the test browser`)
      expect(await read(b, s, tabId, { timeoutMs: 10_000 })).not.toContain("Dialogs:")
    }, 60_000)

    test("an aborted call fails with Cancelled and a slow one with timeout", async () => {
      const s = sid()
      const { tabId } = await open(b, s, "/plain")
      const ac = new AbortController()
      ac.abort()
      const cancelled = (await failure(b.call(s, "tabs.list", {}, { signal: ac.signal }))) as HandsError
      expect(cancelled).toBeInstanceOf(HandsError)
      expect([cancelled.code, cancelled.message]).toEqual(["failed", "Cancelled."])
      const late = new AbortController()
      const pending = failure(b.call(s, "read", { tabId, origin: base }, { signal: late.signal }))
      late.abort()
      expect(((await pending) as HandsError).message).toBe("Cancelled.")
      const slow = (await failure(b.call(s, "navigate", { tabId, url: `${base}/slow` }, { timeoutMs: 300 }))) as HandsError
      expect(slow.code).toBe("timeout")
    }, 60_000)
  })

  test("hello and state are not served by the test backend", async () => {
    const b = new TestBrowser({ env })
    try {
      for (const method of ["hello", "state"] as const) {
        const err = (await failure(b.call(sid(), method, {}))) as HandsError
        expect(err).toBeInstanceOf(HandsError)
        expect(err.code).toBe("failed")
      }
      expect(b.started()).toBe(false)
    } finally {
      await b.close()
    }
  })

  test("a file: address fails with FILE_URL before reaching the browser", async () => {
    const b = new TestBrowser({ env })
    try {
      const s = sid()
      for (const [method, params] of [
        ["tabs.open", { url: "file:///etc/hosts" }],
        ["navigate", { tabId: FIRST_TAB, url: "FILE:///etc/hosts" }],
      ] as const) {
        const err = (await failure(b.call(s, method, params))) as HandsError
        expect([err.code, err.message]).toEqual(["failed", FILE_URL])
      }
      expect(b.started()).toBe(false)
    } finally {
      await b.close()
    }
  })

  test("idle close keeps the profile: a cookie survives", async () => {
    const b = new TestBrowser({ env, idleMs: 500 })
    try {
      const s = sid()
      await open(b, s, "/set")
      const dirs = profiles()
      await until("the idle close", () => !b.started())
      const tab = await open(b, s, "/cookie")
      expect(b.started()).toBe(true)
      expect(profiles()).toEqual(dirs) // the same profile, no new one
      expect(await read(b, s, tab.tabId)).toContain(`heading "Cookie: flavor=plum"`)
    } finally {
      await b.close()
    }
  }, 60_000)

  // Holds a helper still with SIGSTOP, which Windows does not have.
  test.skipIf(!POSIX)("an idle close waits for a network service that is slow to end, so a cookie survives", async () => {
    const b = new TestBrowser({ env, idleMs: 500 })
    let helper: number | undefined
    try {
      const s = sid()
      await open(b, s, "/set")
      helper = helperPid(b.profile()!, "network.mojom.NetworkService")!
      // Slow as under load for 4 s across the idle close: the browser waits for it to write the cookie store.
      process.kill(helper, "SIGSTOP")
      await until("the idle close", () => !b.started())
      await sleep(4_000)
      try {
        process.kill(helper, "SIGCONT")
      } catch {}
      const tab = await open(b, s, "/cookie")
      expect(await read(b, s, tab.tabId)).toContain(`heading "Cookie: flavor=plum"`)
    } finally {
      if (helper !== undefined && alive(helper)) process.kill(helper, "SIGKILL")
      await b.close()
    }
  }, 60_000)

  test("a call on a tab from before an idle close fails with IDLE_TAB", async () => {
    const b = new TestBrowser({ env, idleMs: 500 })
    try {
      const s = sid()
      const { tabId } = await open(b, s, "/plain")
      await until("the idle close", () => !b.started())
      expect(b.isTab(tabId)).toBe(false)
      for (const [method, params] of [
        ["read", { tabId, origin: base }],
        ["tabs.close", { tabId }],
        ["navigate", { tabId, url: `${base}/plain` }],
      ] as const) {
        const err = (await failure(b.call(s, method, params))) as HandsError
        expect(err).toBeInstanceOf(HandsError)
        expect([err.code, err.message]).toEqual(["tab_closed", IDLE_TAB])
      }
      expect(b.started()).toBe(false) // refusing it did not start the browser again
      // The session's list no longer has it.
      expect((await b.call<{ tabs: unknown[] }>(s, "tabs.list", {})).tabs).toEqual([])
    } finally {
      await b.close()
    }
  }, 60_000)

  test("close() leaves no browser process and no profile dir", async () => {
    const b = new TestBrowser({ env })
    const before = profiles()
    const s = sid()
    const { tabId } = await open(b, s, "/plain")
    const made = [...profiles()].filter((d) => !before.has(d))
    expect(made).toHaveLength(1)
    const dir = made[0]
    expect(processesWith(dir)).toBeGreaterThan(0)
    await b.close()
    expect(b.started()).toBe(false)
    expect(fs.existsSync(dir)).toBe(false)
    await until("the browser's processes to end", () => processesWith(dir) === 0, 5_000)
    // The tabs are gone with it, and their session no longer lists them.
    expect(b.isTab(tabId)).toBe(false)
    expect(((await failure(read(b, s, tabId))) as HandsError).code).toBe("tab_closed")
    await b.close()
  }, 60_000)

  test("a call during close() starts a new browser after it, on a profile that exists", async () => {
    const b = new TestBrowser({ env })
    const before = profiles()
    try {
      const s = sid()
      await open(b, s, "/plain")
      // close() drops the session's approvals, so the new open is paused once: answered here as the router does.
      b.on("navigation.paused", (e) => void b.call(s, "navigation.decide", { requestId: e.params.requestId, allow: true }))
      const closing = b.close()
      while (b.started()) await Promise.resolve() // close() has begun: the old browser is shutting down, the profile still there
      const reopened = b.call<{ tabId: number }>(s, "tabs.open", { url: `${base}/plain` })
      reopened.catch(() => {}) // awaited below, after close()
      await closing
      const tab = await reopened
      expect(b.started()).toBe(true)
      // The new browser runs on a profile that close() did not remove under it.
      expect([...profiles()].filter((d) => processesWith(d) > 0)).toHaveLength(1)
      expect(await read(b, s, tab.tabId)).toContain(`heading "Plain"`)
    } finally {
      await b.close()
    }
    // And that profile is removed with it. A folder left over is described (its age and contents) in the failure.
    const closed = Date.now()
    const after = profiles()
    const left = [...after].filter((d) => !before.has(d))
    // Thrown rather than compared: a long text in an expect diff is cut in the middle.
    if (left.length) throw new Error(`Profile folders left after close():\n${left.map((d) => describeDir(d, closed)).join("\n")}`)
    expect(after).toEqual(before)
  }, 60_000)

  // A helper process (here the network service, held still as a slow one under load is) can outlive the browser's
  // main process, and can still write into the profile. Under load one wrote its store into a profile close() had
  // just removed, which made the folder again; nothing removed it after that.
  const NETWORK = "network.mojom.NetworkService"

  // Not on Windows, and not for want of a test: there close() has no process group to wait on (launch.ts), so it does
  // not wait for the browser's helpers, and a slow one may still write into the profile after it is removed. (Holding
  // a helper still also needs SIGSTOP, which Windows does not have.)
  test.skipIf(!POSIX)("close() removes the profile only after every process of the browser has ended", async () => {
    const b = new TestBrowser({ env })
    const before = profiles()
    let helper: number | undefined
    try {
      await open(b, sid(), "/plain")
      const dir = b.profile()!
      helper = helperPid(dir, NETWORK)
      expect(helper).toBeDefined()
      process.kill(helper!, "SIGSTOP")
      await b.close()
      expect(alive(helper!)).toBe(false) // it did not stay to write into the removed profile
      expect(processesWith(dir)).toBe(0)
      expect(fs.existsSync(dir)).toBe(false)
    } finally {
      if (helper !== undefined && alive(helper)) process.kill(helper, "SIGKILL") // a failed test must not leave it stopped
      await b.close()
    }
    expect(profiles()).toEqual(before)
  }, 60_000)

  // Not on Windows, and not for want of a test: there close() has no process group to wait on (launch.ts), so it does
  // not wait for the browser's helpers, and a slow one may still write into the profile after it is removed. (Holding
  // a helper still also needs SIGSTOP, which Windows does not have.)
  test.skipIf(!POSIX)("a call during the idle close starts the browser again only after every process of the old one has ended", async () => {
    const b = new TestBrowser({ env, idleMs: 500 })
    let helper: number | undefined
    try {
      const s = sid()
      await open(b, s, "/plain")
      const dir = b.profile()!
      helper = helperPid(dir, NETWORK)
      expect(helper).toBeDefined()
      process.kill(helper!, "SIGSTOP")
      await until("the idle close", () => !b.started())
      // The old browser is still closing (its helper is held): the call waits for it, as both use the same profile.
      const tab = await open(b, s, "/plain")
      expect(alive(helper!)).toBe(false) // the new browser did not share the profile with it
      expect(b.profile()).toBe(dir)
      expect(await read(b, s, tab.tabId)).toContain(`heading "Plain"`)
    } finally {
      if (helper !== undefined && alive(helper)) process.kill(helper, "SIGKILL")
      await b.close()
    }
  }, 60_000)

  // Not on Windows, and not for want of a test: there close() has no process group to wait on (launch.ts), so it does
  // not wait for the browser's helpers, and a slow one may still write into the profile after it is removed. (Holding
  // a helper still also needs SIGSTOP, which Windows does not have.)
  test.skipIf(!POSIX)("close() waits for a network service that is slow to end, and kills nothing", async () => {
    const b = new TestBrowser({ env })
    let helper: number | undefined
    const kills = spyOn(process, "kill")
    try {
      await open(b, sid(), "/plain")
      const dir = b.profile()!
      const main = browserPid(dir)!
      helper = helperPid(dir, NETWORK)!
      // Slow as under load for 4 s: the browser waits for it as it shuts down, then both end on their own.
      process.kill(helper, "SIGSTOP")
      const closing = b.close()
      await sleep(4_000)
      try {
        process.kill(helper, "SIGCONT")
      } catch {} // already gone: killed, which the check below reports
      await closing
      expect(alive(main)).toBe(false)
      expect(alive(helper)).toBe(false)
      expect(processesWith(dir)).toBe(0)
      const killed = kills.mock.calls.filter(([pid, signal]) => signal === "SIGKILL" && (pid === main || pid === -main))
      expect(killed).toEqual([])
    } finally {
      kills.mockRestore()
      if (helper !== undefined && alive(helper)) process.kill(helper, "SIGKILL")
      await b.close()
    }
  }, 60_000)

  test("a browser that crashes has its helpers ended, so close() removes the profile with nothing left on it", async () => {
    const b = new TestBrowser({ env })
    const before = profiles()
    let helper: number | undefined
    try {
      await open(b, sid(), "/plain")
      const dir = b.profile()!
      // Windows: no socket link, and no SIGSTOP to hold a helper. The crash and what close() leaves are the same check.
      const socket = POSIX ? path.dirname(fs.readlinkSync(path.join(dir, "SingletonSocket"))) : undefined
      const main = browserPid(dir)
      expect(main).toBeDefined()
      if (POSIX) {
        helper = helperPid(dir, NETWORK)
        expect(helper).toBeDefined()
        process.kill(helper!, "SIGSTOP") // held, it would outlive the crash on its own
      }
      process.kill(main!, "SIGKILL")
      await until("the crash to be seen", () => !b.started())
      // close() waits for the crashed browser's helpers, killing the held one when it does not end on its own.
      await b.close()
      if (helper !== undefined) expect(alive(helper)).toBe(false)
      expect(processesWith(dir)).toBe(0)
      expect(fs.existsSync(dir)).toBe(false)
      if (socket) expect(fs.existsSync(socket)).toBe(false) // a killed browser leaves its socket folder; it goes too
    } finally {
      if (helper !== undefined && alive(helper)) process.kill(helper, "SIGKILL")
      await b.close()
    }
    expect(profiles()).toEqual(before)
  }, 60_000)

  test("exitTestBrowsers() kills the running browser and removes every profile, synchronously", async () => {
    const chromeTemp = () => fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith("org.chromium."))
    const sockets = new Set(chromeTemp())
    const before = profiles()
    // One browser closed when idle (its profile kept), and one running.
    const idle = new TestBrowser({ env, idleMs: 500 })
    const running = new TestBrowser({ env })
    try {
      await open(idle, sid(), "/plain")
      await until("the idle close", () => !idle.started())
      await open(running, sid(), "/plain")
      const dirs = [...profiles()].filter((d) => !before.has(d))
      expect(dirs).toHaveLength(2)
      const pid = browserPid(running.profile()!)
      expect(pid).toBeDefined()
      exitTestBrowsers()
      // Done before it returns: nothing after it gets to run when the thread ends.
      for (const dir of dirs) expect(fs.existsSync(dir)).toBe(false)
      await until("the browser to end", () => !alive(pid!), 5_000)
      await until("the browser's processes to end", () => dirs.every((d) => processesWith(d) === 0), 5_000)
      // The killed browser's single-instance socket folder goes too.
      expect(chromeTemp().filter((d) => !sockets.has(d))).toEqual([])
    } finally {
      await idle.close()
      await running.close()
    }
    expect(profiles()).toEqual(before)
  }, 60_000)

  // Chrome's single-instance socket and the profile's link to it exist on POSIX only.
  test.skipIf(!POSIX)("exitTestBrowsers() removes a browser's socket folder after the profile's link to it went, as while it closes", async () => {
    const chromeTemp = () => fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith("org.chromium."))
    const sockets = new Set(chromeTemp())
    const b = new TestBrowser({ env })
    try {
      await open(b, sid(), "/plain")
      const dir = b.profile()!
      const socket = path.dirname(fs.readlinkSync(path.join(dir, "SingletonSocket")))
      // A closing browser removes the profile's links before its socket folder: an exit can land in between.
      fs.unlinkSync(path.join(dir, "SingletonSocket"))
      exitTestBrowsers()
      expect(fs.existsSync(socket)).toBe(false)
      expect(fs.existsSync(dir)).toBe(false)
      expect(chromeTemp().filter((d) => !sockets.has(d))).toEqual([])
    } finally {
      await b.close()
    }
  }, 60_000)

  // Needs POSIX permissions: on Windows a folder's read-only flag does not keep what is inside it.
  test.skipIf(!POSIX)("close() resolves and ends its state when the profile folder will not go", async () => {
    const b = new TestBrowser({ env })
    await open(b, sid(), "/plain")
    const dir = b.profile()!
    const stuck = path.join(dir, "stuck")
    fs.mkdirSync(path.join(stuck, "inner"), { recursive: true })
    fs.chmodSync(stuck, 0o500) // what is inside it cannot be removed
    try {
      expect(await failure(b.close())).toBe("resolved")
      expect(b.started()).toBe(false)
      expect(b.profile()).toBeUndefined()
    } finally {
      fs.chmodSync(stuck, 0o700)
      fs.rmSync(dir, { recursive: true, force: true })
      await b.close()
    }
  }, 60_000)

  // Holds a helper still with SIGSTOP, which Windows does not have.
  test.skipIf(!POSIX)("an exit while close() shuts the browser down kills it and removes the profile", async () => {
    const b = new TestBrowser({ env })
    const before = profiles()
    let pid: number | undefined
    try {
      await open(b, sid(), "/plain")
      const dir = [...profiles()].filter((d) => !before.has(d))[0]
      pid = browserPid(dir)
      expect(pid).toBeDefined()
      // The browser is held still, so close() stays in its shutdown: an exit lands while it is still closing.
      process.kill(pid!, "SIGSTOP")
      const closing = b.close()
      while (b.started()) await Promise.resolve()
      exitTestBrowsers()
      expect(fs.existsSync(dir)).toBe(false)
      await until("the closing browser to be killed", () => !alive(pid!), 2_000)
      await closing
      expect(fs.existsSync(dir)).toBe(false)
    } finally {
      if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL") // a failed test must not leave it stopped
      await b.close()
    }
    expect(profiles()).toEqual(before)
  }, 60_000)

  test("a crash during tabs.create rejects promptly", async () => {
    const dir = makeProfileDir()
    const browser = await launch({ profileDir: dir, env })
    try {
      // The new tab's attach is held back, so create waits for a tab that never comes.
      const cdp: Cdp = {
        send: (method, params, sessionId) => browser.cdp.send(method, params, sessionId),
        on: (fn) => browser.cdp.on((e) => e.method !== "Target.attachedToTarget" && fn(e)),
        close: () => browser.cdp.close(),
        closed: browser.cdp.closed,
      }
      const stand = createChrome(cdp)
      const create = failure(stand.chrome.tabs.create({}))
      await sleep(500)
      const killed = Date.now()
      process.kill(browser.pid, "SIGKILL")
      expect(await create).toBeInstanceOf(Error)
      expect(Date.now() - killed).toBeLessThan(2_000)
      stand.dispose()
    } finally {
      await browser.exited
      browser.cdp.close()
      // A killed browser leaves its single-instance socket folder in the temp folder: this test's own, named by the profile.
      const socket = (() => {
        try {
          return path.dirname(fs.readlinkSync(path.join(dir, "SingletonSocket")))
        } catch {}
      })()
      if (socket && path.dirname(socket) === os.tmpdir()) fs.rmSync(socket, { recursive: true, force: true })
      // Windows keeps the files open while the killed browser's helpers end: the folder goes once they have.
      await until("the profile to be removed", () => {
        try {
          fs.rmSync(dir, { recursive: true, force: true })
        } catch {}
        return !fs.existsSync(dir)
      })
    }
  }, 60_000)

  /**
   * Runs a child praex-side process that opens a page in the test browser, then prints its profile dir and waits.
   * "handled": the child has its own SIGINT listener that does not exit (as praex's run lifecycle does), and exits when
   * a line comes on its stdin.
   */
  async function child(then: "exit" | "wait" | "handled") {
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "backend-child-")), "child.ts")
    const backend = path.resolve(import.meta.dir, "../../../src/hands/local/backend.ts")
    fs.writeFileSync(
      script,
      `import fs from "node:fs"
       import os from "node:os"
       import path from "node:path"
       import { getTestBrowser } from ${JSON.stringify(backend)}
       ${then === "handled" ? `process.on("SIGINT", () => console.log("sigint"))
       process.stdin.on("data", () => process.exit(0))` : ""}
       const b = getTestBrowser()
       await b.call("child", "origins.allow", { origin: ${JSON.stringify(base)} })
       await b.call("child", "tabs.open", { url: ${JSON.stringify(base + "/plain")} })
       const dir = fs.readdirSync(os.tmpdir()).find((d) => d.startsWith("praex-test-browser-" + process.pid + "-"))
       console.log(path.join(os.tmpdir(), dir))
       ${then === "exit" ? "process.exit(0)" : "setInterval(() => {}, 1000)"}`,
    )
    const stdin = then === "handled" ? "pipe" : "ignore"
    const proc = spawn(process.execPath, [script], { env: env as NodeJS.ProcessEnv, stdio: [stdin, "pipe", "inherit"] })
    let out = ""
    proc.stdout!.on("data", (c) => (out += c))
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
      proc.once("exit", (code, signal) => r({ code, signal })),
    )
    const dir = await until("the child's profile dir", () => out.includes("\n") && out.split("\n")[0].trim(), 30_000)
    const cleanup = () => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL") // a failed test must not leave it running
      fs.rmSync(path.dirname(script), { recursive: true, force: true })
    }
    return { proc, dir, exited, cleanup, output: () => out }
  }

  test("a process that exits removes its profile and leaves no browser", async () => {
    const chromeTemp = () => fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith("org.chromium."))
    const before = new Set(chromeTemp())
    const c = await child("exit")
    try {
      expect(await c.exited).toEqual({ code: 0, signal: null })
      expect(fs.existsSync(c.dir)).toBe(false)
      // The killed browser's own socket folder goes too (a closed one removes it itself).
      expect(chromeTemp().filter((d) => !before.has(d))).toEqual([])
      await until("the browser's processes to end", () => processesWith(c.dir) === 0, 5_000)
    } finally {
      c.cleanup()
    }
  }, 60_000)

  // On Windows a signal sent to a child ends it outright: no listener of its own ever runs.
  test.skipIf(!POSIX)("a signal another listener handles leaves the browser and profile alone", async () => {
    const c = await child("handled")
    try {
      expect(processesWith(c.dir)).toBeGreaterThan(0)
      c.proc.kill("SIGINT")
      await until("the child's own SIGINT listener", () => c.output().includes("sigint"), 10_000)
      await sleep(1_500) // time for a close the test browser must not do
      expect([c.proc.exitCode, c.proc.signalCode]).toEqual([null, null]) // the child's listener kept it running
      expect(fs.existsSync(c.dir)).toBe(true)
      expect(processesWith(c.dir)).toBeGreaterThan(0)
      // Praex ends later: the exit hook removes the profile and the browser then.
      c.proc.stdin!.write("exit\n")
      expect(await c.exited).toEqual({ code: 0, signal: null })
      expect(fs.existsSync(c.dir)).toBe(false)
      await until("the browser's processes to end", () => processesWith(c.dir) === 0, 5_000)
    } finally {
      c.cleanup()
    }
  }, 60_000)

  // On Windows a SIGTERM sent to a child ends it at once (TerminateProcess): no handler runs, so there is no close to
  // test.
  test.skipIf(!POSIX)("SIGTERM closes the test browser, then ends the process as the signal does", async () => {
    const c = await child("wait")
    try {
      expect(fs.existsSync(c.dir)).toBe(true)
      c.proc.kill("SIGTERM")
      expect(await c.exited).toEqual({ code: null, signal: "SIGTERM" })
      expect(fs.existsSync(c.dir)).toBe(false)
      expect(processesWith(c.dir)).toBe(0)
    } finally {
      c.cleanup()
    }
  }, 60_000)
})
