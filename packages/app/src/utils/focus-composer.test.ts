import { afterEach, describe, expect, test } from "bun:test"
import { FOCUS_COMPOSER_EVENT, focusActiveComposer, installFocusComposerListener } from "./focus-composer"

afterEach(() => {
  document.body.innerHTML = ""
})

describe("focusActiveComposer", () => {
  test("focuses the active contenteditable prompt-input and ignores hidden ones", () => {
    const hidden = document.createElement("div")
    hidden.setAttribute("data-component", "prompt-input")
    hidden.setAttribute("contenteditable", "true")
    hidden.hidden = true

    const active = document.createElement("div")
    active.setAttribute("data-component", "prompt-input")
    active.setAttribute("contenteditable", "true")
    active.textContent = "hello"

    document.body.append(hidden, active)

    expect(focusActiveComposer(document)).toBe(true)
    expect(document.activeElement).toBe(active)
  })

  test("falls back to home copartner composer input when session prompt is absent", () => {
    const input = document.createElement("input")
    input.setAttribute("data-action", "copartner-composer-input")
    input.value = "draft task"
    document.body.append(input)

    expect(focusActiveComposer(document)).toBe(true)
    expect(document.activeElement).toBe(input)
  })

  test("listens for praex:focus-composer and cleans up cleanly", () => {
    const input = document.createElement("input")
    input.setAttribute("data-action", "copartner-composer-input")
    document.body.append(input)

    const stop = installFocusComposerListener(window, document)
    window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT))
    expect(document.activeElement).toBe(input)

    input.blur()
    stop()
    window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT))
    expect(document.activeElement).not.toBe(input)
  })
})
