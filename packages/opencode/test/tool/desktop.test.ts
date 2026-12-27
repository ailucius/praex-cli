import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { ToolRegistry } from "@/tool/registry"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { MessageID, SessionID } from "@/session/schema"
import * as Tool from "@/tool/tool"
import * as Truncate from "@/tool/truncate"
import * as Guard from "@/permission/guard"
import {
  buildActionCommand,
  buildRecordCommand,
  buildSnapshotCommand,
  clampRecordDuration,
  desktopControlEnabled,
  isBlockedTargetWindow,
  parseActiveWindowMatch,
  sanitizeAppName,
  sanitizeKeySpec,
  validateDesktopAction,
  type CommandSpec,
} from "@/tool/desktop/backend"
import { DesktopSnapshotTool, setDesktopSnapshotHooks } from "@/tool/desktop/snapshot"
import { DesktopActionTool, setDesktopActionHooks } from "@/tool/desktop/action"
import { DesktopRecordTool, setDesktopRecordHooks } from "@/tool/desktop/record"
import { disposeAllInstances } from "../fixture/fixture"
import { TestConfig } from "../fixture/config"
import { testEffect } from "../lib/effect"

const root = LayerNode.group([ToolRegistry.node, Agent.node, Truncate.node])

const desktopConfigLayer = (desktop?: { enabled?: boolean }) =>
  TestConfig.layer({
    directories: () => InstanceState.directory.pipe(Effect.map((dir) => [join(dir, ".opencode")])),
    get: () => Effect.succeed(desktop === undefined ? {} : { desktop }),
  })

const registryWithDesktop = (desktop?: { enabled?: boolean }) =>
  testEffect(
    LayerNode.buildLayer(root, {
      replacements: [
        LayerNode.replace(Config.node, desktopConfigLayer(desktop)),
        LayerNode.replace(RuntimeFlags.node, RuntimeFlags.layer()),
      ],
    }),
  )

const it = registryWithDesktop(undefined)
const withDesktopOn = registryWithDesktop({ enabled: true })

function makeToolCtx(asks: Array<Record<string, unknown>>): Tool.Context<any> {
  return {
    sessionID: SessionID.make("ses_desktop_test"),
    messageID: MessageID.make("msg_desktop_test"),
    agent: "build",
    abort: new AbortController().signal,
    messages: [],
    metadata: () => Effect.void,
    ask: (req) =>
      Effect.sync(() => {
        asks.push(req as unknown as Record<string, unknown>)
      }),
  }
}

afterEach(async () => {
  setDesktopSnapshotHooks({})
  setDesktopActionHooks({})
  setDesktopRecordHooks({})
  delete process.env.PRAEX_DESKTOP_CONTROL
  await disposeAllInstances()
})

describe("desktop control opt-in gating & subagent safety", () => {
  test("desktopControlEnabled is false by default and enables via config or env flag", () => {
    expect(desktopControlEnabled(undefined, {})).toBe(false)
    expect(desktopControlEnabled({ desktop: { enabled: false } }, {})).toBe(false)
    expect(desktopControlEnabled({ desktop: { enabled: true } }, {})).toBe(true)
    expect(desktopControlEnabled(undefined, { PRAEX_DESKTOP_CONTROL: "1" })).toBe(true)
  })

  it.instance("ToolRegistry excludes desktop_* tools by default so Turn-0 token count stays unchanged", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids).not.toContain("desktop_snapshot")
      expect(ids).not.toContain("desktop_action")
      expect(ids).not.toContain("desktop_record")
    }),
  )

  withDesktopOn.instance("ToolRegistry enables desktop_* tools when desktop.enabled is true and blocks them for subagents", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const ids = yield* registry.ids()
      expect(ids).toContain("desktop_snapshot")
      expect(ids).toContain("desktop_action")
      expect(ids).toContain("desktop_record")

      const build = yield* agents.get("build")
      const general = yield* agents.get("general")
      const primaryTools = yield* registry.tools({
        providerID: ProviderV2.ID.make("praex-cloud"),
        modelID: ModelV2.ID.make("velox-iv"),
        agent: build!,
      })
      expect(primaryTools.map((t) => t.id)).toContain("desktop_action")

      const subagentTools = yield* registry.tools({
        providerID: ProviderV2.ID.make("praex-cloud"),
        modelID: ModelV2.ID.make("velox-iv"),
        agent: general!,
      })
      expect(subagentTools.map((t) => t.id)).not.toContain("desktop_snapshot")
      expect(subagentTools.map((t) => t.id)).not.toContain("desktop_action")
      expect(subagentTools.map((t) => t.id)).not.toContain("desktop_record")
    }),
  )
})

