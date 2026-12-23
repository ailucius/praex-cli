import { afterEach, expect, mock, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect } from "effect"
import { Global } from "@opencode-ai/core/global"
import type { Args } from "../src/context/args"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"

const model = (id: string, name: string) => ({
  id,
  name,
  providerID: "praex-cloud",
  capabilities: {},
  limit: {},
  cost: {},
})
const praex = {
  id: "praex-cloud",
  name: "Praex",
  options: { signedIn: true },
  models: { "free-id": model("free-id", "Velox IV · Free"), "pro-id": model("pro-id", "Faber III · Pro") },
}
const session = {
  id: "dummy",
  title: "Demo session",
  slug: "dummy",
  projectID: "project",
  directory,
  version: "0.0.0-test",
  time: { created: 0, updated: 0 },
}
const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

/** Starts the real app on a state folder that last used the free model; returns the last screen and the saved files. */
async function start(plan: string, kv: Record<string, unknown> = {}, args: Args = {}) {
  const state = await mkdtemp(path.join(os.tmpdir(), "praex-plan-"))
  folders.push(state)
  const free = { providerID: "praex-cloud", modelID: "free-id" }
  await writeFile(path.join(state, "model.json"), JSON.stringify({ recent: [free], favorite: [], variant: {} }))
  await writeFile(path.join(state, "kv.json"), JSON.stringify(kv))
  const setup = await createTestRenderer({ width: 120, height: 36, useThread: false })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  let asked = 0
  const calls = createFetch((url) => {
    if (url.pathname === "/praex/account") {
      asked++
      return json({ signedIn: true, plan })
    }
    if (url.pathname === "/session") return json([session])
    if (url.pathname === "/config/providers") return json({ providers: [praex], default: { "praex-cloud": "free-id" } })
    if (url.pathname === "/provider")
      return json({ all: [praex], default: { "praex-cloud": "free-id" }, connected: ["praex-cloud"] })
    if (url.pathname === "/agent") return json([{ name: "build", mode: "primary", permission: [], options: {} }])
    return undefined
  })
  const saved = async (file: string) => JSON.parse(await readFile(path.join(state, file), "utf8"))
  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: createEventSource().source,
        args,
        pluginHost: { async start() {}, async dispose() {} },
      }).pipe(Effect.provide(Global.layerWith({ state }))),
    )
    let frame = ""
    const until = Date.now() + 5000
    while (Date.now() < until) {
      await Bun.sleep(50)
      await setup.renderOnce()
      frame = setup.captureCharFrame()
      if (asked && (frame.includes("Praex now uses") || Date.now() > until - 3500)) break
    }
    await Bun.sleep(150)
    process.emit("SIGHUP")
    await task
    return { frame, asked, recent: (await saved("model.json")).recent, kv: await saved("kv.json") }
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
}

test("the first start with Pro moves off the free model, says so and remembers it", async () => {
  const result = await start("pro")
  expect(result.frame).toContain("Praex now uses Faber III")
  expect(result.recent[0]).toEqual({ providerID: "praex-cloud", modelID: "pro-id" })
  expect(result.kv.plan_model).toBe("pro")
})

test("a later start leaves the user's own choice alone", async () => {
  const result = await start("pro", { plan_model: "pro" })
  expect(result.asked).toBeGreaterThan(0)
  expect(result.frame).not.toContain("Praex now uses")
  expect(result.recent).toEqual([{ providerID: "praex-cloud", modelID: "free-id" }])
})

test("a free account stays on the free model", async () => {
  const result = await start("free")
  expect(result.asked).toBeGreaterThan(0)
  expect(result.frame).not.toContain("Praex now uses")
  expect(result.recent).toEqual([{ providerID: "praex-cloud", modelID: "free-id" }])
})

test("opening an earlier session leaves its model alone, even while the start screen shows for a moment", async () => {
  for (const args of [{ continue: true }, { sessionID: "dummy" }]) {
    const result = await start("pro", {}, args)
    expect(result.asked).toBeGreaterThan(0)
    expect(result.frame).not.toContain("Praex now uses")
    expect(result.recent).toEqual([{ providerID: "praex-cloud", modelID: "free-id" }])
    expect(result.kv.plan_model).toBeUndefined()
  }
})
