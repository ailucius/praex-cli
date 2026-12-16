/** @jsxImportSource @opentui/solid */
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { createBindingLookup } from "@opentui/keymap/extras"
import { testRender, useRenderer } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onCleanup } from "solid-js"
import { TuiKeybind } from "../src/config/keybind"
import {
  getOpencodeModeStack,
  OPENCODE_BASE_MODE,
  OpencodeKeymapProvider,
  registerOpencodeKeymap,
  useCommandSlashes,
} from "../src/keymap"

function createResolvedKeymapConfig(input: TuiKeybind.KeybindOverrides = {}) {
  const keybinds = TuiKeybind.parse(input)
  return {
    keybinds: createBindingLookup(TuiKeybind.toBindingConfig(keybinds), {
      commandMap: TuiKeybind.CommandMap,
      bindingDefaults: TuiKeybind.bindingDefaults(),
    }),
    leader_timeout: 2000,
  }
}

test("legacy page key aliases compile as page keys", async () => {
  const sequences: Record<string, string[][]> = {}

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const config = createResolvedKeymapConfig({
      messages_page_up: "pgup",
      messages_page_down: "pgdown",
    })
    const offKeymap = registerOpencodeKeymap(keymap, renderer, config)
    const offLayer = keymap.registerLayer({
      bindings: config.keybinds.gather("session", ["session.page.up", "session.page.down"]),
    })
    const bindings = keymap.getCommandBindings({
      visibility: "registered",
      commands: ["session.page.up", "session.page.down"],
    })
    sequences.up =
      bindings.get("session.page.up")?.map((binding) => binding.sequence.map((part) => part.stroke.name)) ?? []
    sequences.down =
      bindings.get("session.page.down")?.map((binding) => binding.sequence.map((part) => part.stroke.name)) ?? []
    onCleanup(() => {
      offLayer()
      offKeymap()
    })

    return (
      <OpencodeKeymapProvider keymap={keymap}>
        <box />
      </OpencodeKeymapProvider>
    )
  }

  const app = await testRender(() => <Harness />)
  try {
    expect(sequences).toEqual({
      up: [["pageup"]],
      down: [["pagedown"]],
    })
  } finally {
    app.renderer.destroy()
  }
})

test("mode-less bindings stay active when opencode mode changes", async () => {
  const counts: Record<string, Record<string, number>> = {}

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const config = createResolvedKeymapConfig()
    const offKeymap = registerOpencodeKeymap(keymap, renderer, config)
    const offGlobal = keymap.registerLayer({
      commands: [
        { name: "session.list", run() {} },
        { name: "session.new", run() {} },
        { name: "session.page.up", run() {} },
        { name: "session.first", run() {} },
      ],
      bindings: config.keybinds.gather("test.global", [
        "session.list",
        "session.new",
        "session.page.up",
        "session.first",
      ]),
    })
    const offBase = keymap.registerLayer({
      mode: OPENCODE_BASE_MODE,
      commands: [{ name: "model.list", run() {} }],
      bindings: config.keybinds.gather("test.base", ["model.list"]),
    })
    const activeCounts = () =>
      Object.fromEntries(
        Array.from(
          keymap.getCommandBindings({
            visibility: "active",
            commands: ["session.list", "session.new", "session.page.up", "session.first", "model.list"],
          }),
          ([command, bindings]) => [command, bindings.length],
        ),
      )

    counts.base = activeCounts()
    const popQuestion = getOpencodeModeStack(keymap).push("question")
    counts.question = activeCounts()
    popQuestion()
    const popAutocomplete = getOpencodeModeStack(keymap).push("autocomplete")
    counts.autocomplete = activeCounts()
    popAutocomplete()

    onCleanup(() => {
      offBase()
      offGlobal()
      offKeymap()
    })

    return (
      <OpencodeKeymapProvider keymap={keymap}>
        <box />
      </OpencodeKeymapProvider>
    )
  }

  const app = await testRender(() => <Harness />)
  try {
    expect(counts).toEqual({
      base: { "session.list": 2, "session.new": 2, "session.page.up": 2, "session.first": 2, "model.list": 2 },
      question: { "session.list": 2, "session.new": 2, "session.page.up": 2, "session.first": 2, "model.list": 0 },
      autocomplete: {
        "session.list": 2,
        "session.new": 2,
        "session.page.up": 2,
        "session.first": 2,
        "model.list": 0,
      },
    })
  } finally {
    app.renderer.destroy()
  }
})

test("session_interrupt defaults to single escape and slash aliases resolve without leading-slash mismatch", async () => {
  expect(TuiKeybind.defaultValue("session_interrupt")).toBe("escape")

  let aliases: Record<string, string[] | undefined> = {}
  const ran: string[] = []

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const config = createResolvedKeymapConfig()
    const offKeymap = registerOpencodeKeymap(keymap, renderer, config)
    const offLayer = keymap.registerLayer({
      commands: [
        { namespace: "palette", name: "model.list", slashName: "models", slashAliases: ["model", "mo"], run: () => { ran.push("model") } },
        { namespace: "palette", name: "session.list", slashName: "sessions", slashAliases: ["resume", "continue"], run: () => { ran.push("resume") } },
        { namespace: "palette", name: "mcp.list", slashName: "connectors", slashAliases: ["mcps", "mcp"], run: () => { ran.push("mcp") } },
        { namespace: "palette", name: "session.new", slashName: "new", slashAliases: ["clear"], run: () => { ran.push("clear") } },
        { namespace: "palette", name: "session.usage", slashName: "usage", slashAliases: ["cost"], run: () => { ran.push("cost") } },
        { namespace: "palette", name: "opencode.status", slashName: "status", slashAliases: ["doctor"], run: () => { ran.push("doctor") } },
      ],
    })
    onCleanup(() => {
      offLayer()
      offKeymap()
    })

    function Probe() {
      const slashes = useCommandSlashes()
      aliases = Object.fromEntries(slashes().map((entry) => [entry.display, entry.aliases]))
      for (const query of ["model", "resume", "mcp", "clear", "cost", "doctor"]) {
        const hit = slashes().find(
          (entry) =>
            entry.display.trim().toLowerCase() === "/" + query ||
            Boolean(entry.aliases?.some((a) => a.replace(/^\//, "").toLowerCase() === query)),
        )
        hit?.onSelect?.()
      }
      return <box />
    }

    return (
      <OpencodeKeymapProvider keymap={keymap}>
        <Probe />
      </OpencodeKeymapProvider>
    )
  }

  const app = await testRender(() => <Harness />)
  try {
    expect(aliases["/usage"]).toEqual(["/cost"])
    expect(aliases["/status"]).toEqual(["/doctor"])
    expect(ran).toEqual(["model", "resume", "mcp", "clear", "cost", "doctor"])
  } finally {
    app.renderer.destroy()
  }
})

test("ctrl+g belongs exclusively to editor_open and ctrl+s defaults to prompt_stash", () => {
  expect(TuiKeybind.defaultValue("editor_open")).toBe("ctrl+g,<leader>e")
  expect(TuiKeybind.defaultValue("messages_first")).toBe("home,<leader>home")
  expect(String(TuiKeybind.defaultValue("messages_first"))).not.toContain("ctrl+g")
  expect(TuiKeybind.defaultValue("prompt_stash")).toBe("ctrl+s")
})
