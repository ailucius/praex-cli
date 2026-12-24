import type { CliRenderer, KeyEvent, PasteEvent } from "@opentui/core"

const known = new WeakMap<CliRenderer, ReturnType<typeof listen>>()

/** What is typed between the terminal being taken over and the prompt being there, kept for the prompt. */
export function earlyKeys(renderer: CliRenderer) {
  const found = known.get(renderer)
  if (found) return found
  const keys = listen(renderer)
  known.set(renderer, keys)
  return keys
}

/** Puts what was typed early into the prompt, and sends it when Enter came last. */
export function fillEarlyKeys(
  renderer: CliRenderer,
  prompt: { set(prompt: { input: string; parts: [] }): void; submit(): void },
) {
  const typed = earlyKeys(renderer).take()
  if (!typed.text) return
  prompt.set({ input: typed.text, parts: [] })
  if (typed.enter) queueMicrotask(() => prompt.submit())
}

function listen(renderer: CliRenderer) {
  let text = ""
  let enter = false
  let taken = false
  let last = 0
  const add = (more: string) => {
    if (enter) text += "\n"
    enter = false
    text += more
  }
  renderer.keyInput.on("keypress", (key: KeyEvent) => {
    last = Date.now()
    if (taken || renderer.currentFocusedRenderable || key.ctrl || key.meta || key.super || key.hyper) return
    if (["return", "enter", "kpenter", "linefeed"].includes(key.name)) enter = text.length > 0
    else if (key.name === "backspace") {
      if (enter) enter = false
      else text = Array.from(text).slice(0, -1).join("")
    } else if (key.sequence && key.sequence.charCodeAt(0) >= 32 && key.sequence.charCodeAt(0) !== 127) add(key.sequence)
  })
  renderer.keyInput.on("paste", (event: PasteEvent) => {
    last = Date.now()
    if (!taken && !renderer.currentFocusedRenderable) add(new TextDecoder().decode(event.bytes))
  })
  return {
    /** The text so far, and whether Enter came last. Once: the prompt gets the keys itself from here on. */
    take() {
      const result = taken ? { text: "", enter: false } : { text, enter }
      taken = true
      return result
    },
    /** Milliseconds since the last key. */
    idle: () => Date.now() - last,
  }
}
