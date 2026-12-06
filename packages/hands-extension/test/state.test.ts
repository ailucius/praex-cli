import { beforeEach, describe, expect, test } from "bun:test"

const store: Record<string, unknown> = {}
;(globalThis as any).chrome = {
  storage: {
    session: {
      get: async (keys: string | string[]) => Object.fromEntries([keys].flat().map((key) => [key, store[key]])),
      set: async (values: Record<string, unknown>) => void Object.assign(store, values),
    },
  },
}

const { dropTitle, loadState, saveTitle, session, sessions } = await import("../src/state")

beforeEach(() => {
  sessions.clear()
  for (const key of Object.keys(store)) delete store[key]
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
