import { beforeEach, describe, expect, test } from "bun:test"

const store: Record<string, unknown> = {}
/** chrome.storage.local: survives a browser restart, unlike session storage. */
const local: Record<string, unknown> = {}
const area = (data: Record<string, unknown>) => ({
  get: async (keys: string | string[]) => Object.fromEntries([keys].flat().map((key) => [key, data[key]])),
  set: async (values: Record<string, unknown>) => void Object.assign(data, values),
})
;(globalThis as any).chrome = { storage: { session: area(store), local: area(local) } }

const { dropTitle, keepRefs, loadState, newPage, pageOf, refNode, saveTitle, session, sessions, setStopped, state } = await import("../src/state")

beforeEach(() => {
  sessions.clear()
  state.stopped = false
  for (const key of Object.keys(store)) delete store[key]
  for (const key of Object.keys(local)) delete local[key]
})

describe("stop", () => {
  test("stop is kept in local storage, so it survives a browser restart", async () => {
    await setStopped(true)
    expect(local.stopped).toBe(true)
    expect(store.stopped).toBeUndefined()
    // the browser restarted: memory and session storage are gone, local storage is not
    state.stopped = false
    for (const key of Object.keys(store)) delete store[key]
    await loadState()
    expect(state.stopped).toBe(true)
    await setStopped(false)
    await loadState()
    expect(state.stopped).toBe(false)
  })

  test("titles stay in session storage", async () => {
    await saveTitle("ses_a", "One")
    expect(store.titles).toEqual({ ses_a: "One" })
    expect(local.titles).toBeUndefined()
  })
})

describe("session titles", () => {
  test("a title is kept in session storage and comes back after the worker restarts", async () => {
    await saveTitle("ses_a", "Fix the login redirect")
    await saveTitle("ses_b", "Ćevapi research")
    sessions.clear() // the worker restarted: memory is gone, storage is not
    await loadState()
    expect(session("ses_a").title).toBe("Fix the login redirect")
    expect(session("ses_b").title).toBe("Ćevapi research")
  })

  test("a released session's title is not restored", async () => {
    await saveTitle("ses_a", "One")
    await saveTitle("ses_b", "Two")
    await dropTitle("ses_a")
    sessions.clear()
    await loadState()
    expect([...sessions.keys()]).toEqual(["ses_b"])
  })
})

describe("refs and the tab's document number", () => {
  test("a new document gets the next number, and a ref of an earlier number never resolves, even for the same node id", () => {
    const s = session("ses_refs")
    s.tabs.add(9)
    const doc = pageOf(9)
    keepRefs(s, 9, new Map([[`e${doc}-5`, 5]]), doc)
    expect(refNode(s, 9, `e${doc}-5`)).toBe(5)
    newPage(9)
    expect(pageOf(9)).toBe(doc + 1)
    expect(refNode(s, 9, `e${doc}-5`)).toBeUndefined()
    // the next document hands out node 5 again: only its own ref string finds it
    keepRefs(s, 9, new Map([[`e${doc + 1}-5`, 5]]), doc + 1)
    expect(refNode(s, 9, `e${doc}-5`)).toBeUndefined()
    expect(refNode(s, 9, `e${doc + 1}-5`)).toBe(5)
  })

  test("a ref whose number is not the tab's current one answers nothing without a lookup, and so does a bare node id", () => {
    const s = session("ses_lookup")
    s.tabs.add(10)
    newPage(10)
    const old = pageOf(10) - 1
    s.refs.set(10, new Map([[`e${old}-7`, 7], ["e7", 7]])) // even if the map held it, the number decides
    expect(refNode(s, 10, `e${old}-7`)).toBeUndefined()
    expect(refNode(s, 10, "e7")).toBeUndefined()
    expect(refNode(s, 10, 7)).toBeUndefined()
  })

  test("the numbers are kept in session storage, so a restarted worker does not hand out a number again", async () => {
    newPage(12)
    newPage(12)
    await Promise.resolve()
    expect((store.docs as Record<string, number>)["12"]).toBe(pageOf(12))
    // what a restarted worker finds: it goes on from there
    store.docs = { "12": pageOf(12) + 40 }
    await loadState()
    expect(pageOf(12)).toBeGreaterThanOrEqual(42)
  })
})
