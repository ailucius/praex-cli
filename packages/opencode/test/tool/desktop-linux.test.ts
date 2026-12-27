import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Agent } from "@/agent/agent"
import { MessageID, SessionID } from "@/session/schema"
import { DesktopActionTool, setDesktopActionHooks } from "@/tool/desktop/action"
import type { CommandSpec, ExecResult } from "@/tool/desktop/backend"
import { forgetElements, list, known, MISSING, offLimits, parseAct, parseRead, readCommand, type LinuxElement } from "@/tool/desktop/linux"
import { DesktopSnapshotTool, setDesktopSnapshotHooks } from "@/tool/desktop/snapshot"
import * as Tool from "@/tool/tool"
import * as Truncate from "@/tool/truncate"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.buildLayer(LayerNode.group([Agent.node, Truncate.node])))

afterEach(() => {
  setDesktopSnapshotHooks({})
  setDesktopActionHooks({})
  forgetElements()
})

const element = (role: string, name: string, extra: Partial<LinuxElement> = {}): LinuxElement => ({
  path: `42/0/${name.length}`,
  role,
  name,
  states: [],
  editable: false,
  ...extra,
})
const SAVE = element("button", "Save", { path: "42/0/7" })
const NAME = element("text", "File name:", { path: "42/0/5", editable: true, value: "notes" })
const view = (elements: LinuxElement[], window = { app: "kwrite", title: "notes.txt" }) => ({
  active: window,
  windows: [`${window.app} - ${window.title}`],
  elements,
  more: false,
  woke: false,
})
const ok = (value: unknown): ExecResult => ({ code: 0, stdout: JSON.stringify(value) + "\n", stderr: "" })

/** A stand-in for the helper: it records what it is asked and answers from the list. */
function use(...answers: ExecResult[]) {
  const asked: Record<string, unknown>[] = []
  const bins: string[] = []
  const runner = async (spec: CommandSpec) => {
    bins.push(spec.bin)
    if (spec.bin === "python3") asked.push(JSON.parse(spec.args.at(-1)!))
    return answers.shift() ?? { code: 127, stdout: "", stderr: "" }
  }
  setDesktopSnapshotHooks({ platform: "linux", runner })
  setDesktopActionHooks({ platform: "linux", runner })
  return { asked, bins }
}

const asks: Record<string, any>[] = []
const ctx: Tool.Context<any> = {
  sessionID: SessionID.make("ses_linux_test"),
  messageID: MessageID.make("msg_linux_test"),
  agent: "build",
  abort: new AbortController().signal,
  messages: [],
  metadata: () => Effect.void,
  ask: (req) => Effect.sync(() => void asks.push(req)),
}
const look = (params: { app?: string } = {}) =>
  DesktopSnapshotTool.pipe(
    Effect.flatMap((info) => Tool.init(info)),
    Effect.flatMap((tool) => tool.execute(params, ctx)),
  )
const act = (params: any) => {
  asks.length = 0
  return DesktopActionTool.pipe(
    Effect.flatMap((info) => Tool.init(info)),
    Effect.flatMap((tool) => tool.execute(params, ctx)),
  )
}

