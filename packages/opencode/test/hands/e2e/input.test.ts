import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chromeBinary, startBrowser, withSite } from "./harness"
import { echoes, hits } from "./site"

const chrome = chromeBinary()

type Tab = { tabId: number; url: string; title: string }
type Action = { text?: string; dialog?: { type: string; message: string } }
type Inspect = { role: string; name: string; origin: string; field: string | null; submitName?: string }

describe.skipIf(!chrome)(`e2e input (Chrome: ${chrome ?? "none found; set PRAEX_HANDS_CHROME"})`, () => {
  let browser: Awaited<ReturnType<typeof startBrowser>>
  const call = async <T>(session: string, method: Parameters<typeof browser.client.call>[1], params: Record<string, unknown> = {}) =>
    browser.client.call<T>(session, method, await withSite(browser.client, session, method, params), { timeoutMs: 30_000 })
  // The praex side approves a site before it opens it: the extension holds the first load of a site the session has not used.
  const open = async (session: string, path: string) => {
    await call(session, "origins.allow", { origin: browser.site.a.origin })
    return call<Tab>(session, "tabs.open", { url: new URL(path, browser.site.a).href })
  }
  const read = async (session: string, tabId: number) => (await call<{ text: string }>(session, "read", { tabId })).text
  const refOf = (text: string, line: RegExp) => new RegExp(`${line.source} \\[(e[\\d-]+)\\]`).exec(text)![1]
  const pageEval = (tabId: number, expression: string) =>
    browser.evalInWorker(
      `chrome.debugger.sendCommand({ tabId: ${tabId} }, "Runtime.evaluate", { expression: ${JSON.stringify(expression)}, returnByValue: true }).then((r) => r.result.value)`,
    )

  beforeAll(async () => {
    browser = await startBrowser({ hostRules: "MAP www.recaptcha.net 127.0.0.1, MAP www.embed.test 127.0.0.1, MAP www.gee.test 127.0.0.1" })
  }, 60_000)

  afterAll(async () => {
    await browser?.stop()
  }, 60_000)

  test("a click is a real, trusted click and the result carries the page after it", async () => {
    const tab = await open("ses_click", "trusted")
    const ref = refOf(await read("ses_click", tab.tabId), /button "Press me"/)
    const result = await call<Action>("ses_click", "click", { tabId: tab.tabId, ref })
    expect(result.text).toContain('text "isTrusted:true"')
    expect(result.text!.length).toBeLessThanOrEqual(12_000)
    expect(await pageEval(tab.tabId, "document.getElementById('log').textContent")).toBe("isTrusted:true")
  }, 60_000)

  test("a click by coordinates lands on the element at that point", async () => {
    const tab = await open("ses_xy", "trusted")
    const box = (await pageEval(tab.tabId, "(() => { const r = document.getElementById('b').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()")) as number[]
    const result = await call<Action>("ses_xy", "click", { tabId: tab.tabId, x: box[0], y: box[1] })
    expect(result.text).toContain("isTrusted:true")
  }, 60_000)

  test("type lands Croatian letters and emoji exactly, and 10,000 characters exactly", async () => {
    const tab = await open("ses_type", "fields")
    const text = await read("ses_type", tab.tabId)
    const name = refOf(text, /textbox "Full name"/)
    const notes = refOf(text, /textbox "Notes"/)
    await call("ses_type", "type", { tabId: tab.tabId, ref: name, text: "Zdravo, ćevapi 😀" })
    expect(await pageEval(tab.tabId, "document.getElementById('name').value")).toBe("Zdravo, ćevapi 😀")
    const long = Array.from({ length: 10_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("")
    const result = await call<Action>("ses_type", "type", { tabId: tab.tabId, ref: notes, text: long })
    expect(await pageEval(tab.tabId, "document.getElementById('notes').value")).toBe(long)
    expect(result.text!.length).toBeLessThanOrEqual(12_000)
    // clear replaces what is there; submit presses Enter in the form
    const again = await call<Action>("ses_type", "type", { tabId: tab.tabId, ref: name, text: "Ana", clear: true, submit: true })
    expect(await pageEval(tab.tabId, "document.getElementById('name').value")).toBe("Ana")
    expect(again.text).toContain('text "submitted:Ana"')
  }, 60_000)

  test("password, one-time-code and card fields are refused, by type and by click", async () => {
    const tab = await open("ses_refuse", "fields")
    const text = await read("ses_refuse", tab.tabId)
    for (const label of ["Secret", "Code", "Card number"]) {
      const ref = refOf(text, new RegExp(`textbox "${label}"`))
      await expect(call("ses_refuse", "type", { tabId: tab.tabId, ref, text: "x" })).rejects.toMatchObject({ code: "refused_field" })
      await expect(call("ses_refuse", "click", { tabId: tab.tabId, ref })).rejects.toMatchObject({ code: "refused_field" })
      const seen = await call<Inspect>("ses_refuse", "inspect", { tabId: tab.tabId, ref })
      expect(seen.field).toBe(label === "Card number" ? "card" : "password")
    }
    expect(await pageEval(tab.tabId, "document.getElementById('pw').value + document.getElementById('card').value")).toBe("")
    // a key into a focused password field is refused too
    await pageEval(tab.tabId, "document.getElementById('pw').focus()")
    await expect(call("ses_refuse", "key", { tabId: tab.tabId, keys: "a" })).rejects.toMatchObject({ code: "refused_field" })
    // near miss: a field called cardigan_color is ordinary
    const color = refOf(text, /textbox "Favourite colour"/)
    await call("ses_refuse", "type", { tabId: tab.tabId, ref: color, text: "green" })
    expect(await pageEval(tab.tabId, "document.getElementById('color').value")).toBe("green")
  }, 60_000)

  test("a click inside the CAPTCHA frame is refused, and the frame does not see it", async () => {
    const tab = await open("ses_captcha", "captcha")
    const seen = await call<Inspect>("ses_captcha", "inspect", { tabId: tab.tabId, x: 100, y: 120 })
    expect(seen.field).toBe("captcha")
    await expect(call("ses_captcha", "click", { tabId: tab.tabId, x: 100, y: 120 })).rejects.toMatchObject({ code: "refused_field" })
    // nothing reached the frame
    await new Promise((r) => setTimeout(r, 300))
    expect(echoes).not.toContain("clicked")
  }, 60_000)

  test("inspect of a cross-origin iframe names the frame's own origin", async () => {
    const tab = await open("ses_origin", "crossframe")
    const seen = await call<Inspect>("ses_origin", "inspect", { tabId: tab.tabId, x: 100, y: 120 })
    expect(seen.origin).toBe(browser.site.b.origin)
    expect(seen.origin).not.toBe(browser.site.a.origin)
    expect(seen.field).toBeNull()
  }, 60_000)

  test("an action on a page longer than the cap returns next, and the text stays under the cap", async () => {
    const tab = await open("ses_next", "big")
    const ref = refOf(await read("ses_next", tab.tabId), /button "Item 1"/)
    const result = await call<Action & { next?: number }>("ses_next", "click", { tabId: tab.tabId, ref })
    expect(result.text!.length).toBeLessThanOrEqual(12_000)
    expect(result.next).toBeGreaterThan(0)
    const rest = await call<{ text: string }>("ses_next", "read", { tabId: tab.tabId, from: result.next })
    expect(rest.text).toContain('button "Item ')
    // a short page has no next
    const short = await open("ses_next", "trusted")
    const r = await call<Action & { next?: number }>("ses_next", "click", { tabId: short.tabId, ref: refOf(await read("ses_next", short.tabId), /button "Press me"/) })
    expect(r.next).toBeUndefined()
  }, 60_000)

  test("inspect names a button and its role, and reports the form's submit button for a field", async () => {
    const tab = await open("ses_inspect", "fields")
    const text = await read("ses_inspect", tab.tabId)
    const button = await call<Inspect>("ses_inspect", "inspect", { tabId: tab.tabId, ref: refOf(text, /button "Place order"/) })
    expect(button).toMatchObject({ role: "button", name: "Place order", origin: browser.site.a.origin, field: null })
    const field = await call<Inspect>("ses_inspect", "inspect", { tabId: tab.tabId, ref: refOf(text, /textbox "Full name"/) })
    expect(field).toMatchObject({ role: "textbox", name: "Full name", field: null, submitName: "Place order" })
    const plain = await call<Inspect>("ses_inspect", "inspect", { tabId: tab.tabId, ref: refOf(text, /button "Plain button"/) })
    expect(plain.submitName).toBeUndefined()
    // with no target, inspect looks at the focused element
    await pageEval(tab.tabId, "document.getElementById('name').focus()")
    expect(await call<Inspect>("ses_inspect", "inspect", { tabId: tab.tabId })).toMatchObject({ role: "textbox", name: "Full name" })
  }, 60_000)

  test("a key sequence cannot walk focus into a password field and type there", async () => {
    const tab = await open("ses_seq", "fields")
    await read("ses_seq", tab.tabId)
    await pageEval(tab.tabId, "document.getElementById('notes').focus()")
    await expect(call("ses_seq", "key", { tabId: tab.tabId, keys: "Tab a" })).rejects.toMatchObject({ code: "refused_field" })
    expect(await pageEval(tab.tabId, "document.activeElement.id + '|' + document.getElementById('pw').value")).toBe("pw|")
    await pageEval(tab.tabId, "document.getElementById('name').focus()")
    await expect(call("ses_seq", "key", { tabId: tab.tabId, keys: "Tab Tab Tab b" })).rejects.toMatchObject({ code: "refused_field" })
    expect(await pageEval(tab.tabId, "document.getElementById('pw').value + document.getElementById('otp').value")).toBe("")
  }, 60_000)

  const frameTitles = async () => echoes
  const waitFor = async (what: string, fn: () => Promise<boolean>) => {
    for (let i = 0; i < 50; i++) {
      if (await fn()) return
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error(`Timed out waiting for ${what}`)
  }

  test("keys and typing into a field inside a cross-origin frame are refused; clicking in is allowed", async () => {
    const tab = await open("ses_xfield", "crossfield")
    // the tool layer asks about the frame's own site and names it in the click
    const clicked = await call<Action>("ses_xfield", "click", { tabId: tab.tabId, x: 100, y: 120, frameOrigin: browser.site.b.origin })
    expect(clicked.text).toBeDefined()
    await waitFor("the frame to report focus", async () => (await frameTitles()).includes("focused"))
    await expect(call("ses_xfield", "key", { tabId: tab.tabId, keys: "a" })).rejects.toMatchObject({
      code: "refused_field",
      message: expect.stringContaining("embedded frame Praex cannot check"),
    })
    await expect(call("ses_xfield", "key", { tabId: tab.tabId, keys: "Tab" })).rejects.toMatchObject({ code: "refused_field" })
    await new Promise((r) => setTimeout(r, 500))
    expect((await frameTitles()).filter((t) => t.startsWith("typed:"))).toEqual([])
    // a type whose ref is the frame itself is refused the same way
    const ref = refOf(await read("ses_xfield", tab.tabId), /button "Embedded form"/)
    await expect(call("ses_xfield", "type", { tabId: tab.tabId, ref, text: "4111" })).rejects.toMatchObject({ code: "refused_field" })
    expect((await frameTitles()).filter((t) => t.startsWith("typed:"))).toEqual([])
  }, 60_000)

  test("a click into a benign out-of-process embed is allowed and arrives; keys there are still refused", async () => {
    echoes.length = 0
    const tab = await open("ses_embed", "embedfield")
    const ref = refOf(await read("ses_embed", tab.tabId), /button "Embedded player"/)
    const seen = await call<Inspect>("ses_embed", "inspect", { tabId: tab.tabId, ref })
    expect(seen.field).toBeNull()
    expect(seen.origin).toBe(`http://www.embed.test:${browser.site.b.port}`)
    const clicked = await call<Action>("ses_embed", "click", { tabId: tab.tabId, x: 100, y: 120, frameOrigin: seen.origin })
    expect(clicked.text).toBeDefined()
    await waitFor("the embed to report the click", async () => echoes.includes("focused"))
    await expect(call("ses_embed", "key", { tabId: tab.tabId, keys: "a" })).rejects.toMatchObject({
      code: "refused_field",
      message: expect.stringContaining("embedded frame Praex cannot check"),
    })
    expect((await call<Inspect>("ses_embed", "inspect", { tabId: tab.tabId })).field).toBe("frame")
    expect(echoes.filter((e) => e.startsWith("typed:"))).toEqual([])
  }, 60_000)

  test("a click by position into a frame that moved to another site after the question is refused, and that site gets nothing", async () => {
    const embed = `http://www.embed.test:${browser.site.b.port}`
    const tab = await open("ses_fmove", "framemove")
    await waitFor("the frame to load", async () => hits.includes(`${embed}/record`))
    // what the question named: the frame's own site
    const seen = await call<Inspect>("ses_fmove", "inspect", { tabId: tab.tabId, x: 100, y: 200 })
    expect(seen.origin).toBe(embed)
    // while the question is open, the page sends its frame to site b
    const frames = async () =>
      (await browser.evalInWorker(
        `chrome.debugger.sendCommand({ tabId: ${tab.tabId} }, "Page.getFrameTree").then((r) => (r.frameTree.childFrames ?? []).map((c) => c.frame.url))`,
      )) as string[]
    await pageEval(tab.tabId, `document.getElementById("f").src = ${JSON.stringify(new URL("record", browser.site.b).href)}; true`)
    await waitFor("the frame to show site b", async () => (await frames()).some((u) => u.startsWith(browser.site.b.origin)))
    await new Promise((r) => setTimeout(r, 300)) // its field is laid out
    echoes.length = 0
    await expect(call("ses_fmove", "click", { tabId: tab.tabId, x: 100, y: 200, frameOrigin: embed })).rejects.toMatchObject({
      code: "site_changed",
    })
    await new Promise((r) => setTimeout(r, 500))
    expect(echoes.filter((e) => e.startsWith("record-"))).toEqual([])
  }, 60_000)

  /** The addresses of the frames the tab's own frame tree holds (frames in the top page's process). */
  const treeFrames = async (tabId: number) =>
    (await browser.evalInWorker(
      `chrome.debugger.sendCommand({ tabId: ${tabId} }, "Page.getFrameTree").then((r) => (r.frameTree.childFrames ?? []).map((c) => c.frame.url))`,
    )) as string[]
  /** The frame sends itself to `url` (a script in the frame sets its location); the page's src attribute stays as it was. */
  const sendFrame = async (tabId: number, url: string) => {
    const from = hits.length
    await pageEval(tabId, `document.getElementById("f").contentWindow.postMessage(${JSON.stringify(`go:${url}`)}, "*"); true`)
    await waitFor(`the frame to reach ${url}`, async () => hits.slice(from).includes(url))
    await new Promise((r) => setTimeout(r, 500)) // its field is laid out and focused
  }

  test("a click by position into a frame from another site that sent itself to a third site is refused, and that site gets nothing", async () => {
    const embed = `http://www.embed.test:${browser.site.b.port}`
    const gee = `http://www.gee.test:${browser.site.b.port}`
    const from = hits.length
    const tab = await open("ses_fself", "framego")
    await waitFor("the frame to load", async () => hits.slice(from).includes(`${embed}/selfmove`))
    // Out of process: the tab's own frame tree does not hold it, so only the browser knows where it is.
    expect(await treeFrames(tab.tabId)).toEqual([])
    // what the question named: the frame's own site
    const seen = await call<Inspect>("ses_fself", "inspect", { tabId: tab.tabId, x: 100, y: 200 })
    expect(seen.origin).toBe(embed)
    // while the question is open, the frame sends itself to a third site; the page's src for it does not change
    await sendFrame(tab.tabId, `${gee}/record`)
    expect(await pageEval(tab.tabId, `document.getElementById("f").src`)).toBe(`${embed}/selfmove`)
    echoes.length = 0
    await expect(call("ses_fself", "click", { tabId: tab.tabId, x: 100, y: 200, frameOrigin: embed })).rejects.toMatchObject({
      code: "site_changed",
    })
    await new Promise((r) => setTimeout(r, 500))
    expect(echoes.filter((e) => e.startsWith("record-"))).toEqual([])
  }, 60_000)

  test("a frame of the page's own origin that sent itself to another site is named by where it is now, and a click by position there is refused", async () => {
    const gee = `http://www.gee.test:${browser.site.b.port}`
    const from = hits.length
    const tab = await open("ses_fsame", "framegosame")
    await waitFor("the frame to load", async () => hits.slice(from).includes(`${browser.site.a.origin}/selfmove`))
    expect(await treeFrames(tab.tabId)).toEqual([`${browser.site.a.origin}/selfmove`])
    await sendFrame(tab.tabId, `${gee}/record`)
    // inspect names the site the frame shows now, not the page's (which its src still points at)
    const seen = await call<Inspect>("ses_fsame", "inspect", { tabId: tab.tabId, x: 100, y: 200 })
    expect(seen.origin).toBe(gee)
    echoes.length = 0
    // a click asked about the page's own site does not reach the frame's new site
    await expect(call("ses_fsame", "click", { tabId: tab.tabId, x: 100, y: 200 })).rejects.toMatchObject({ code: "site_changed" })
    await new Promise((r) => setTimeout(r, 500))
    expect(echoes.filter((e) => e.startsWith("record-"))).toEqual([])
  }, 60_000)

  test("a frame held by an object element is named by its own site, and a click there asked about the page's site is refused", async () => {
    const embed = `http://www.embed.test:${browser.site.b.port}`
    const from = hits.length
    const tab = await open("ses_object", "objectframe")
    await waitFor("the frame to load", async () => hits.slice(from).includes(`${embed}/record`))
    await new Promise((r) => setTimeout(r, 500))
    expect((await call<Inspect>("ses_object", "inspect", { tabId: tab.tabId, x: 100, y: 200 })).origin).toBe(embed)
    echoes.length = 0
    await expect(call("ses_object", "click", { tabId: tab.tabId, x: 100, y: 200 })).rejects.toMatchObject({ code: "site_changed" })
    await new Promise((r) => setTimeout(r, 500))
    expect(echoes.filter((e) => e.startsWith("record-"))).toEqual([])
  }, 60_000)

  test("a dialog that a frame of another site opens is not shown to the agent, and the key tool does not answer it", async () => {
    const gee = `http://www.gee.test:${browser.site.b.port}`
    const from = hits.length
    const tab = await open("ses_framedlg", "framealert")
    await waitFor("the widget to load", async () => hits.slice(from).includes(`${gee}/alerter`))
    const ref = refOf(await read("ses_framedlg", tab.tabId), /button "Ask the widget"/)
    const clicked = await call<Action>("ses_framedlg", "click", { tabId: tab.tabId, ref })
    expect(JSON.stringify(clicked)).not.toContain("Secret")
    expect(clicked.dialog).toBeUndefined()
    for (const keys of ["Enter", "Escape"]) {
      const error = (await call("ses_framedlg", "key", { tabId: tab.tabId, keys }).catch((e) => e)) as { code?: string; message?: string }
      expect(error.code).toBe("site_changed")
      expect(error.message).not.toContain("Secret")
    }
    // the widget's dialog is still open: nobody answered it
    const stillOpen = await browser.evalInWorker(
      `chrome.debugger.sendCommand({ tabId: ${tab.tabId} }, "Page.handleJavaScriptDialog", { accept: true }).then(() => true, () => false)`,
    )
    expect(stillOpen).toBe(true)
    await browser.evalInWorker(`chrome.tabs.remove(${tab.tabId}).then(() => true)`)
  }, 60_000)

  // Skipped: clicks into this out-of-process frame are unreliable on tabs navigated after the debugger attached (known gap, tracked separately).
  test.skip("an in-process frame is judged by where it is now; an out-of-process redirect is a known gap", async () => {
    echoes.length = 0
    const tab = await open("ses_hop", "hopframe")
    await waitFor("the frame to reach the CAPTCHA page", async () => echoes.includes("recaptcha-loaded"))
    const seen = await call<Inspect>("ses_hop", "inspect", { tabId: tab.tabId, x: 100, y: 120 })
    expect(seen.field).toBeNull()
    // Gap: the frame is out of process, so only its src (a benign page) is known. This closes when out-of-process frame auto-attach lands.
    const clicked = await call<Action>("ses_hop", "click", { tabId: tab.tabId, x: 100, y: 120 })
    expect(clicked.text).toBeDefined()
    await waitFor("the click to reach the frame", async () => echoes.includes("clicked"))
  }, 60_000)

  test("a wrapper frame with a CAPTCHA frame under it is refused and reported as captcha", async () => {
    const tab = await open("ses_wrap", "wrapframe")
    await waitFor("the wrapper to load its child", async () => (await call<Inspect>("ses_wrap", "inspect", { tabId: tab.tabId, x: 100, y: 120 })).field === "captcha")
    await expect(call("ses_wrap", "click", { tabId: tab.tabId, x: 100, y: 120 })).rejects.toMatchObject({ code: "refused_field" })
    // by ref the target is the wrapper itself, whose own document is benign; the CAPTCHA frame under it is only visible through its src
    const ref = refOf(await read("ses_wrap", tab.tabId), /button "Wrapper"/)
    expect((await call<Inspect>("ses_wrap", "inspect", { tabId: tab.tabId, ref })).field).toBe("captcha")
    await expect(call("ses_wrap", "click", { tabId: tab.tabId, ref })).rejects.toMatchObject({ code: "refused_field" })
  }, 60_000)

  test("inspect names the frame's final origin after a redirect", async () => {
    const tab = await open("ses_hopa", "hopaframe")
    const ref = refOf(await read("ses_hopa", tab.tabId), /button "Moving"/)
    await waitFor("the frame to reach origin a", async () => (await call<Inspect>("ses_hopa", "inspect", { tabId: tab.tabId, ref })).origin === browser.site.a.origin)
    expect((await call<Inspect>("ses_hopa", "inspect", { tabId: tab.tabId, ref })).field).toBeNull()
  }, 60_000)

  test("inspect while a dialog is open answers with the dialog error, and Enter still works", async () => {
    const tab = await open("ses_dlginspect", "dialog")
    const ref = refOf(await read("ses_dlginspect", tab.tabId), /button "Delete"/)
    const opened = await call<Action>("ses_dlginspect", "click", { tabId: tab.tabId, ref })
    expect(opened.dialog?.type).toBe("confirm")
    for (const params of [{ tabId: tab.tabId }, { tabId: tab.tabId, ref }, { tabId: tab.tabId, x: 50, y: 50 }]) {
      const started = performance.now()
      await expect(call("ses_dlginspect", "inspect", params)).rejects.toThrow(/confirm dialog is open: "Delete everything\?"/)
      expect(performance.now() - started).toBeLessThan(2000)
    }
    expect((await call<Action>("ses_dlginspect", "key", { tabId: tab.tabId, keys: "Enter" })).text).toContain('text "confirmed"')
  }, 60_000)

  test("a confirm() comes back in the click result and Enter accepts it", async () => {
    const tab = await open("ses_dialog", "dialog")
    const ref = refOf(await read("ses_dialog", tab.tabId), /button "Delete"/)
    const started = performance.now()
    const clicked = await call<Action>("ses_dialog", "click", { tabId: tab.tabId, ref })
    expect(performance.now() - started).toBeLessThan(5000)
    expect(clicked.dialog).toEqual({ type: "confirm", message: "Delete everything?" })
    // while it is open, other actions answer plainly instead of hanging
    await expect(call("ses_dialog", "click", { tabId: tab.tabId, ref })).rejects.toThrow(/dialog is open/i)
    const answered = await call<Action>("ses_dialog", "key", { tabId: tab.tabId, keys: "Enter" })
    expect(answered.text).toContain('text "confirmed"')
  }, 60_000)

  test("Escape dismisses a confirm, and an alert is closed with Enter", async () => {
    const tab = await open("ses_dialog2", "dialog")
    let text = await read("ses_dialog2", tab.tabId)
    const del = await call<Action>("ses_dialog2", "click", { tabId: tab.tabId, ref: refOf(text, /button "Delete"/) })
    expect(del.dialog?.type).toBe("confirm")
    expect((await call<Action>("ses_dialog2", "key", { tabId: tab.tabId, keys: "Escape" })).text).toContain('text "cancelled"')
    text = await read("ses_dialog2", tab.tabId)
    const save = await call<Action>("ses_dialog2", "click", { tabId: tab.tabId, ref: refOf(text, /button "Save"/) })
    expect(save.dialog).toEqual({ type: "alert", message: "Saved" })
    expect((await call<Action>("ses_dialog2", "key", { tabId: tab.tabId, keys: "Enter" })).text).toContain('text "alerted"')
  }, 60_000)

  test("a click that opens a file picker is not answered by Praex", async () => {
    const tab = await open("ses_chooser", "chooser")
    const ref = refOf(await read("ses_chooser", tab.tabId), /button "Attach file"/)
    const result = await call<Action>("ses_chooser", "click", { tabId: tab.tabId, ref })
    expect(result.text).toContain("A file picker opened. Ask the user to choose the file.")
  }, 60_000)

  test("keys: Control+A selects and Backspace deletes, Tab moves focus", async () => {
    const tab = await open("ses_keys", "fields")
    const text = await read("ses_keys", tab.tabId)
    await call("ses_keys", "type", { tabId: tab.tabId, ref: refOf(text, /textbox "Full name"/), text: "abc" })
    await call("ses_keys", "key", { tabId: tab.tabId, keys: "Control+A" })
    await call("ses_keys", "key", { tabId: tab.tabId, keys: "Backspace" })
    expect(await pageEval(tab.tabId, "document.getElementById('name').value")).toBe("")
    await call("ses_keys", "key", { tabId: tab.tabId, keys: "Tab" })
    expect(await pageEval(tab.tabId, "document.activeElement.id")).toBe("notes")
    await call("ses_keys", "key", { tabId: tab.tabId, keys: "Shift+Tab" })
    expect(await pageEval(tab.tabId, "document.activeElement.id")).toBe("name")
  }, 60_000)

  test("a ref from before a navigation is stale", async () => {
    const tab = await open("ses_stale", "trusted")
    const ref = refOf(await read("ses_stale", tab.tabId), /button "Press me"/)
    await call("ses_stale", "navigate", { tabId: tab.tabId, url: new URL("fields", browser.site.a).href })
    await expect(call("ses_stale", "click", { tabId: tab.tabId, ref })).rejects.toMatchObject({ code: "stale_ref" })
    await expect(call("ses_stale", "type", { tabId: tab.tabId, ref, text: "x" })).rejects.toMatchObject({ code: "stale_ref" })
    await expect(call("ses_stale", "click", { tabId: tab.tabId, ref: "e999999" })).rejects.toMatchObject({ code: "stale_ref" })
  }, 60_000)

  test("after the tab loads another page, an old ref answers stale_ref even when the new page has an element with the same node id", async () => {
    const other = `http://www.embed.test:${browser.site.b.port}`
    await call("ses_twin", "origins.allow", { origin: other })
    const tab = await open("ses_twin", "trusted")
    // Another site gets a new renderer, and so does the way back: each new renderer numbers its nodes from the start.
    await call("ses_twin", "navigate", { tabId: tab.tabId, url: `${other}/trusted` })
    const old = refOf(await read("ses_twin", tab.tabId), /button "Press me"/)
    await call("ses_twin", "navigate", { tabId: tab.tabId, url: new URL("trusted", browser.site.a).href })
    const fresh = await read("ses_twin", tab.tabId)
    expect(fresh).toContain('button "Press me"')
    expect([...fresh.matchAll(/\[(e[\d-]+)\]/g)].map((m) => m[1])).not.toContain(old)
    await expect(call("ses_twin", "click", { tabId: tab.tabId, ref: old })).rejects.toMatchObject({ code: "stale_ref" })
    expect(await pageEval(tab.tabId, "document.getElementById('log').textContent")).toBe("idle")
  }, 60_000)

  test("a ref taken before a DOM insertion still clicks its own element, with or without the follow-up read", async () => {
    const tab = await open("ses_refs", "refs")
    const text = await read("ses_refs", tab.tabId)
    const target = refOf(text, /button "Target"/)
    const add = refOf(text, /button "Add"/)
    const log = () => pageEval(tab.tabId, "document.getElementById('log').textContent")
    // no follow-up read: the ref map is not touched
    await call("ses_refs", "click", { tabId: tab.tabId, ref: add, snapshot: false })
    expect((await call<Inspect>("ses_refs", "inspect", { tabId: tab.tabId, ref: target })).name).toBe("Target")
    await call("ses_refs", "click", { tabId: tab.tabId, ref: target, snapshot: false })
    expect(await log()).toBe("target")
    // with the follow-up read (a new button went in before Target again), the old ref still means Target
    const after = await call<Action>("ses_refs", "click", { tabId: tab.tabId, ref: add })
    expect(after.text).toContain(`button "Target" [${target}]`)
    await call("ses_refs", "click", { tabId: tab.tabId, ref: target })
    expect(await log()).toBe("target")
  }, 60_000)

  test("a click with snapshot false returns no page text", async () => {
    const tab = await open("ses_quiet", "trusted")
    const ref = refOf(await read("ses_quiet", tab.tabId), /button "Press me"/)
    const result = await call<Action>("ses_quiet", "click", { tabId: tab.tabId, ref, snapshot: false })
    expect(result.text ?? "").toBe("")
    expect(await pageEval(tab.tabId, "document.getElementById('log').textContent")).toBe("isTrusted:true")
  }, 60_000)

  test("a ref whose element was removed answers stale_ref and clicks nothing", async () => {
    const tab = await open("ses_gone_ref", "refs")
    const text = await read("ses_gone_ref", tab.tabId)
    const gone = refOf(text, /button "Gone"/)
    await call("ses_gone_ref", "click", { tabId: tab.tabId, ref: refOf(text, /button "Remove"/), snapshot: false })
    await expect(call("ses_gone_ref", "click", { tabId: tab.tabId, ref: gone })).rejects.toMatchObject({ code: "stale_ref" })
    await expect(call("ses_gone_ref", "inspect", { tabId: tab.tabId, ref: gone })).rejects.toMatchObject({ code: "stale_ref" })
    expect(await pageEval(tab.tabId, "document.getElementById('log').textContent")).toBe("idle")
  }, 60_000)

  test("a click by ref on a covered element is refused and reaches nothing; an uncovered one clicks", async () => {
    const tab = await open("ses_cover", "covered")
    const text = await read("ses_cover", tab.tabId)
    const log = () => pageEval(tab.tabId, "document.getElementById('log').textContent")
    for (const name of ["Next", "Hover"]) {
      const error = (await call("ses_cover", "click", { tabId: tab.tabId, ref: refOf(text, new RegExp(`button "${name}"`)) }).catch((e) => e)) as {
        code?: string
        message?: string
      }
      expect(error.message).toBe("Another element covers it. Read the page again.")
      expect(await log()).toBe("idle")
    }
    // Free sits far down the page: the click scrolls first, and the check after the pointer moves must look at the same point
    await call("ses_cover", "click", { tabId: tab.tabId, ref: refOf(text, /button "Free"/) })
    expect(await log()).toBe("free clicked")
    expect(await pageEval(tab.tabId, "scrollY > 0")).toBe(true)
  }, 60_000)

  test("closing the tab while a click waits for the page to settle answers tab_closed within 2 s", async () => {
    const tab = await open("ses_gone", "gotoslow")
    const ref = refOf(await read("ses_gone", tab.tabId), /button "Open report"/)
    const pending = call<Action>("ses_gone", "click", { tabId: tab.tabId, ref })
    const outcome = pending.then(
      () => "resolved",
      (error: { code?: string }) => ({ code: error.code, at: performance.now() }),
    )
    await new Promise((r) => setTimeout(r, 1500)) // the click has landed and the slow page is loading
    const closedAt = performance.now()
    await browser.evalInWorker(`chrome.tabs.remove(${tab.tabId}).then(() => true)`)
    const result = (await outcome) as { code: string; at: number }
    expect(result.code).toBe("tab_closed")
    expect(result.at - closedAt).toBeLessThan(2000)
  }, 60_000)
})
