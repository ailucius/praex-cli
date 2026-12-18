// Pure helpers for the line under the prompt (15 Dec design). Kept free of Solid/opentui so they can be
// unit tested.

export type KeyHint = { key: string; label: string }

// What the input takes, on the left of the start screen's hint line: "@ file   ! shell   / commands".
export const INPUT_HINTS: readonly KeyHint[] = [
  { key: "@", label: "file" },
  { key: "!", label: "shell" },
  { key: "/", label: "commands" },
]

// The keys on the right of the line under the prompt: what you can do from here, nothing more. On the
// start screen the palette key stands alone (the left side already says "/ commands").
export function promptKeys(input: {
  home: boolean
  shell: boolean
  busy: boolean
  typed: boolean
  queued: number
  paletteKey: string
  historyKey: string
}): KeyHint[] {
  if (input.shell) return [{ key: "esc", label: "to exit shell mode" }]
  if (input.busy) {
    if (input.typed) return [{ key: "enter", label: "to queue" }]
    if (input.queued > 0) return [{ key: input.historyKey, label: "to edit queued" }]
    return []
  }
  if (!input.paletteKey) return []
  return [{ key: input.paletteKey, label: input.home ? "" : "commands" }]
}

// The narrowest session title worth showing; below this it is left out.
const MIN_TITLE = 12

// The cells left for the session title on the line under the prompt, after the status on the left and
// the keys on the right (8 cells of page and line padding, a 3-cell gap on each side of the title); 0
// when it does not fit a useful length. The status and the keys always win.
export function titleRoom(input: { width: number; left: number; right: number }): number {
  const room = input.width - 8 - input.left - input.right - 6
  return room >= MIN_TITLE ? room : 0
}

// 18 Dec: with the allowance note on, the line under the prompt was cut in the middle of a word ("15% of
// today's allowa") and the context meter fell off the end. The line now keeps whole items only. When it does
// not fit, an item first takes its short form (the mode loses its key hint), then items go, least needed
// first. The mode goes last: it says whether tools run without asking.
const STATUS_ITEM_GAP = 3
const DROP_FIRST = ["context", "background", "agents", "queued", "allowance", "mcp", "needs-you", "mode"]

export function fitStatus<T extends { id: string; label: string; short?: string }>(input: {
  width: number
  model: string
  items: readonly T[]
  right: number
}): T[] {
  // 8 cells of page and line padding and a 3-cell gap before the keys, as in titleRoom
  const room = input.width - 8 - input.right - 3
  const kept = [...input.items]
  const length = () => input.model.length + kept.reduce((n, item) => n + STATUS_ITEM_GAP + item.label.length, 0)
  for (let i = 0; i < kept.length && length() > room; i++) {
    const short = kept[i]!.short
    if (short !== undefined && short.length < kept[i]!.label.length) kept[i] = { ...kept[i]!, label: short }
  }
  // an item this list does not know (a plugin's) goes before the known ones
  const rank = (id: string) => DROP_FIRST.indexOf(id)
  while (kept.length > 0 && length() > room) {
    let drop = 0
    for (let i = 1; i < kept.length; i++) if (rank(kept[i]!.id) < rank(kept[drop]!.id)) drop = i
    kept.splice(drop, 1)
  }
  return kept
}

