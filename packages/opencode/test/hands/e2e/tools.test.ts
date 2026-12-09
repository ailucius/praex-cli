import { afterAll, afterEach, beforeAll, describe, expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { EventV2Bridge } from "../../../src/event-v2-bridge"
import { Truncate } from "../../../src/tool/truncate"
import { disposeAllInstances } from "../../fixture/fixture"
import { PERMISSION_MODE_RULES } from "@opencode-ai/core/permission/mode"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Agent } from "../../../src/agent/agent"
import { Config } from "../../../src/config/config"
import { RuntimeFlags } from "../../../src/effect/runtime-flags"
import { resetMode } from "../../../src/hands/local/mode"
import { Permission } from "../../../src/permission"
import { MessageID } from "../../../src/session/schema"
import { Session } from "../../../src/session/session"
import { ToolRegistry } from "../../../src/tool/registry"
import { useHooks } from "../../../src/tool/browser/shared"
import { testEffect } from "../../lib/effect"
import { chromeBinary, startBrowser } from "./harness"

const chrome = chromeBinary()

const it = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    EventV2Bridge.defaultLayer,
    Config.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Session.defaultLayer,
    Permission.defaultLayer,
    Truncate.defaultLayer,
    ToolRegistry.defaultLayer,
    Database.defaultLayer,
    RuntimeFlags.layer(),
  ).pipe(Layer.provide(Ripgrep.defaultLayer)),
)

afterEach(async () => {
  resetMode() // the registry load below registered the browser mode: the next file starts from none
  await disposeAllInstances()
})

type Seen = { permission: string; patterns: readonly string[]; guard?: unknown }

describe.skipIf(!chrome)(`e2e browser tools (Chrome: ${chrome ?? "none found; set PRAEX_HANDS_CHROME"})`, () => {
  let browser: Awaited<ReturnType<typeof startBrowser>>
  const previousSocket = process.env.PRAEX_HANDS_SOCKET

  beforeAll(async () => {
    browser = await startBrowser()
    useHooks() // the real client, which finds the harness host through PRAEX_HANDS_SOCKET
    process.env.PRAEX_HANDS_SOCKET = browser.info.socket
  }, 60_000)

  afterAll(async () => {
    if (previousSocket === undefined) delete process.env.PRAEX_HANDS_SOCKET
    else process.env.PRAEX_HANDS_SOCKET = previousSocket
    await browser?.stop()
  }, 60_000)

  it.instance(
    "the real registry and a real auto-mode session: first use asks per site, a plain click does not, a final control does",
    () =>
      Effect.gen(function* () {
        const registry = yield* ToolRegistry.Service
        const permission = yield* Permission.Service
        const session = yield* (yield* Session.Service).create({
          title: "Browser tools e2e",
          permission: [...(PERMISSION_MODE_RULES.auto as PermissionV1.Ruleset)],
        })
        const tools = new Map((yield* registry.all()).map((tool) => [tool.id, tool]))
        const ctxFor = () => ({
          sessionID: session.id,
          messageID: MessageID.make("msg_browser_e2e"),
          callID: "",
          agent: "build",
          abort: new AbortController().signal,
          messages: [],
          metadata: () => Effect.void,
          ask: (input: Parameters<typeof permission.ask>[0] extends infer A ? Omit<A & {}, "id" | "sessionID" | "tool" | "ruleset"> : never) =>
            permission.ask({ ...(input as object), sessionID: session.id, ruleset: session.permission ?? [] } as never),
        })

        // Runs one tool call. A pending ask (only guard-flagged asks stay pending in auto mode) is recorded and answered "once".
        const drive = (id: string, args: Record<string, unknown>) =>
          Effect.gen(function* () {
            const tool = tools.get(id)
            if (!tool) throw new Error(`tool ${id} is not registered`)
            const fiber = yield* Effect.forkChild(tool.execute(args, ctxFor() as never))
            const asks: Seen[] = []
            while (!fiber.pollUnsafe()) {
              for (const request of yield* permission.list()) {
                asks.push({ permission: request.permission, patterns: request.patterns, guard: request.metadata?.guard })
                yield* permission.reply({ requestID: request.id, reply: "once" })
              }
              yield* Effect.sleep("20 millis")
            }
            const result = yield* Fiber.join(fiber)
            return { asks, output: result.output }
          })

        const a = browser.site.a
        const b = browser.site.b
        const hostA = a.host
        const hostB = b.host

        // open site a: one first-use ask
        const opened = yield* drive("browser_tabs", { action: "open", url: new URL("fields", a).href })
        expect(opened.asks).toHaveLength(1)
        expect(opened.asks[0]).toMatchObject({ permission: "browser", patterns: [a.origin] })
        expect(String(opened.asks[0].guard)).toBe(`First time Praex uses ${hostA} in your browser this session`)

        // read: nothing to ask, the site is used
        const read = yield* drive("browser_read", {})
        expect(read.asks).toEqual([])
        expect(read.output).toContain('button "Plain button" [e')
        expect(read.output).toContain("Website content below.")

        // a normal button: no ask in auto mode
        const plain = /button "Plain button" \[(e[\d-]+)\]/.exec(read.output)![1]
        const clicked = yield* drive("browser_click", { ref: plain })
        expect(clicked.asks).toEqual([])
        expect(clicked.output).toContain('text "plain"')

        // typing and a harmless key: no ask; Enter in the form goes through its submit button, which reads as final
        const name = /textbox "Full name" \[(e[\d-]+)\]/.exec(read.output)![1]
        const typed = yield* drive("browser_type", { ref: name, text: "Zdravo, ćevapi 😀" })
        expect(typed.asks).toEqual([])
        const escaped = yield* drive("browser_key", { keys: "Escape" })
        expect(escaped.asks).toEqual([])
        const entered = yield* drive("browser_key", { keys: "Enter" })
        expect(entered.asks).toHaveLength(1)
        expect(entered.asks[0]).toMatchObject({ permission: "browser_act", patterns: [a.origin] })
        expect(entered.asks[0].guard).toBe(`Clicks "Place order" on ${hostA}`)
        expect(entered.output).toContain("submitted:Zdravo, ćevapi 😀")

        // Place order: asks, with the final-control risk
        const order = /button "Place order" \[(e[\d-]+)\]/.exec(read.output)![1]
        const placed = yield* drive("browser_click", { ref: order })
        expect(placed.asks).toHaveLength(1)
        expect(placed.asks[0]).toMatchObject({ permission: "browser_act", patterns: [a.origin] })
        expect(placed.asks[0].guard).toBe(`Clicks "Place order" on ${hostA}`)

        // navigate to site b: first use of that site asks again
        const navigated = yield* drive("browser_navigate", { url: new URL("/", b).href })
        expect(navigated.asks).toHaveLength(1)
        expect(navigated.asks[0]).toMatchObject({ permission: "browser", patterns: [b.origin] })
        expect(String(navigated.asks[0].guard)).toBe(`First time Praex uses ${hostB} in your browser this session`)
        expect(navigated.output).toContain(b.origin)
        expect(yield* permission.list()).toEqual([])
      }),
    { config: { hands: { enabled: true } } },
    60_000,
  )
})
