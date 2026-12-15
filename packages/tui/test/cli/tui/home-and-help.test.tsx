/** @jsxImportSource @opentui/solid */
import { describe, expect, mock, test } from "bun:test"
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { createTestRenderer } from "@opentui/core/testing"
import { testRender, useRenderer } from "@opentui/solid"
import { Effect } from "effect"
import { Global } from "@opencode-ai/core/global"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { onCleanup, onMount } from "solid-js"
import { tmpdir } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { createEventSource, createFetch, directory, json } from "../../fixture/tui-sdk"

async function wait(fn: () => Promise<boolean> | boolean, timeout = 3000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

describe("TUI start screen and help modal polish", () => {
  test("start screen shows the active model name once, in the status line under the wordmark", async () => {
    const setup = await createTestRenderer({ width: 120, height: 36, useThread: false })
    const core = await import("@opentui/core")
    mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
    const events = createEventSource()
    const praexProvider = {
      id: "praex-cloud",
      name: "Praex",
      source: "custom",
      env: [],
      options: { signedIn: true },
      models: {
        "velox-iv": {
          id: "velox-iv",
          providerID: "praex-cloud",
          name: "Velox IV",
          limit: { context: 128000, output: 16000 },
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          capabilities: {
            temperature: true,
            reasoning: false,
            attachment: true,
            toolcall: true,
            input: { text: true, audio: false, image: true, video: false, pdf: false },
            output: { text: true, audio: false, image: false, video: false, pdf: false },
          },
          status: "active",
        },
      },
    }
    const calls = createFetch((url) => {
      if (url.pathname === "/agent") return json([{ name: "build", mode: "primary", permission: [], options: {} }])
      if (url.pathname === "/config/providers")
        return json({ providers: [praexProvider], default: { "praex-cloud": "velox-iv" } })
      if (url.pathname === "/provider")
        return json({ all: [praexProvider], default: { "praex-cloud": "velox-iv" }, connected: ["praex-cloud"] })
      if (url.pathname === "/config") return json({ model: "praex-cloud/velox-iv" })
    })
    let api: TuiPluginApi | undefined
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })

    try {
      const { run } = await import("../../../src/app")
      const task = Effect.runPromise(
        run({
          url: "http://test",
          directory,
          config: createTuiResolvedConfig({ plugin_enabled: {} }),
          fetch: calls.fetch,
          events: events.source,
          args: {},
          pluginHost: {
            async start(input) {
              input.runtime.setupSlots(input.api)
              api = input.api
              started()
            },
            async dispose() {},
          },
        }).pipe(Effect.provide(Global.defaultLayer)),
      )

      await ready
      let frame = ""
      await wait(async () => {
        await setup.renderOnce()
        frame = setup.captureCharFrame()
        return frame.includes("P R A E X") && frame.includes("Velox IV")
      })

      await setup.renderOnce()
      frame = setup.captureCharFrame()

      expect(frame).toContain("∿")
      expect(frame).toContain("packages/tui")
      expect(frame.match(/Velox IV/g)?.length).toBe(1)

      // 15 Dec design: the wordmark row, then one status line with the model, folder and approval mode;
      // the prompt below does not repeat the model.
      const rows = frame.split("\n")
      const wordmark = rows.findIndex((row) => row.includes("P R A E X"))
      expect(wordmark).toBeGreaterThanOrEqual(0)
      expect(rows[wordmark]).toContain("P R A E X  ∿")
      expect(rows[wordmark + 1]).toContain("Velox IV")
      expect(rows[wordmark + 1]).toContain("packages/tui")
      expect(rows[wordmark + 1]).toContain("manual approvals")

      // Opening ? help from the start screen must completely occlude left-edge backdrop text.
      api?.keymap.dispatchCommand("help.show")
      let helpFrame = ""
      await wait(async () => {
        await setup.renderOnce()
        helpFrame = setup.captureCharFrame()
        return helpFrame.includes("Shortcuts") && helpFrame.includes("Permissions")
      })

      expect(helpFrame).toContain("Help")
      expect(helpFrame).toContain("General")
      expect(helpFrame).toContain("Commands")
      expect(helpFrame).toContain("Config")
      expect(helpFrame).not.toContain("P R A E X")
      expect(helpFrame).not.toContain("Velox IV")
      expect(helpFrame).not.toContain("packages/tui")

      api?.keymap.dispatchCommand("app.exit")
      await task
    } finally {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      mock.restore()
    }
  })

  for (const themeName of ["praex", "system"] as const) {
    test(`DialogHelp occludes left-edge backdrop text cleanly under the ${themeName} theme at 120x36`, async () => {
      await using tmp = await tmpdir()
      const state = path.join(tmp.path, "state")
      await mkdir(state, { recursive: true })
      await Bun.write(path.join(state, "kv.json"), JSON.stringify({ theme: themeName }))

      const [
        { DialogProvider, useDialog },
        { DialogHelp },
        { KVProvider },
        { ThemeProvider },
        { TuiConfigProvider },
        { ToastProvider },
        { OpencodeKeymapProvider, registerOpencodeKeymap },
      ] = await Promise.all([
        import("../../../src/ui/dialog"),
        import("../../../src/ui/dialog-help"),
        import("../../../src/context/kv"),
        import("../../../src/context/theme"),
        import("../../../src/config"),
        import("../../../src/ui/toast"),
        import("../../../src/keymap"),
      ])

      const sentinels = Array.from(
        { length: 34 },
        (_, i) => `LEFTBLEED_${String(i).padStart(2, "0")}_SENTINEL_TEXT_ACROSS_FULL_ROW_${"X".repeat(60)}_RIGHTEDGE`,
      )

      let closeDialog: (() => void) | undefined

      function BackdropAndTrigger() {
        const dialog = useDialog()
        onMount(() => {
          closeDialog = () => dialog.clear()
          dialog.replace(() => <DialogHelp />)
        })
        return (
          <box flexDirection="column" width={120} height={36}>
            {sentinels.map((line) => (
              <text wrapMode="none">{line}</text>
            ))}
          </box>
        )
      }

      function Harness() {
        const renderer = useRenderer()
        const keymap = createDefaultOpenTuiKeymap(renderer)
        const resolvedConfig = createTuiResolvedConfig({ theme: themeName })
        const off = registerOpencodeKeymap(keymap, renderer, resolvedConfig)
        onCleanup(off)

        return (
          <TestTuiContexts directory={tmp.path} paths={{ home: tmp.path, state, worktree: tmp.path }}>
            <OpencodeKeymapProvider keymap={keymap}>
              <TuiConfigProvider config={resolvedConfig}>
                <KVProvider>
                  <ThemeProvider mode="dark">
                    <ToastProvider>
                      <DialogProvider>
                        <BackdropAndTrigger />
                      </DialogProvider>
                    </ToastProvider>
                  </ThemeProvider>
                </KVProvider>
              </TuiConfigProvider>
            </OpencodeKeymapProvider>
          </TestTuiContexts>
        )
      }

      const app = await testRender(() => <Harness />, { width: 120, height: 36 })
      try {
        let frame = ""
        await wait(async () => {
          await app.renderOnce()
          frame = app.captureCharFrame()
          return frame.includes("Shortcuts") && frame.includes("Permissions")
        })

        expect(frame).toContain("Help")
        expect(frame).not.toContain("LEFTBLEED_")
        expect(frame).not.toContain("SENTINEL")
        expect(frame).not.toContain("RIGHTEDGE")

        closeDialog?.()
        await wait(async () => {
          await app.renderOnce()
          return app.captureCharFrame().includes("LEFTBLEED_00_")
        })
        expect(app.captureCharFrame()).toContain("LEFTBLEED_00_")
      } finally {
        app.renderer.destroy()
      }
    })
  }
})
