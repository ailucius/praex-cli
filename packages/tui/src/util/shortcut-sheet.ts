import { stringifyKeyStroke } from "@opentui/keymap"
import { leaderDisplay } from "../keymap"

// The `?` shortcut sheet: three groups of keys in plain words. Every key that can be rebound is read
// from the resolved key bindings (the defaults in config/keybind.ts with the user's tui.json overrides
// on top), so the sheet cannot name a key that does something else. A command the user has bound to
// "none" drops out of the sheet. The few keys typed into the composer itself (/ @ !) are fixed in the
// composer and listed as they are. Labels stay short: the three columns fit a 100 column terminal.

export type ShortcutRow = { key: string; label: string }
export type ShortcutGroup = { title: string; rows: ShortcutRow[] }

type Lookup = Parameters<typeof leaderDisplay>[0]["keybinds"]
type Item = { command: string; label: string } | { key: string; label: string }

export const SHORTCUT_SHEET: { title: string; items: Item[] }[] = [
  {
    title: "Writing",
    items: [
      { key: "/", label: "Commands" },
      { key: "@", label: "Files" },
      { key: "!", label: "Shell command" },
      { command: "input.newline", label: "New line" },
      { command: "prompt.paste", label: "Paste" },
      { command: "prompt.editor", label: "Write in editor" },
      { command: "prompt.history.previous", label: "Earlier prompts" },
      { command: "input.undo", label: "Undo typing" },
      { command: "prompt.clear", label: "Clear the prompt" },
      { command: "prompt.stash", label: "Set prompt aside" },
    ],
  },
  {
    title: "Session",
    items: [
      { command: "session.new", label: "New session" },
      { command: "session.list", label: "Switch session" },
      { command: "session.interrupt", label: "Stop the response" },
      { command: "session.toggle.activity", label: "Expand activity" },
      { command: "session.background", label: "Run in background" },
      { command: "session.compact", label: "Compact session" },
      { command: "session.undo", label: "Undo last message" },
      { command: "session.redo", label: "Redo" },
      { command: "session.timeline", label: "Timeline" },
      { command: "messages.copy", label: "Copy a message" },
      { command: "session.page.up", label: "Scroll up" },
      { command: "session.page.down", label: "Scroll down" },
      { command: "app.exit", label: "Exit" },
    ],
  },
  {
    title: "Modes and models",
    items: [
      { command: "permission.mode.cycle", label: "Manual, auto, plan" },
      { command: "agent.cycle", label: "Next agent" },
      { command: "agent.list", label: "Agents" },
      { command: "model.list", label: "Models" },
      { command: "model.cycle_recent", label: "Next recent model" },
      { command: "variant.cycle", label: "Thinking effort" },
      { command: "opencode.status", label: "Status" },
      { command: "theme.switch", label: "Themes" },
      { command: "command.palette.show", label: "All commands" },
      { command: "help.show", label: "Help" },
    ],
  },
]

// Key names as the rest of the app prints them (see formatOptions in keymap.tsx).
const SHOWN: Record<string, string> = {
  return: "enter",
  escape: "esc",
  pageup: "pgup",
  pagedown: "pgdn",
  delete: "del",
  meta: "alt",
}

/** The first key bound to a command, as text ("ctrl+x n"), or undefined when it has no key. */
export function keyText(keybinds: Lookup, command: string) {
  const key = keybinds.get(command)[0]?.key
  if (!key) return
  if (typeof key !== "string") return stringifyKeyStroke(key)
  const first = key.split(",")[0]?.trim()
  if (!first || first === "none") return
  return first
    .replace(/<leader>/g, `${leaderDisplay({ keybinds })} `)
    .replace(/[a-z]+/gi, (word) => SHOWN[word.toLowerCase()] ?? word)
    .trim()
}

export function shortcutSheet(keybinds: Lookup): ShortcutGroup[] {
  return SHORTCUT_SHEET.map((group) => ({
    title: group.title,
    rows: group.items.flatMap((item) => {
      const key = "key" in item ? item.key : keyText(keybinds, item.command)
      return key ? [{ key, label: item.label }] : []
    }),
  }))
}
