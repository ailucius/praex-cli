import { beforeEach, describe, expect, test } from "bun:test"

const store: Record<string, unknown> = {}
/** chrome.storage.local: survives a browser restart, unlike session storage. */
const local: Record<string, unknown> = {}
const area = (data: Record<string, unknown>) => ({
  get: async (keys: string | string[]) => Object.fromEntries([keys].flat().map((key) => [key, data[key]])),
  set: async (values: Record<string, unknown>) => void Object.assign(data, values),
})
;(globalThis as any).chrome = { storage: { session: area(store), local: area(local) } }

const { dropTitle, loadState, saveTitle, session, sessions, setStopped, state } = await import("../src/state")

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
