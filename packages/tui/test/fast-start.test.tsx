import { afterEach, expect, mock, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect } from "effect"
import { Global } from "@opencode-ai/core/global"
import type { Args } from "../src/context/args"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"

const model = {
  id: "free-id",
  name: "Velox IV · Free",
  providerID: "praex-cloud",
  capabilities: {},
  limit: {},
  cost: {},
}
const praex = {
  id: "praex-cloud",
  name: "Praex",
  options: { signedIn: true },
  models: { "free-id": model, "other-id": { ...model, id: "other-id", name: "Other" } },
}
const session = {
  id: "ses_new",
  title: "New session",
  slug: "new",
  projectID: "project",
  directory,
  version: "0.0.0-test",
  time: { created: 0, updated: 0 },
}
// the build machines are much slower than a desktop
setDefaultTimeout(40_000)

const folders: string[] = []
let ask = false
let talks = [session]
let refuse = ""
afterEach(async () => {
  ask = false
  refuse = ""
  talks = [session]
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

/** The real app against a server that answers the start questions only after `answer()`. */
async function app(
  args: Args,
  use: (screen: Screen) => Promise<void>,
  first?: (keys: Screen["keys"]) => void,
  terminal?: { mode: "dark" | "light" | null; saved?: Record<string, unknown> },
) {
  const state = await mkdtemp(path.join(os.tmpdir(), "praex-start-"))
  folders.push(state)
  await writeFile(
    path.join(state, "model.json"),
    JSON.stringify({ recent: [{ providerID: "praex-cloud", modelID: "free-id" }], favorite: [], variant: {} }),
  )
  await writeFile(path.join(state, "kv.json"), JSON.stringify(terminal?.saved ?? {}))
  const setup = await createTestRenderer({ width: 120, height: 36, useThread: false })
  const colors = Promise.withResolvers<never>()
  if (terminal) {
    // a terminal that says whether it is dark or light, and has not said its 16 colours yet
    Object.defineProperty(setup.renderer, "themeMode", { get: () => terminal.mode })
    setup.renderer.waitForThemeMode = async () => terminal.mode
    setup.renderer.getPalette = () => colors.promise
  }
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({
    ...core,
    createCliRenderer: async () => {
      // the first moment after the terminal is taken over, long before there is a prompt
      if (first) setTimeout(() => first(setup.mockInput), 0)
      return setup.renderer
    },
  }))
  const { promise: answered, resolve: answer } = Promise.withResolvers<void>()
  const calls = createFetch(async (url) => {
    if (url.pathname === "/config/providers")
      return answered.then(() => json({ providers: [praex], default: { "praex-cloud": "free-id" } }))
    if (url.pathname === "/provider")
      return json({ all: [praex, { ...praex, id: "other", name: "Other Company" }], default: {}, connected: [] })
    if (url.pathname === "/agent")
      return answered.then(() =>
        json(["build", "plan"].map((name) => ({ name, mode: "primary", permission: [], options: {} }))),
      )
    if (url.pathname === "/config/trust")
      return json({
        root: directory,
        status: "restricted",
        decided: false,
        forced: false,
        items: ask ? [{ kind: "hook", text: "Run a hook", source: "praex.json" }] : [],
      })
    if (url.pathname === "/session") return json(talks)
    if (url.pathname === "/session/ses_new") return json(session)
    if (url.pathname.startsWith("/session/ses_new/")) return json([])
    return undefined as unknown as Response
  })
  const sent: string[] = []
  const fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const at = new URL(request.url).pathname
    sent.push(`${request.method} ${at}`)
    if (request.method === "POST") {
      const body = await request.text()
      if (refuse && at === "/session") throw new Error(refuse)
      if (at.startsWith("/session")) sent.push(body)
      return json(at === "/session" ? session : {})
    }
    return calls.fetch(request)
  }) as typeof globalThis.fetch
  const events = createEventSource()
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      url: "http://test",
      directory,
      config: createTuiResolvedConfig({ plugin_enabled: {} }),
      fetch,
      events: events.source,
      args,
      pluginHost: {
        async start(input) {
          input.runtime.setupSlots(input.api)
        },
        async dispose() {},
      },
    }).pipe(Effect.provide(Global.layerWith({ state }))),
  )
  const frame = async () => {
    await setup.renderOnce()
    return setup.captureCharFrame()
  }
  const until = async (ok: (frame: string) => boolean, ms = 15000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (ok(await frame())) return true
      await Bun.sleep(20)
    }
    return false
  }
  try {
    await use({
      frame,
      until,
      sent,
      answer,
      keys: setup.mockInput,
      noColors: () => colors.reject(new Error("timeout")),
      event: (type, properties) =>
        events.emit({
          directory: type.startsWith("installation") ? "global" : directory,
          payload: { type, properties },
        } as never),
    })
    answer()
    await Bun.sleep(100)
    process.emit("SIGHUP")
    await task
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
}
type Screen = {
  frame: () => Promise<string>
  until: (ok: (frame: string) => boolean, ms?: number) => Promise<boolean>
  sent: string[]
  answer: () => void
  /** the terminal never said its colours: the wait for them is over */
  noColors: () => void
  /** an event from the server */
  event: (type: string, properties: Record<string, unknown>) => void
  keys: Awaited<ReturnType<typeof createTestRenderer>>["mockInput"]
}
const prompts = (sent: string[]) => sent.filter((x) => x === "POST /session").length

