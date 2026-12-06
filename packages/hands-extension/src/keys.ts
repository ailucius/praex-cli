const fail = (message: string) => Object.assign(new Error(message), { code: "failed" })

export const MODIFIERS: Record<string, { bit: number; key: string; code: string; vk: number }> = {
  alt: { bit: 1, key: "Alt", code: "AltLeft", vk: 18 },
  option: { bit: 1, key: "Alt", code: "AltLeft", vk: 18 },
  control: { bit: 2, key: "Control", code: "ControlLeft", vk: 17 },
  ctrl: { bit: 2, key: "Control", code: "ControlLeft", vk: 17 },
  meta: { bit: 4, key: "Meta", code: "MetaLeft", vk: 91 },
  cmd: { bit: 4, key: "Meta", code: "MetaLeft", vk: 91 },
  command: { bit: 4, key: "Meta", code: "MetaLeft", vk: 91 },
  shift: { bit: 8, key: "Shift", code: "ShiftLeft", vk: 16 },
}

export type KeyDef = { key: string; code: string; vk: number; text?: string }
const NAMED: Record<string, KeyDef> = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
}

/** Editing commands a shortcut needs, since a synthetic key event alone does not run them. */
const COMMANDS: Record<string, string> = { a: "selectAll", c: "copy", x: "cut", v: "paste", z: "undo" }

export type Combo = { mods: (typeof MODIFIERS)[string][]; def: KeyDef; modifiers: number; commands?: string[] }

/** "Control+A" is modifiers and a key; a trailing "+" or "++" means the plus key itself. */
function splitCombo(combo: string): { names: string[]; last: string } {
  if (combo === "+") return { names: [], last: "+" }
  if (combo.endsWith("++")) return { names: combo.slice(0, -2).split("+").filter(Boolean), last: "+" }
  const i = combo.lastIndexOf("+")
  return i > 0 ? { names: combo.slice(0, i).split("+"), last: combo.slice(i + 1) } : { names: [], last: combo }
}

export function parseCombo(combo: string): Combo {
  const { names, last } = splitCombo(combo)
  const mods = names.map((n) => {
    const m = MODIFIERS[n.toLowerCase()]
    if (!m) throw fail(`Unknown key modifier ${JSON.stringify(n)}.`)
    return m
  })
  const named = NAMED[last.toLowerCase()]
  let def = named
  if (!def) {
    if ([...last].length !== 1) throw fail(`Unknown key ${JSON.stringify(last)}.`)
    const upper = last.toUpperCase()
    const letter = /^[a-z]$/i.test(last)
    const digit = /^[0-9]$/.test(last)
    def = { key: last, code: letter ? `Key${upper}` : digit ? `Digit${last}` : "", vk: letter || digit ? upper.charCodeAt(0) : 0, text: last }
  }
  const modifiers = mods.reduce((n, m) => n | m.bit, 0)
  const shortcut = mods.some((m) => m.bit !== 8)
  const commands = shortcut && COMMANDS[last.toLowerCase()] ? [COMMANDS[last.toLowerCase()]] : undefined
  return { mods, def: shortcut ? { ...def, text: undefined } : def, modifiers, commands }
}

export const parseKeys = (keys: unknown): Combo[] => {
  if (typeof keys !== "string" || !keys.trim()) throw fail("Give the keys to press, such as Enter or Control+A.")
  return keys.trim().split(/\s+/).map(parseCombo)
}

