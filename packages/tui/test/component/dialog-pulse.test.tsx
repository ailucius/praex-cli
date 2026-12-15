/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { onCleanup, onMount } from "solid-js"
import {
  DialogPulse,
  formatBudgetCap,
  formatCost,
  nextBudgetPreset,
  type PulseSnapshot,
} from "../../src/component/dialog-pulse"
import { TuiConfigProvider } from "../../src/config"
import { KVProvider } from "../../src/context/kv"
import { SDKProvider } from "../../src/context/sdk"
import { ThemeProvider } from "../../src/context/theme"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../src/keymap"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { eventSource, json } from "../fixture/tui-sdk"

async function wait(fn: () => Promise<boolean> | boolean, label = "condition", timeout = 3000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(10)
  }
}

describe("DialogPulse helpers", () => {
  test("formatBudgetCap, nextBudgetPreset, and formatCost", () => {
    expect(formatBudgetCap(0)).toBe("$0 local-only")
    expect(formatBudgetCap(2)).toBe("$2.00")
    expect(formatBudgetCap(null)).toBe("Unlimited")

    expect(nextBudgetPreset(0).value).toBe(2)
    expect(nextBudgetPreset(2).value).toBe(10)
    expect(nextBudgetPreset(10).value).toBeNull()
    expect(nextBudgetPreset(null).value).toBe(0)
    expect(nextBudgetPreset(5).value).toBe(0)

    expect(formatCost(0)).toBe("$0.00")
    expect(formatCost(0.0025)).toBe("$0.0025")
    expect(formatCost(1.5)).toBe("$1.50")
  })
})