test("the start screen is there, and takes text, before the server has answered", () =>
  app({}, async (screen) => {
    expect(await screen.until((x) => x.includes("P R A E X"))).toBe(true)
    await screen.keys.typeText("hello there")
    expect(await screen.until((x) => x.includes("hello there"))).toBe(true)
    // nothing is said about a model or a provider that is not known yet
    expect(await screen.frame()).not.toMatch(/provider/i)
    screen.answer()
    expect(await screen.until((x) => x.includes("Velox IV"))).toBe(true)
    expect(await screen.frame()).toContain("hello there")
  }))

test("the start screen does not wait for the terminal's 16 colours, which only the system theme uses", () =>
  app(
    {},
    async (screen) => {
      expect(await screen.until((x) => x.includes("P R A E X"), 5000)).toBe(true)
      screen.noColors()
    },
    undefined,
    { mode: "light" },
  ))

for (const [name, terminal] of [
  ["the system theme is chosen", { mode: "dark", saved: { theme: "system" } }],
  ["the terminal has not said whether it is dark or light", { mode: null }],
] as const)
  test(`the start screen waits for the colours when ${name}`, () =>
    app(
      {},
      async (screen) => {
        expect(await screen.until((x) => x.includes("P R A E X"), 600)).toBe(false)
        screen.noColors()
        expect(await screen.until((x) => x.includes("P R A E X"))).toBe(true)
      },
      undefined,
      terminal,
    ))

test("a message sent too early waits, then goes out once", () =>
  app({}, async (screen) => {
    await screen.until((x) => x.includes("P R A E X"))
    await screen.keys.typeText("fix the bug")
    await screen.until((x) => x.includes("fix the bug"))
    screen.keys.pressEnter()
    await Bun.sleep(150)
    expect(prompts(screen.sent)).toBe(0)
    expect(await screen.frame()).not.toMatch(/provider/i)
    expect(await screen.frame()).toContain("fix the bug")
    screen.answer()
    expect(await screen.until(() => screen.sent.some((x) => x.includes("fix the bug")))).toBe(true)
    await Bun.sleep(100)
    expect(prompts(screen.sent)).toBe(1)
  }))

test("when a session cannot be made, the screen says why and keeps the message", () =>
  app({}, async (screen) => {
    screen.answer()
    expect(await screen.until((x) => x.includes("Velox IV"))).toBe(true)
    refuse = "The engine stopped."
    await screen.keys.typeText("hello there")
    screen.keys.pressEnter()
    expect(await screen.until((x) => x.includes("The engine stopped."))).toBe(true)
    expect(await screen.frame()).toContain("hello there")
    expect(await screen.frame()).not.toContain("console")
  }))

test("a message changed after an early Enter is not sent behind the user's back", () =>
  app({}, async (screen) => {
    await screen.until((x) => x.includes("P R A E X"))
    await screen.keys.typeText("fix the bug")
    await screen.until((x) => x.includes("fix the bug"))
    screen.keys.pressEnter()
    await Bun.sleep(50)
    await screen.keys.typeText(" in the parser")
    await screen.until((x) => x.includes("in the parser"))
    screen.answer()
    await screen.until((x) => x.includes("Velox IV"))
    await Bun.sleep(150)
    expect(prompts(screen.sent)).toBe(0)
    expect(await screen.frame()).toContain("fix the bug in the parser")
  }))

test("the full provider list is not loaded at the start", () =>
  app({}, async (screen) => {
    screen.answer()
    expect(await screen.until((x) => x.includes("Velox IV"))).toBe(true)
    expect(screen.sent).toContain("GET /config/providers")
    expect(screen.sent).not.toContain("GET /provider")
  }))

test("what was typed before the prompt was there is in the prompt", () =>
  app(
    {},
    async (screen) => {
      expect(await screen.until((x) => x.includes("fix it"))).toBe(true)
      await screen.keys.typeText(" now")
      expect(await screen.until((x) => x.includes("fix it now"))).toBe(true)
      screen.answer()
      await screen.until((x) => x.includes("Velox IV"))
      expect(prompts(screen.sent)).toBe(0)
    },
    (keys) => {
      for (const key of ["f", "i", "x", " ", "u"]) keys.pressKey(key)
      keys.pressBackspace()
      for (const key of ["i", "t"]) keys.pressKey(key)
    },
  ))

