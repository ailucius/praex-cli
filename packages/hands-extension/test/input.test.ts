import { beforeEach, describe, expect, test } from "bun:test"

/** Every debugger command the code under test sent, in order. */
const sent: string[] = []
/** Runs when the page side resolves a node: the test commits a new document there. */
let onResolve = () => {}
const area = () => ({ get: async () => ({}), set: async () => {} })
;(globalThis as any).chrome = {
  storage: { session: area(), local: area() },
  debugger: {
    attach: async () => {},
    sendCommand: async (_target: unknown, method: string) => {
      sent.push(method)
      if (method === "DOM.resolveNode") {
        onResolve()
        return { object: { objectId: "node-1" } }
      }
      if (method === "Runtime.callFunctionOn")
        return { result: { value: { tag: "input", type: "text", connected: true, origin: "https://a.test", editable: true } } }
      return {}
    },
  },
  tabs: { get: async (id: number) => ({ id, url: "https://a.test/page", status: "complete" }) },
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

beforeEach(() => {
  sent.length = 0
  onResolve = () => {}
  state.sessions.clear()
})

describe("input right before it is sent", () => {
  test("a ref resolved, then a new document of the same site committed before the input: stale_ref, and nothing is typed", async () => {
    const s = state.session("ses_doc")
    s.tabs.add(TAB)
    commit("https://a.test/page")
    await tabs.attach(TAB)
    const ref = `e${state.pageOf(TAB)}-21`
    state.keepRefs(s, TAB, new Map([[ref, 21]]), state.pageOf(TAB))
    // The page reloads into a new renderer while the node is being resolved: same site, a new document.
    onResolve = () => commit("https://a.test/page")
    const req = { id: 1, session: "ses_doc", method: "type" as const, params: { tabId: TAB, origin: "https://a.test", ref, text: "x" } }
    await expect(input.type(req)).rejects.toMatchObject({ code: "stale_ref" })
    expect(sent.filter((m) => m === "DOM.focus" || m.startsWith("Input."))).toEqual([])
  })
})