describe("DialogPulse interactive rendering", () => {
  test("renders Activity, Memory, and Controls tabs and runs actions over sdk.fetch", async () => {
    await using tmp = await tmpdir()
    const state = path.join(tmp.path, "state")
    await mkdir(state, { recursive: true })

    const snap: PulseSnapshot = {
      budget: { dailyBudgetUsd: 2, maxRunsPerDay: 10, defaultWatcherModel: "ollama/velox-iv" },
      today: { runs: 2, costUsd: 0.35, skipped: 0, overBudget: false },
      daemon: { running: true, installed: true, stale: false, pid: 1234, lastTickAt: Date.now(), pollIntervalSec: 30 },
      runs: [
        {
          name: "nightly-lint",
          started: Date.now() - 10_000,
          ended: Date.now() - 5_000,
          result: "ok",
          sessionID: "ses_1",
          branch: "praex/pulse/nightly-lint/20261215-0900",
          filesChanged: 2,
          summary: "Cleaned unused imports",
          dir: tmp.path,
          model: "ollama/velox-iv",
          costUsd: 0.15,
          source: "schedule",
          approvalStatus: "pending",
        },
      ],
      triggers: [
        {
          id: "ci-watch",
          name: "CI Watch",
          enabled: true,
          type: "ci-failure",
          dir: tmp.path,
          prompt: "check ci",
          scope: "workspace",
          cooldownSec: 300,
        },
      ],
      bridges: [
        { kind: "telegram", enabled: true, configured: true, allowlistCount: 1, envVar: "PRAEX_TELEGRAM_BOT_TOKEN" },
        { kind: "slack", enabled: false, configured: false, allowlistCount: 0, envVar: "PRAEX_SLACK_BOT_TOKEN" },
        { kind: "imap", enabled: false, configured: false, allowlistCount: 0, envVar: "PRAEX_IMAP_PASSWORD" },
      ],
      memories: [
        { slug: "test-cmd", title: "Test Command", content: "Run bun test", pinned: false, source: "manual" },
      ],
      pendingMemories: [
        {
          id: "dream-1",
          slug: "typecheck-rule",
          title: "Run Typecheck",
          content: "Always run bun run typecheck",
          source: "dream",
          createdAt: Date.now() - 1000,
          reason: "Observed across 2 recent runs",
        },
      ],
    }

    const calls: string[] = []
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      const method = (init?.method ?? "GET").toUpperCase()
      calls.push(`${method} ${url.pathname}`)

      if (url.pathname === "/praex/pulse/snapshot") return json(snap)
      if (url.pathname === "/praex/pulse/diff") {
        return json({
          ok: true,
          baseBranch: "main",
          files: ["src/index.ts"],
          stat: " src/index.ts | 2 +-",
          diff: "+export const clean = true\n-export const clean = false\n",
        })
      }
      if (url.pathname === "/praex/pulse/budget") {
        const body = JSON.parse(String(init?.body ?? "{}"))
        snap.budget.dailyBudgetUsd = body.dailyBudgetUsd
        return json({ ok: true, budget: snap.budget })
      }
      if (url.pathname === "/praex/pulse/trigger/toggle") {
        const body = JSON.parse(String(init?.body ?? "{}"))
        snap.triggers[0]!.enabled = body.enabled
        return json({ ok: true, trigger: snap.triggers[0] })
      }
      if (url.pathname === "/praex/pulse/memory/pending/approve") {
        const item = snap.pendingMemories.shift()!
        snap.memories.push({
          slug: item.slug,
          title: item.title,
          content: item.content,
          pinned: false,
          source: item.source,
        })
        return json({ ok: true, memory: snap.memories.at(-1) })
      }
      return json({ ok: true })
    }) as typeof globalThis.fetch

    function Trigger() {
      const dialog = useDialog()
      onMount(() => dialog.replace(() => <DialogPulse />))
      return <box />
    }

    function Harness() {
      const renderer = useRenderer()
      const keymap = createDefaultOpenTuiKeymap(renderer)
      const resolvedConfig = createTuiResolvedConfig({ theme: "praex" })
      const off = registerOpencodeKeymap(keymap, renderer, resolvedConfig)
      onCleanup(off)

      return (
        <TestTuiContexts directory={tmp.path} paths={{ home: tmp.path, state, worktree: tmp.path }}>
          <OpencodeKeymapProvider keymap={keymap}>
            <TuiConfigProvider config={resolvedConfig}>
              <KVProvider>
                <SDKProvider url="http://test" directory={tmp.path} fetch={mockFetch} events={eventSource()}>
                  <ThemeProvider mode="dark">
                    <ToastProvider>
                      <DialogProvider>
                        <Trigger />
                      </DialogProvider>
                    </ToastProvider>
                  </ThemeProvider>
                </SDKProvider>
              </KVProvider>
            </TuiConfigProvider>
          </OpencodeKeymapProvider>
        </TestTuiContexts>
      )
    }

    const app = await testRender(() => <Harness />, { width: 110, height: 34 })
    try {
      let frame = ""
      await wait(async () => {
        await app.renderOnce()
        frame = app.captureCharFrame()
        return frame.includes("Daemon running") && frame.includes("nightly-lint")
      })

      expect(frame).toContain("1 Activity")
      expect(frame).toContain("2 Memory (1)")
      expect(frame).toContain("3 Controls")
      expect(frame).toContain("[pending]")
      expect(frame).not.toMatch(/[\u2013\u2014]/)

      // Press Enter to open inline diff
      app.mockInput.pressEnter()
      await wait(async () => {
        await app.renderOnce()
        frame = app.captureCharFrame()
        return frame.includes("export const clean = true")
      }, "inline diff")
      expect(calls).toContain("GET /praex/pulse/diff")

      // Switch to Tab 2 (Memory) and approve pending proposal
      app.mockInput.pressKey("2")
      await wait(async () => {
        await app.renderOnce()
        frame = app.captureCharFrame()
        return frame.includes("Pending proposals (1)") && frame.includes("Run Typecheck")
      }, "tab 2 memory")
      app.mockInput.pressKey("a")
      await wait(async () => {
        await app.renderOnce()
        frame = app.captureCharFrame()
        return frame.includes('Approved memory "Run Typecheck"')
      }, "approve memory")
      expect(calls).toContain("POST /praex/pulse/memory/pending/approve")

      // Switch to Tab 3 (Controls), cycle budget ($2 -> $10), toggle trigger
      app.mockInput.pressKey("3")
      await wait(async () => {
        await app.renderOnce()
        frame = app.captureCharFrame()
        return frame.includes("Daily budget cap") && frame.includes("CI Watch") && frame.includes("Telegram")
      }, "tab 3 controls")
      app.mockInput.pressKey("b")
      await wait(async () => {
        await app.renderOnce()
        frame = app.captureCharFrame()
        return frame.includes("Daily budget set to $10")
      }, "cycle budget")
      app.mockInput.pressKey("t")
      await wait(async () => {
        await app.renderOnce()
        frame = app.captureCharFrame()
        return frame.includes('Disabled trigger "ci-watch"')
      }, "toggle trigger")
      expect(calls).toContain("POST /praex/pulse/budget")
      expect(calls).toContain("POST /praex/pulse/trigger/toggle")
    } finally {
      app.renderer.destroy()
    }
  })
})