// A terminal that is not taken over yet hands Enter on as a line feed.
for (const [name, enter] of [
  ["Enter", (keys: Screen["keys"]) => keys.pressEnter()],
  ["a line feed", (keys: Screen["keys"]) => keys.pressKey("\n")],
] as const)
  test(`a whole message typed before the prompt was there is sent once, with ${name}`, () =>
    app(
      {},
      async (screen) => {
        expect(await screen.until((x) => x.includes("go on"))).toBe(true)
        screen.answer()
        expect(await screen.until(() => screen.sent.some((x) => x.includes("go on")))).toBe(true)
        expect(prompts(screen.sent)).toBe(1)
      },
      (keys) => {
        for (const key of ["g", "o", " ", "o", "n"]) keys.pressKey(key)
        enter(keys)
      },
    ))

test("the question about trusting the folder waits until the user stops typing", () => {
  ask = true
  return app({}, async (screen) => {
    await screen.until((x) => x.includes("P R A E X"))
    screen.answer()
    for (let i = 0; i < 12; i++) {
      screen.keys.pressKey("a")
      await Bun.sleep(60)
      expect(await screen.frame()).not.toContain("Trust this folder?")
    }
    expect(await screen.frame()).toContain("a".repeat(12))
    expect(await screen.until((x) => x.includes("Trust this folder?"))).toBe(true)
  })
})

test("the update window waits until the user stops typing, so an Enter does not install it", () =>
  app({}, async (screen) => {
    screen.answer()
    expect(await screen.until((x) => x.includes("Velox IV"))).toBe(true)
    screen.keys.pressKey("a")
    screen.event("installation.update-available", { version: "99.0.0" })
    for (let i = 0; i < 12; i++) {
      screen.keys.pressKey("a")
      await Bun.sleep(60)
      expect(await screen.frame()).not.toContain("Update available")
    }
    expect(await screen.frame()).toContain("a".repeat(13))
    expect(await screen.until((x) => x.includes("Update available"))).toBe(true)
    expect(screen.sent).not.toContain("POST /global/upgrade")
  }))

for (const kind of ["permission", "question"] as const)
  test(`the update window does not cover an open ${kind}`, () =>
    app({}, async (screen) => {
      screen.answer()
      expect(await screen.until((x) => x.includes("Velox IV"))).toBe(true)
      const open = { id: "ask_1", sessionID: session.id }
      screen.event(
        `${kind}.asked`,
        kind === "permission"
          ? { ...open, permission: "bash", patterns: ["ls"], always: [], metadata: {} }
          : { ...open, questions: [] },
      )
      screen.event("installation.update-available", { version: "99.0.0" })
      expect(await screen.until((x) => x.includes("Update available"), 1800)).toBe(false)
      screen.event(`${kind}.replied`, { sessionID: session.id, requestID: open.id, reply: "once", answers: [] })
      expect(await screen.until((x) => x.includes("Update available"))).toBe(true)
    }))

test("the model and agent from the command line are used, also for a message sent too early", () =>
  app({ agent: "plan", model: "praex-cloud/other-id" }, async (screen) => {
    expect(await screen.until((x) => x.includes("P R A E X"))).toBe(true)
    expect(await screen.frame()).not.toContain("not found")
    await screen.keys.typeText("think")
    await screen.until((x) => x.includes("think"))
    screen.keys.pressEnter()
    await Bun.sleep(50)
    screen.answer()
    expect(await screen.until(() => prompts(screen.sent) === 1)).toBe(true)
    const body = JSON.parse(screen.sent[screen.sent.indexOf("POST /session") + 1])
    expect(body.agent).toBe("plan")
    expect(body.model.id).toBe("other-id")
  }))

test("what is typed early with --continue or --session goes to that session", async () => {
  for (const args of [{ continue: true }, { sessionID: "ses_new" }])
    await app(
      args,
      async (screen) => {
        await Bun.sleep(300)
        screen.answer()
        expect(await screen.until(() => screen.sent.some((x) => x.includes("go on")))).toBe(true)
        await Bun.sleep(100)
        expect(prompts(screen.sent)).toBe(0)
        expect(screen.sent.filter((x) => x.startsWith("POST /session/ses_new/")).length).toBe(1)
      },
      (keys) => {
        for (const key of ["g", "o", " ", "o", "n"]) keys.pressKey(key)
        keys.pressEnter()
      },
    )
})

test("with --continue and nothing to continue, what was typed is in the start screen's prompt", async () => {
  talks = []
  await app(
    { continue: true },
    async (screen) => {
      screen.answer()
      expect(await screen.until((x) => x.includes("P R A E X") && x.includes("go"))).toBe(true)
    },
    (keys) => {
      for (const key of ["g", "o"]) keys.pressKey(key)
    },
  )
})

// Last: the app takes a message from the command line once per process.
test("a start that needs the data first still waits for it", () =>
  app({ prompt: "from the command line" }, async (screen) => {
    expect(await screen.until((x) => x.includes("P R A E X"), 400)).toBe(false)
    screen.answer()
    expect(await screen.until(() => screen.sent.some((x) => x.includes("from the command line")))).toBe(true)
    expect(prompts(screen.sent)).toBe(1)
  }))