describe("desktop safety validation and cross-platform command builders", () => {
  test("blocks password managers, OS auth prompts, CAPTCHAs, and Praex Pilot itself", () => {
    expect(isBlockedTargetWindow("1Password")).not.toBeNull()
    expect(isBlockedTargetWindow("Bitwarden Vault")).not.toBeNull()
    expect(isBlockedTargetWindow("User Account Control")).not.toBeNull()
    expect(isBlockedTargetWindow("Authentication Required - Polkit")).not.toBeNull()
    expect(isBlockedTargetWindow("Cloudflare Turnstile - Verify you are human")).not.toBeNull()
    expect(isBlockedTargetWindow("Praex Pilot")).not.toBeNull()
    expect(isBlockedTargetWindow("Figma - Landing Page")).toBeNull()
  })

  test("validates coordinates, key combos, app names, and rejects injection strings", () => {
    expect(validateDesktopAction({ action: "click", x: 100, y: 200 }).ok).toBe(true)
    expect(validateDesktopAction({ action: "click", x: -5, y: 200 }).ok).toBe(false)
    expect(validateDesktopAction({ action: "click", x: 100 }).ok).toBe(false)
    expect(validateDesktopAction({ action: "type", text: "" }).ok).toBe(false)
    expect(validateDesktopAction({ action: "type", text: "ok\0bad" }).ok).toBe(false)
    expect(validateDesktopAction({ action: "key", key: "cmd+shift+p" }).ok).toBe(true)
    expect(validateDesktopAction({ action: "key", key: "Return; rm -rf /" }).ok).toBe(false)
    expect(validateDesktopAction({ action: "open_app", app: "Figma" }).ok).toBe(true)
    expect(validateDesktopAction({ action: "open_app", app: "calc && whoami" }).ok).toBe(false)
    expect(validateDesktopAction({ action: "focus_app", app: "1Password" }).ok).toBe(false)
    expect(sanitizeKeySpec("ctrl+c")).toBe("ctrl+c")
    expect(sanitizeAppName("Visual Studio Code")).toBe("Visual Studio Code")
    expect(parseActiveWindowMatch({ app: "Figma", title: "Pricing Page" }, "figma")).toBe(true)
    expect(parseActiveWindowMatch({ app: "Terminal", title: "bash" }, "figma")).toBe(false)
  })

  test("builds safe array-arg commands across macOS, Windows, and Linux (X11 + Wayland)", () => {
    expect(buildSnapshotCommand("darwin").bin).toBe("osascript")
    expect(buildSnapshotCommand("win32").bin).toBe("powershell")
    expect(buildSnapshotCommand("linux").bin).toBe("xdotool")

    const macClick = buildActionCommand("darwin", { action: "click", x: 400, y: 300 })
    expect(macClick.bin).toBe("osascript")
    expect(macClick.env?.PRAEX_DESKTOP_X).toBe("400")
    expect(macClick.env?.PRAEX_DESKTOP_Y).toBe("300")

    const winType = buildActionCommand("win32", { action: "type", text: "hello $(whoami)" })
    expect(winType.bin).toBe("powershell")
    expect(winType.env?.PRAEX_DESKTOP_TEXT).toBe("hello $(whoami)")

    const linuxType = buildActionCommand("linux", { action: "type", text: "hello; rm -rf /" })
    expect(linuxType.bin).toBe("xdotool")
    expect(linuxType.args).toEqual(["type", "--clearmodifiers", "--delay", "12", "--", "hello; rm -rf /"])

    expect(clampRecordDuration(undefined)).toBe(5)
    expect(clampRecordDuration(0)).toBe(1)
    expect(clampRecordDuration(999)).toBe(15)

    expect(buildRecordCommand("darwin", "/tmp/a.mp4", 3).args).toContain("avfoundation")
    expect(buildRecordCommand("win32", "C:\\tmp\\a.mp4", 3).args).toContain("gdigrab")
    expect(buildRecordCommand("linux", "/tmp/a.mp4", 3, { DISPLAY: ":1" }).args).toContain("x11grab")
    expect(buildRecordCommand("linux", "/tmp/a.mp4", 3, { WAYLAND_DISPLAY: "wayland-0" }).bin).toBe("timeout")
  })

  test("destructive guard flags desktop and desktop_act requests carrying risk even in auto mode", () => {
    const decision = Guard.check(
      {
        permission: "desktop_act",
        patterns: ["Figma"],
        metadata: { risk: "Moves your cursor and clicks (200, 300) in Figma" },
      },
      { cwd: "/tmp", roots: ["/tmp"], home: "/tmp", config: [] },
    )
    expect(decision).toEqual({
      pattern: "Figma",
      reason: "Moves your cursor and clicks (200, 300) in Figma",
    })
  })
})

