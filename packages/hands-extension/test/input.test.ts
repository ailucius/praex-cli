import { beforeEach, describe, expect, test } from "bun:test"
import { MOVED_AFTER } from "../../opencode/src/hands/errors"

/** Every debugger command the code under test sent, in order, with its parameters. */
const calls: { method: string; params: any }[] = []
const sent = () => calls.map((c) => c.method)
/** Input that reached the page. */
const inputs = () => calls.filter((c) => c.method === "DOM.focus" || c.method.startsWith("Input."))
/** Per test: answers to debugger commands. Anything not here gets the default answer. */
let replies: Record<string, (params: any) => unknown> = {}
/** The address chrome.tabs.get reports. One that throws stands for a tab that is gone. */
let tabUrl: () => string = () => "https://a.test/page"
/** What chrome.debugger.getTargets lists: frames in other processes are targets of their own. */
let targets: { id: string; type: string; url: string }[] = []

const A = "https://a.test"
const FIELD = { tag: "input", type: "text", connected: true, origin: A, editable: true }
const defaults: Record<string, (params: any) => unknown> = {
  "DOM.resolveNode": () => ({ object: { objectId: "node-1" } }),
  "Runtime.callFunctionOn": () => ({ result: { value: FIELD } }),
  "Runtime.evaluate": () => ({ result: {} }),
  "Accessibility.getFullAXTree": () => ({ nodes: [] }),
  "Accessibility.getPartialAXTree": () => ({ nodes: [] }),
  "Page.getFrameTree": () => ({ frameTree: { frame: { id: "main", url: `${A}/page` } } }),
  "Page.getLayoutMetrics": () => ({ cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 100, clientHeight: 100 } }),
  "DOM.getNodeForLocation": () => ({ backendNodeId: 5, frameId: "main" }),
  "Page.captureScreenshot": () => ({ data: "cG5n" }),
}
const area = () => ({ get: async () => ({}), set: async () => {} })
;(globalThis as any).chrome = {
  storage: { session: area(), local: area() },
  debugger: {
    attach: async () => {},
    getTargets: async () => targets,
    sendCommand: async (_target: unknown, method: string, params?: any) => {
      calls.push({ method, params })
      return (replies[method] ?? defaults[method])?.(params) ?? {}
    },
  },
  tabs: { get: async (id: number) => ({ id, url: tabUrl(), status: "complete" }) },
}

const input = await import("../src/input")
const navigation = await import("../src/navigation")
const state = await import("../src/state")
const tabs = await import("../src/tabs")

const TAB = 7
/** A new main-frame document, as the page events report it (the worker hands each event to both modules). */
const commit = (url: string) => {
  const params = { frame: { id: "main", url } }
  input.onEvent(TAB, "Page.frameNavigated", params)
  navigation.onEvent(TAB, "Page.frameNavigated", params)
}
/** Away to site b and back to a: a restore from the back-forward cache, then an ordinary navigation back to a. */
const awayAndBack = () => {
  commit("https://b.test/secret")
  commit(`${A}/page`)
}
/** A dialog opens in the document at `url` (the top page or a frame); the event names that frame's address. */
const dialogOpens = (message: string, url?: string) =>
  input.onEvent(TAB, "Page.javascriptDialogOpening", { type: "alert", message, ...(url === undefined ? {} : { url }) })
/** Lets an action that a dialog ended early finish its own work, so it does not run into the next test. */
const drain = () => new Promise((r) => setTimeout(r, 400))

/** A session that owns the tab, which shows site a. */
async function onA(id: string) {
  const s = state.session(id)
  s.tabs.add(TAB)
  commit(`${A}/page`)
  await tabs.attach(TAB)
  return s
}
const req = (session: string, method: string, params: Record<string, unknown> = {}) =>
  ({ id: 1, session, method, params: { tabId: TAB, origin: A, ...params } }) as any
const refFor = (s: ReturnType<typeof state.session>) => {
  const ref = `e${state.pageOf(TAB)}-21`
  state.keepRefs(s, TAB, new Map([[ref, 21]]), state.pageOf(TAB))
  return ref
}

beforeEach(() => {
  calls.length = 0
  replies = {}
  targets = []
  tabUrl = () => "https://a.test/page"
  state.sessions.clear()
  input.onEvent(TAB, "Page.javascriptDialogClosed", {})
})