describe("Linux desktop control through the accessibility service", () => {
  it.instance("a snapshot lists buttons and fields with ids, of a window by name too", () =>
    Effect.gen(function* () {
      const helper = use(ok(view([NAME, SAVE, element("password text", "PIN")])))
      const result = yield* look({ app: "kwrite" })
      expect(helper.asked).toEqual([{ do: "read", app: "kwrite" }])
      expect(result.output).toContain("Window: kwrite - notes.txt")
      expect(result.output).toContain('[e1] text "File name:" = "notes"')
      expect(result.output).toContain('[e2] button "Save"')
      expect(result.output).toContain('[e3] password text "PIN" (password, for the user to fill in)')
    }),
  )

  it.instance("press asks with the button's name, presses it and shows the window after", () =>
    Effect.gen(function* () {
      const helper = use(
        ok(view([NAME, SAVE])),
        ok({ ok: true, slow: false, after: view([element("button", "Replace")], { app: "kwrite", title: "Replace?" }) }),
      )
      yield* look()
      const result = yield* act({ action: "press", element: "e2" })
      expect(asks).toHaveLength(1)
      expect(asks[0]).toMatchObject({ permission: "desktop_act", patterns: ["kwrite"], always: ["kwrite"] })
      expect(asks[0].metadata.detail).toBe('Press button "Save" in kwrite')
      expect(helper.asked[1]).toEqual({ do: "press", path: "42/0/7", role: "button", name: "Save" })
      expect(result.output).toStartWith('Completed: Press button "Save" in kwrite.')
      expect(result.output).toContain("Window: kwrite - Replace?")
      // ids go on counting, and one from the earlier look is refused
      expect(result.output).toContain('[e3] button "Replace"')
      const old = yield* act({ action: "press", element: "e2" }).pipe(Effect.exit)
      expect(String(old)).toContain("e2 is not in the last desktop_snapshot")
      expect(asks).toEqual([])
    }),
  )

  it.instance("a button that sends or deletes is asked about every time, in any app and language", () =>
    Effect.gen(function* () {
      for (const name of ["Delete", "Send now", "Izbriši", "Löschen", "Don't Save"]) {
        use(ok(view([element("button", name)])), ok({ ok: true, after: view([NAME]) }))
        yield* look()
        const id = [...Array(500).keys()].map((n) => `e${n}`).find((id) => known(ctx.sessionID, id)?.item.name === name)
        yield* act({ action: "press", element: id })
        expect(asks[0]).toMatchObject({ patterns: ["kwrite"], always: [] })
      }
    }),
  )

  it.instance("a menu lists its items and keeps the ids of its window", () =>
    Effect.gen(function* () {
      use(
        ok(view([element("menu item", "File"), SAVE])),
        ok({ ok: true, menu: [element("menu item", "Save As…")] }),
        ok({ ok: true, slow: true, after: view([NAME]) }),
      )
      yield* look()
      const menu = yield* act({ action: "press", element: "e1" })
      expect(menu.output).toContain('[e3] menu item "Save As…"')
      expect(known(ctx.sessionID, "e2")?.item.name).toBe("Save")
      const pressed = yield* act({ action: "press", element: "e3" })
      expect(pressed.output).toContain("kwrite has not answered yet")
    }),
  )

  it.instance("fill shows the text to approve and sends all of it", () =>
    Effect.gen(function* () {
      const helper = use(ok(view([NAME, SAVE])), ok({ ok: true, after: view([NAME]) }))
      yield* look()
      const text = "line one\n" + "x".repeat(5000)
      yield* act({ action: "fill", element: "e1", text })
      expect(asks[0]!.metadata.detail).toStartWith('Fill "File name:" in kwrite with "line one xxx')
      expect(helper.asked[1]).toEqual({ do: "fill", path: "42/0/5", role: "text", name: "File name:", text })
    }),
  )

  it.instance("windows with secrets and Praex itself are neither read nor pressed", () =>
    Effect.gen(function* () {
      for (const window of [
        { app: "keepassxc", title: "Passwords.kdbx - KeePassXC" },
        { app: "Praex", title: "Approve?" },
      ]) {
        use(ok(view([element("button", "Allow")], window)))
        const result = yield* look()
        expect(result.output).not.toContain("Allow")
        expect(result.output).toContain("off-limits")
        expect(String(yield* act({ action: "press", element: "e1" }).pipe(Effect.exit))).toContain("not in the last")
        expect(asks).toEqual([])
      }
      // a window that turned into one after the press is not shown either
      use(ok(view([SAVE])), ok({ ok: true, after: view([element("text", "secret note")], { app: "keepassxc", title: "" }) }))
      yield* look()
      const id = [...Array(9).keys()].map((i) => `e${i}`).find((i) => known(ctx.sessionID, i))!
      expect((yield* act({ action: "press", element: id })).output).not.toContain("secret note")
    }),
  )

  it.instance("a wrong id, a failed press and a missing field are plain errors", () =>
    Effect.gen(function* () {
      use(ok(view([SAVE])), ok({ error: "gone" }))
      yield* look()
      expect(String(yield* act({ action: "press", element: "e1" }).pipe(Effect.exit))).toContain("no longer there")
      expect(String(yield* act({ action: "press" }).pipe(Effect.exit))).toContain("element id")
      expect(String(yield* act({ action: "fill", element: "e1" }).pipe(Effect.exit))).toContain("text")
      setDesktopActionHooks({ platform: "darwin", runner: async () => ok({}) })
      expect(String(yield* act({ action: "press", element: "e1" }).pipe(Effect.exit))).toContain("Linux")
    }),
  )

  it.instance("open_app starts it by its name and shows its window; without the bindings the old way is used", () =>
    Effect.gen(function* () {
      const helper = use(ok({ ok: true, after: view([SAVE]) }))
      const opened = yield* act({ action: "open_app", app: "KWrite" })
      expect(helper.asked).toEqual([{ do: "open", app: "KWrite" }])
      expect(opened.output).toContain('[e1] button "Save"')
      const old = use(ok({ error: "missing" }), { code: 0, stdout: "", stderr: "" })
      expect((yield* act({ action: "open_app", app: "KWrite" })).output).toContain("Completed: Open application KWrite")
      expect(old.bins).toEqual(["python3", "gtk-launch"])
    }),
  )

  it.instance("without the bindings the snapshot still names the windows and says what to install", () =>
    Effect.gen(function* () {
      use(ok({ error: "missing" }), { code: 0, stdout: "Notes\n", stderr: "" }, { code: 0, stdout: "0x1 0 host Notes\n", stderr: "" })
      const result = yield* look()
      expect(result.output).toContain("Active window: ")
      expect(result.output).toContain(MISSING)
    }),
  )

  test("answers that are not from the helper are errors, not crashes", () => {
    for (const stdout of ["", "nonsense", "null", "[]", '{"ok":"yes"}', '{"elements":1,"windows":[]}']) {
      expect(parseRead({ code: 0, stdout }).hint).toBeTruthy()
      expect(parseAct({ code: 0, stdout }).ok).toBe(false)
    }
    expect(parseAct({ code: 127, stdout: "" })).toEqual({ ok: false, missing: true, error: MISSING })
  })

  test("password managers and sign-in prompts are known by their real window names", () => {
    for (const app of ["KeePassXC", "org.keepassxc.KeePassXC", "KeePass 2", "kwalletmanager5", "Seahorse", "ksshaskpass", "pinentry-qt", "polkit-kde-authentication-agent-1"])
      expect(offLimits({ app, title: "" })).toBeTruthy()
    for (const window of [
      { app: "kwrite", title: "praex-notes.txt" },
      { app: "firefox", title: "How to compass a map" },
      { app: "kcalc", title: "KCalc" },
    ])
      expect(offLimits(window)).toBeNull()
  })

  test("old sessions are dropped", () => {
    for (let i = 0; i < 60; i++) list(`s${i}`, { app: "a", title: "" }, [SAVE])
    expect(known("s0", "e1")).toBeUndefined()
    expect(known("s59", "e1")?.item.name).toBe("Save")
  })

  test.skipIf(process.platform !== "linux" || spawnSync("python3", ["--version"]).status !== 0)(
    "the helper is valid Python",
    () => {
      const code = readCommand().args.at(-2)!
      const result = spawnSync("python3", ["-I", "-c", "import ast,sys; ast.parse(sys.stdin.read())"], { input: code, encoding: "utf8" })
      expect(result.stderr).toBe("")
    },
  )
})
