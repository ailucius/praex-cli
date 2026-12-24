import { afterEach, expect, mock, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect } from "effect"
import { Global } from "@opencode-ai/core/global"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"

setDefaultTimeout(40_000)

const model = { id: "free-id", name: "Velox", providerID: "praex-cloud", capabilities: {}, limit: {}, cost: {} }
const praex = { id: "praex-cloud", name: "Praex", options: { signedIn: true }, models: { "free-id": model } }
const session = {
  id: "ses_edit",
  title: "Edit",
  slug: "edit",
  projectID: "project",
  directory,
  version: "0.0.0-test",
  time: { created: 0, updated: 0 },
}
const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

/** The question about an edit (or a command) of `lines` lines, in a window of `height` rows, after some keys. */
async function question(height: number, lines: number, kind: "edit" | "bash" = "edit", keys: string[] = []) {
  const state = await mkdtemp(path.join(os.tmpdir(), "praex-approval-"))
  folders.push(state)
  const setup = await createTestRenderer({ width: 110, height, useThread: false })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const added = Array.from({ length: lines }, (_, i) => `+new line ${i + 1} of the edit`)
  const diff = ["--- calc.py", "+++ calc.py", `@@ -1,2 +1,${lines + 2} @@`, " before", ...added, " after", ""].join(
    "\n",
  )
  const request = {
    id: "per_edit",
    sessionID: session.id,
    permission: kind,
    patterns: ["calc.py"],
    always: ["*"],
    metadata: kind === "edit" ? { filepath: "calc.py", diff } : {},
    tool: { messageID: "msg_1", callID: "call_1" },
  }
  const input = { description: "Run it", command: added.map((line) => line.slice(1)).join("\n") }
  const ids = { sessionID: session.id, messageID: "msg_1" }
  const message = {
    info: {
      id: "msg_1",
      sessionID: session.id,
      role: "assistant",
      time: { created: 1 },
      agent: "build",
      mode: "build",
      modelID: "free-id",
      providerID: "praex-cloud",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [
      {
        ...ids,
        id: "prt_1",
        type: "tool",
        tool: kind,
        callID: "call_1",
        state: { status: "running", input: kind === "bash" ? input : {}, time: { start: 1 } },
      },
    ],
  }
  const calls = createFetch((url) => {
    if (url.pathname === "/agent") return json([{ name: "build", mode: "primary", permission: [], options: {} }])
    if (url.pathname === "/config/providers") return json({ providers: [praex], default: { "praex-cloud": "free-id" } })
    if (url.pathname === "/session") return json([session])
    if (url.pathname === `/session/${session.id}`) return json(session)
    if (url.pathname === `/session/${session.id}/message`) return json([message])
    if (url.pathname.startsWith(`/session/${session.id}/`)) return json([])
    return undefined
  })
  const events = createEventSource()
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      url: "http://test",
      directory,
      config: createTuiResolvedConfig({ plugin_enabled: {} }),
      fetch: calls.fetch,
      events: events.source,
      args: { sessionID: session.id },
      pluginHost: {
        async start(input) {
          input.runtime.setupSlots(input.api)
        },
        async dispose() {},
      },
    }).pipe(Effect.provide(Global.layerWith({ state }))),
  )
  try {
    let frame = ""
    let asked = false
    const end = Date.now() + 8000
    while (Date.now() < end) {
      await setup.renderOnce()
      frame = setup.captureCharFrame()
      if (!asked && frame.includes("manual approvals")) {
        events.emit({ directory, payload: { id: "evt_1", type: "permission.asked", properties: request } } as never)
        asked = true
      }
      if (frame.includes("Allow once") && frame.includes("new line 1 ")) break
      await Bun.sleep(20)
    }
    for (const key of ["", ...keys]) {
      if (key) setup.mockInput.pressKey(key as never)
      await Bun.sleep(80)
      await setup.renderOnce()
      await setup.renderOnce()
    }
    frame = setup.captureCharFrame()
    process.emit("SIGHUP")
    await task
    const rows = frame.split("\n")
    return {
      frame,
      shown: rows.filter((row) => /┃.*new line \d+ of the edit/.test(row)).length,
      box: rows.filter((row) => row.includes("┃")).length,
    }
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
}

test("an edit that fits the window is shown whole in the question about it", async () => {
  const result = await question(44, 20)
  expect(result.shown).toBe(20)
  expect(result.frame).toContain("after")
  expect(result.frame).toContain("Allow once")
})

test("a small edit keeps the question small", async () => {
  const small = await question(44, 1)
  expect(small.shown).toBe(1)
  expect(small.box).toBeLessThanOrEqual(15)
})

test("a large edit leaves the answers and some of the talk on the screen", async () => {
  const result = await question(30, 200)
  expect(result.frame).toContain("Allow once")
  expect(result.frame).toContain("enter confirm")
  expect(result.box).toBeLessThanOrEqual(26)
  expect(result.shown).toBeGreaterThan(10)
})

test("a long command is shown whole when the window has the room", async () => {
  const result = await question(44, 20, "bash")
  expect(result.shown).toBe(20)
  expect(result.frame).not.toContain("more line")
})

test("a command that does not fit says how much is hidden, and the keys reach its end", async () => {
  const top = await question(30, 60, "bash")
  expect(top.frame).toContain(`${60 - top.shown} more lines`)
  expect(top.frame).not.toContain("new line 60 ")
  const end = await question(30, 60, "bash", ["END"])
  expect(end.frame).toContain("new line 60 ")
  expect(end.frame).not.toContain("more line")
  const down = await question(30, 60, "bash", ["ARROW_DOWN", "ARROW_DOWN"])
  expect(down.frame).toContain(`${58 - top.shown} more lines`)
  expect(down.frame).not.toContain("new line 2 ")
})