describe("input right before it is sent", () => {
  test("a ref resolved, then a new document of the same site committed before the input: stale_ref, and nothing is typed", async () => {
    const s = await onA("ses_doc")
    const ref = refFor(s)
    // The page reloads into a new renderer while the node is being resolved: same site, a new document.
    replies["DOM.resolveNode"] = () => {
      commit(`${A}/page`)
      return { object: { objectId: "node-1" } }
    }
    await expect(input.type(req("ses_doc", "type", { ref, text: "x" }))).rejects.toMatchObject({ code: "stale_ref" })
    expect(sent().filter((m) => m === "DOM.focus" || m.startsWith("Input."))).toEqual([])
  })

  test("key: a focused element in a document of another site than the one asked about gets no keys", async () => {
    await onA("ses_keysite")
    replies["Runtime.evaluate"] = (p) => ({ result: String(p?.expression).includes("activeElement") ? { objectId: "focus-1" } : {} })
    replies["Runtime.callFunctionOn"] = () => ({ result: { value: { ...FIELD, origin: "https://b.test" } } })
    await expect(input.key(req("ses_keysite", "key", { keys: "a" }))).rejects.toMatchObject({ code: "site_changed" })
    expect(inputs()).toEqual([])
  })

  test("type: a ref in a document of another site than the one asked about gets no focus and no text", async () => {
    const s = await onA("ses_typesite")
    const ref = refFor(s)
    replies["Runtime.callFunctionOn"] = () => ({ result: { value: { ...FIELD, origin: "https://b.test" } } })
    await expect(input.type(req("ses_typesite", "type", { ref, text: "x" }))).rejects.toMatchObject({ code: "site_changed" })
    expect(inputs()).toEqual([])
  })

  test("double click: the frame under the point moved to another site after the first click, so the second press is not sent", async () => {
    await onA("ses_double")
    // The point is on a frame from site f, out of process: only its own debug target knows where it is.
    replies["Runtime.callFunctionOn"] = () => ({
      result: { value: { tag: "iframe", connected: true, origin: A, editable: false, inspectable: false, owner: true, frameUrl: "https://f.test/embed" } },
    })
    replies["DOM.describeNode"] = () => ({ node: { frameId: "F1" } })
    targets = [{ id: "F1", type: "other", url: "https://f.test/embed" }]
    // The first click sends the frame to site g.
    replies["Input.dispatchMouseEvent"] = (p) => {
      if (p.type === "mouseReleased" && p.clickCount === 1) targets = [{ id: "F1", type: "other", url: "https://g.test/" }]
      return {}
    }
    const click = input.click(req("ses_double", "click", { x: 50, y: 50, double: true, frameOrigin: "https://f.test" }))
    await expect(click).rejects.toMatchObject({ code: "site_changed" })
    expect(inputs().filter((c) => c.params.type === "mousePressed").map((c) => c.params.clickCount)).toEqual([1])
  })
})

describe("what a call collected while the tab's page changed is not returned", () => {
  test("read: the tab went to site b and came back to a while the text was collected", async () => {
    await onA("ses_read")
    replies["Accessibility.getFullAXTree"] = () => {
      awayAndBack()
      return { nodes: [] }
    }
    await expect(tabs.read(req("ses_read", "read"))).rejects.toMatchObject({ code: "site_changed" })
  })

  test("screenshot: the tab went to site b and came back to a while the picture was taken", async () => {
    await onA("ses_shot")
    replies["Page.captureScreenshot"] = () => {
      awayAndBack()
      return { data: "cG5n" }
    }
    await expect(tabs.screenshot(req("ses_shot", "screenshot"))).rejects.toMatchObject({ code: "site_changed" })
  })

  test("inspect: the tab went to site b and came back to a while the element's facts were collected", async () => {
    await onA("ses_inspect")
    replies["Runtime.callFunctionOn"] = () => {
      awayAndBack()
      return { result: { value: FIELD } }
    }
    await expect(input.inspect(req("ses_inspect", "inspect", { x: 50, y: 50 }))).rejects.toMatchObject({ code: "site_changed" })
  })

  test("an action's follow-up text: the tab went to site b and came back to a while it was collected", async () => {
    await onA("ses_follow")
    replies["Accessibility.getFullAXTree"] = () => {
      awayAndBack()
      return { nodes: [] }
    }
    expect(await input.key(req("ses_follow", "key", { keys: "a" }))).toEqual({ text: MOVED_AFTER })
  })

  test("an action's dialog: opened by a page of site b, which nobody approved", async () => {
    await onA("ses_dlgb")
    replies["Input.dispatchKeyEvent"] = () => {
      commit("https://b.test/secret")
      dialogOpens("Secret from b", "https://b.test/secret")
      return {}
    }
    const result = await input.key(req("ses_dlgb", "key", { keys: "a" }))
    expect(result).toEqual({ text: MOVED_AFTER })
    await drain()
  })

  test("an action's dialog: opened by a page of site b, and the tab is back on a by the time it is checked", async () => {
    await onA("ses_dlgback")
    replies["Input.dispatchKeyEvent"] = () => {
      commit("https://b.test/secret")
      dialogOpens("Secret from b", "https://b.test/secret")
      commit(`${A}/page`)
      return {}
    }
    const result = await input.key(req("ses_dlgback", "key", { keys: "a" }))
    expect(result).toEqual({ text: MOVED_AFTER })
    await drain()
  })

  test("inspect's error: a dialog opened by a page of site b while the facts were collected does not come back", async () => {
    await onA("ses_inspdlg")
    replies["Runtime.callFunctionOn"] = () => {
      commit("https://b.test/secret")
      dialogOpens("Secret from b", "https://b.test/secret")
      return new Promise(() => {}) // the page is blocked by the dialog
    }
    const error = (await input.inspect(req("ses_inspdlg", "inspect", { x: 50, y: 50 })).catch((e) => e)) as Error & { code?: string }
    expect(error.code).toBe("site_changed")
    expect(error.message).not.toContain("Secret")
  })

  test("inspect's error: when the check itself fails, the dialog's message does not come back", async () => {
    await onA("ses_inspfail")
    dialogOpens("Secret on the page", `${A}/page`)
    tabUrl = () => {
      throw new Error("No tab with id: 7.")
    }
    const error = (await input.inspect(req("ses_inspfail", "inspect", { x: 50, y: 50 })).catch((e) => e)) as Error & { code?: string }
    expect(error.message).not.toContain("Secret")
    expect(error.code).toBe("tab_closed")
  })

  test("a click into a frame neither the tab's frame tree nor the browser's target list has is refused", async () => {
    await onA("ses_unknown")
    replies["Runtime.callFunctionOn"] = () => ({
      result: { value: { tag: "iframe", connected: true, origin: A, editable: false, inspectable: false, owner: true, frameUrl: "https://f.test/embed" } },
    })
    replies["DOM.describeNode"] = () => ({ node: { frameId: "F9" } })
    // its src names site f, which the question asked about; where the frame is now is unknown
    const click = input.click(req("ses_unknown", "click", { x: 50, y: 50, frameOrigin: "https://f.test" }))
    await expect(click).rejects.toMatchObject({ code: "site_changed" })
    expect(inputs()).toEqual([])
  })
})