describe("desktop tools execution contract", () => {
  it.instance("desktop_snapshot asks permission and parses structured accessibility output", () =>
    Effect.gen(function* () {
      const asks: Array<Record<string, unknown>> = []
      setDesktopSnapshotHooks({
        platform: "darwin",
        runner: async () => ({
          code: 0,
          stdout: JSON.stringify({
            active: { app: "Figma", title: "Praex Pitch Deck" },
            windows: ["Figma", "Terminal"],
            elements: ['AXButton "Export" @(840,120)', "AXSecureTextField [REDACTED]"],
          }),
          stderr: "",
        }),
      })

      const def = yield* DesktopSnapshotTool.pipe(Effect.flatMap((info) => Tool.init(info)))
      const result = yield* def.execute({}, makeToolCtx(asks))
      expect(asks).toHaveLength(1)
      expect(asks[0]?.permission).toBe("desktop")
      expect(result.output).toContain("Active window: Figma - Praex Pitch Deck")
      expect(result.output).toContain('AXButton "Export" @(840,120)')
    }),
  )

  it.instance("desktop_action aborts safely when active window mismatches expected_window without clicking", () =>
    Effect.gen(function* () {
      const asks: Array<Record<string, unknown>> = []
      const ran: CommandSpec[] = []
      setDesktopActionHooks({
        platform: "darwin",
        runner: async (spec) => {
          ran.push(spec)
          return {
            code: 0,
            stdout: JSON.stringify({
              active: { app: "Terminal", title: "Production SSH" },
              windows: ["Terminal", "Figma"],
              elements: [],
            }),
            stderr: "",
          }
        },
      })

      const def = yield* DesktopActionTool.pipe(Effect.flatMap((info) => Tool.init(info)))
      const exit = yield* def
        .execute({ action: "click", x: 500, y: 300, expected_window: "Figma" }, makeToolCtx(asks))
        .pipe(Effect.exit)
      expect(exit._tag).toBe("Failure")
      expect(String(exit)).toContain('expected active window matching "Figma"')
      expect(asks).toHaveLength(0)
      expect(ran).toHaveLength(1)
    }),
  )

  it.instance("desktop_action asks desktop_act with risk and executes when expected_window matches", () =>
    Effect.gen(function* () {
      const asks: Array<Record<string, unknown>> = []
      const ran: CommandSpec[] = []
      setDesktopActionHooks({
        platform: "darwin",
        runner: async (spec) => {
          ran.push(spec)
          if (spec.env?.PRAEX_DESKTOP_ACTION) {
            return { code: 0, stdout: "ok", stderr: "" }
          }
          return {
            code: 0,
            stdout: JSON.stringify({
              active: { app: "Figma", title: "Landing Page" },
              windows: ["Figma"],
              elements: [],
            }),
            stderr: "",
          }
        },
      })

      const def = yield* DesktopActionTool.pipe(Effect.flatMap((info) => Tool.init(info)))
      const result = yield* def.execute(
        { action: "click", x: 500, y: 300, expected_window: "Figma" },
        makeToolCtx(asks),
      )
      expect(asks).toHaveLength(1)
      expect(asks[0]?.permission).toBe("desktop_act")
      expect(result.output).toContain("Completed: Click at (500, 300) in Figma")
      expect(ran).toHaveLength(3)
      expect(ran[2]?.env?.PRAEX_DESKTOP_ACTION).toBe("click")
    }),
  )

  it.instance("an app can be allowed for typing and shortcuts, not for what reaches past it", () =>
    Effect.gen(function* () {
      let active: { app: string; title: string } | null = { app: "Figma", title: "Landing Page" }
      setDesktopActionHooks({
        platform: "darwin",
        runner: async (spec) =>
          spec.env?.PRAEX_DESKTOP_ACTION
            ? { code: 0, stdout: "ok", stderr: "" }
            : { code: 0, stdout: JSON.stringify({ active, windows: [], elements: [] }), stderr: "" },
      })
      const def = yield* DesktopActionTool.pipe(Effect.flatMap((info) => Tool.init(info)))
      const offered = (params: any) =>
        Effect.gen(function* () {
          const asks: Array<Record<string, any>> = []
          yield* def.execute(params, makeToolCtx(asks))
          expect(asks).toHaveLength(1)
          return asks[0]!.always.length ? asks[0]!.patterns : []
        })
      // the real application, not the words the model gave for it
      expect(yield* offered({ action: "type", text: "Hello", expected_window: "landing" })).toEqual(["Figma"])
      expect(yield* offered({ action: "key", key: "cmd+c" })).toEqual(["Figma"])
      expect(yield* offered({ action: "scroll", delta_y: 3 })).toEqual(["Figma"])
      // Enter can send, Delete deletes, and these shortcuts belong to the desktop
      for (const key of ["Return", "ctrl+Enter", "Delete", "cmd+BackSpace", "cmd+space", "cmd+tab", "super+r", "alt+F2", "ctrl+alt+t", "cmd+q"])
        expect(yield* offered({ action: "key", key })).toEqual([])
      expect(yield* offered({ action: "type", text: "rm notes\n" })).toEqual([])
      // a click lands on whatever window is at that place
      expect(yield* offered({ action: "click", x: 5, y: 5 })).toEqual([])
      expect(yield* offered({ action: "scroll", x: 5, y: 5, delta_y: 3 })).toEqual([])
      for (const app of ["Terminal", "iTerm2", "konsole", "gnome-terminal-server", "WindowsTerminal", "Alacritty", "a*"]) {
        active = { app, title: "" }
        expect(yield* offered({ action: "type", text: "Hello" })).toEqual([])
      }
      active = null
      expect(yield* offered({ action: "type", text: "Hello" })).toEqual([])
    }),
  )

  it.instance("desktop_record clamps duration, asks permission with risk, and reports clip path", () =>
    Effect.gen(function* () {
      const asks: Array<Record<string, unknown>> = []
      const outDir = mkdtempSync(join(tmpdir(), "praex-clip-test-"))
      try {
        setDesktopRecordHooks({
          platform: "linux",
          outDir,
          env: { DISPLAY: ":0.0" },
          runner: async (spec) => {
            const outFile = spec.args[spec.args.length - 1]
            if (outFile) writeFileSync(outFile, Buffer.alloc(4096))
            return { code: 0, stdout: "", stderr: "" }
          },
        })

        const def = yield* DesktopRecordTool.pipe(Effect.flatMap((info) => Tool.init(info)))
        const result = yield* def.execute({ duration_seconds: 99, label: "Bug Repro!" }, makeToolCtx(asks))
        expect(asks).toHaveLength(1)
        expect(asks[0]?.permission).toBe("desktop_act")
        expect(result.metadata.durationSeconds).toBe(15)
        expect(result.output).toContain("Recorded 15s screen clip to")
        expect(result.output).toContain("bug-repro-")
      } finally {
        rmSync(outDir, { recursive: true, force: true })
      }
    }),
  )
})
