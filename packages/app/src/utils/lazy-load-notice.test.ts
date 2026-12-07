import { afterEach, describe, expect, test } from "bun:test"
import { installLazyLoadNotice, isLazyLoadFailure } from "./lazy-load-notice"

const TEXT = "This part of Praex could not load. Reload to continue."

describe("isLazyLoadFailure", () => {
  test("matches the browser messages of a failed dynamic import", () => {
    expect(isLazyLoadFailure(new TypeError("Failed to fetch dynamically imported module: https://x/a.js"))).toBe(true)
    expect(isLazyLoadFailure(new TypeError("Importing a module script failed."))).toBe(true)
    expect(isLazyLoadFailure(new TypeError("error loading dynamically imported module: https://x/a.js"))).toBe(true)
  })

  test("rejects everything else", () => {
    expect(isLazyLoadFailure(new Error("boom"))).toBe(false)
    expect(isLazyLoadFailure("boom")).toBe(false)
    expect(isLazyLoadFailure("Failed to fetch dynamically imported module")).toBe(false)
    expect(isLazyLoadFailure(undefined)).toBe(false)
    expect(isLazyLoadFailure(null)).toBe(false)
    expect(isLazyLoadFailure({})).toBe(false)
  })
})

function rejection(reason: unknown) {
  const event = new Event("unhandledrejection", { cancelable: true }) as Event & { reason: unknown }
  event.reason = reason
  window.dispatchEvent(event)
  return event
}

function preload(payload: unknown) {
  const event = new Event("vite:preloadError", { cancelable: true }) as Event & { payload: unknown }
  event.payload = payload
  window.dispatchEvent(event)
  return event
}

describe("installLazyLoadNotice", () => {
  let off: (() => void) | undefined
  afterEach(() => off?.())

  test("two failures in a row show one notice with the Reload action", () => {
    const shown: { message: string; actionLabel: string; onAction: () => void }[] = []
    off = installLazyLoadNotice((notice) => shown.push(notice))
    const first = rejection(new TypeError("Failed to fetch dynamically imported module: https://x/a.js"))
    const second = preload(new Error("Unable to preload CSS"))
    expect(first.defaultPrevented).toBe(true)
    expect(second.defaultPrevented).toBe(true)
    expect(shown).toHaveLength(1)
    expect(shown[0].message).toBe(TEXT)
    expect(shown[0].actionLabel).toBe("Reload")
    expect(typeof shown[0].onAction).toBe("function")
  })

  test("the action reloads the page", () => {
    const original = window.location
    let reloaded = 0
    Object.defineProperty(window, "location", { configurable: true, value: { reload: () => reloaded++ } })
    try {
      const shown: { onAction: () => void }[] = []
      off = installLazyLoadNotice((notice) => shown.push(notice))
      rejection(new TypeError("Importing a module script failed."))
      shown[0].onAction()
      expect(reloaded).toBe(1)
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original })
    }
  })

  test("an unrelated rejection is left alone", () => {
    let calls = 0
    off = installLazyLoadNotice(() => calls++)
    const event = rejection(new Error("boom"))
    expect(event.defaultPrevented).toBe(false)
    expect(calls).toBe(0)
  })

  test("uninstall removes both listeners", () => {
    let calls = 0
    const stop = installLazyLoadNotice(() => calls++)
    stop()
    off = undefined
    const a = rejection(new TypeError("Importing a module script failed."))
    const b = preload(new Error("x"))
    expect(a.defaultPrevented).toBe(false)
    expect(b.defaultPrevented).toBe(false)
    expect(calls).toBe(0)
  })
})