describe("dialogs opened by an embedded frame", () => {
  type Failure = Error & { code?: string }
  /** The key press makes a dialog open in the document at `url`. */
  const keyOpensDialog = (message: string, url?: string) => {
    replies["Input.dispatchKeyEvent"] = () => {
      dialogOpens(message, url)
      return {}
    }
  }
  /** Every way the dialog could reach the agent while it is open: none carries its text, and none answers it. */
  async function hidden(session: string) {
    calls.length = 0
    for (const keys of ["Enter", "Escape", "a"]) {
      const error = (await input.key(req(session, "key", { keys })).catch((e) => e)) as Failure
      expect(error.code).toBe("site_changed")
      expect(error.message).not.toContain("Secret")
    }
    for (const call of [input.inspect(req(session, "inspect", { x: 50, y: 50 })), input.click(req(session, "click", { x: 50, y: 50 }))]) {
      const error = (await call.catch((e) => e)) as Failure
      expect(error.code).toBe("site_changed")
      expect(error.message).not.toContain("Secret")
    }
    expect(sent()).not.toContain("Page.handleJavaScriptDialog")
    expect(inputs()).toEqual([])
  }

  test("from a frame of a site nobody approved: its message is not returned, and the key tool does not answer it", async () => {
    await onA("ses_fdlg")
    keyOpensDialog("Secret from g", "https://g.test/widget")
    const result = await input.key(req("ses_fdlg", "key", { keys: "a" }))
    expect(JSON.stringify(result)).not.toContain("Secret")
    expect(result).toEqual({ text: MOVED_AFTER })
    await drain()
    await hidden("ses_fdlg")
  })

  test("with no address in the event: treated as another site's", async () => {
    await onA("ses_nourl")
    keyOpensDialog("Secret from nowhere")
    const result = await input.key(req("ses_nourl", "key", { keys: "a" }))
    expect(JSON.stringify(result)).not.toContain("Secret")
    expect(result).toEqual({ text: MOVED_AFTER })
    await drain()
    await hidden("ses_nourl")
  })

  test("the top page's own dialog still comes back, and Enter answers it", async () => {
    await onA("ses_owndlg")
    keyOpensDialog("Saved", `${A}/page`)
    expect(await input.key(req("ses_owndlg", "key", { keys: "a" }))).toEqual({ dialog: { type: "alert", message: "Saved" } })
    await drain()
    replies["Page.handleJavaScriptDialog"] = () => {
      input.onEvent(TAB, "Page.javascriptDialogClosed", {})
      return {}
    }
    await input.key(req("ses_owndlg", "key", { keys: "Enter" }))
    expect(sent()).toContain("Page.handleJavaScriptDialog")
  })

  test("a frame of a site this session approved: its dialog comes back, as an action's follow-up text would", async () => {
    const s = await onA("ses_okdlg")
    s.origins.add("https://g.test")
    keyOpensDialog("Hello from g", "https://g.test/widget")
    expect(await input.key(req("ses_okdlg", "key", { keys: "a" }))).toEqual({ dialog: { type: "alert", message: "Hello from g" } })
    await drain()
  })
})
