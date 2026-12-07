import { beforeEach, describe, expect, test } from "bun:test"

// The worker modules call chrome.* only inside functions, so a stub is enough to drive them as plain modules.
const store: Record<string, unknown> = {}
const detached: number[] = []
const area = {
  get: async (keys: string | string[]) => Object.fromEntries([keys].flat().map((key) => [key, store[key]])),
  set: async (values: Record<string, unknown>) => void Object.assign(store, values),
}
;(globalThis as any).chrome = {
  storage: { session: area, local: area },
  debugger: { detach: async ({ tabId }: { tabId: number }) => void detached.push(tabId) },
}

const control = await import("../src/control")
const { sessions, state } = await import("../src/state")

const events: string[] = []
control.install((event) => void events.push(event))

beforeEach(async () => {
  await control.resume()
  events.length = 0
  detached.length = 0
  sessions.clear()
})

describe("onDebuggerDetach", () => {
  test("the user cancelling the debugging bar stops browser control and detaches the session's tabs", async () => {
    sessions.set("ses_a", { touched: 0, tabs: new Set([11]), origins: new Set(), refs: new Map(), shared: new Set() })
    await control.onDebuggerDetach("canceled_by_user")
    expect(state.stopped).toBe(true)
    expect(store.stopped).toBe(true)
    expect(events).toEqual(["stopped"])
    expect(detached).toEqual([11])
  })

  test("any other reason leaves browser control on", async () => {
    for (const reason of ["target_closed", "replaced_with_devtools", "unknown"]) await control.onDebuggerDetach(reason)
    expect(state.stopped).toBe(false)
    expect(events).toEqual([])
  })
})
