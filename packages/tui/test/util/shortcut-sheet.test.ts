import { describe, expect, test } from "bun:test"
import { resolve } from "../../src/config"
import { TuiKeybind } from "../../src/config/keybind"
import { keyText, SHORTCUT_SHEET, shortcutSheet } from "../../src/util/shortcut-sheet"

const sheet = (keybinds: TuiKeybind.KeybindOverrides = {}) =>
  shortcutSheet(resolve({ keybinds }, { terminalSuspend: true }).keybinds)

const row = (groups: ReturnType<typeof shortcutSheet>, label: string) =>
  groups.flatMap((group) => group.rows).find((item) => item.label === label)

describe("shortcut sheet", () => {
  test("three groups in plain words", () => {
    expect(sheet().map((group) => group.title)).toEqual(["Writing", "Session", "Modes and models"])
  })

  test("keys come from the default bindings", () => {
    const groups = sheet()
    expect(row(groups, "New line")?.key).toBe("shift+enter")
    expect(row(groups, "New session")?.key).toBe("alt+n")
    expect(row(groups, "Switch session")?.key).toBe("alt+l")
    expect(row(groups, "Stop the response")?.key).toBe("esc")
    expect(row(groups, "Scroll up")?.key).toBe("pgup")
    // 18 Dec: tab no longer switches agents by default, so that row is not in the sheet
    expect(row(groups, "Next agent")).toBeUndefined()
    expect(row(groups, "Manual, auto, plan")?.key).toBe("shift+tab")
    expect(row(groups, "Thinking effort")?.key).toBe("ctrl+t")
    expect(row(groups, "Models")?.key).toBe("alt+p")
    expect(row(groups, "Commands")?.key).toBe("/")
  })

  test("the user's overrides change the sheet", () => {
    const groups = sheet({ model_list: "ctrl+o", leader: "ctrl+g", agent_cycle: ["f6", "tab"] })
    expect(row(groups, "Models")?.key).toBe("ctrl+o")
    expect(row(groups, "Compact session")?.key).toBe("ctrl+g c")
    expect(row(groups, "Next agent")?.key).toBe("f6")
  })

  test("a command without a key is left out", () => {
    expect(row(sheet(), "Help")).toBeUndefined()
    expect(row(sheet({ help_show: "f1" }), "Help")?.key).toBe("f1")
    expect(row(sheet({ session_new: "none" }), "New session")).toBeUndefined()
    expect(row(sheet({ session_new: false }), "New session")).toBeUndefined()
  })

  test("a key given as an object is spelled out", () => {
    const keybinds = resolve({ keybinds: { model_list: { name: "o", ctrl: true } } }, { terminalSuspend: true }).keybinds
    expect(keyText(keybinds, "model.list")).toBe("ctrl+o")
  })

  test("every command in the sheet is a real, bindable command", () => {
    const known = new Set<string>(Object.values(TuiKeybind.CommandMap))
    const commands = SHORTCUT_SHEET.flatMap((group) => group.items).flatMap((item) =>
      "command" in item ? [item.command] : [],
    )
    expect(commands.filter((command) => !known.has(command))).toEqual([])
  })
})

// 18 Dec: tab flipped the Plan agent on and off while shift+tab cycled manual, auto and plan, so two keys
// reached plan and tab looked like a model switch ("Plan · Velox IV"). Shift+tab is the one mode key now.
describe("mode and effort keys", () => {
  test("tab no longer switches agents by default; shift+tab changes the mode; ctrl+t the effort", async () => {
    const { Definitions } = await import("../../src/config/keybind")
    expect(Definitions.agent_cycle.default).toBe("none")
    expect(Definitions.permission_mode_cycle.default).toBe("shift+tab")
    expect(Definitions.variant_cycle.default).toBe("ctrl+t")
    expect(Definitions.variant_cycle.description).toBe("Cycle thinking effort")
    expect(Definitions.variant_list.description).toBe("Set thinking effort")
  })

  test("the sheet calls the effort key what the command is called", async () => {
    const { SHORTCUT_SHEET } = await import("../../src/util/shortcut-sheet")
    const rows = SHORTCUT_SHEET.flatMap((g) => g.items)
    expect(rows.find((r) => "command" in r && r.command === "variant.cycle")?.label).toBe("Thinking effort")
  })
})
