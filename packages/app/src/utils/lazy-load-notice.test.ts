import { afterEach, describe, expect, test } from "bun:test"
import { installLazyLoadNotice, isLazyLoadFailure, markToastRegionMounted } from "./lazy-load-notice"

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
  let region: (() => void) | undefined
  afterEach(() => {
    off?.()
    region?.()
    region = undefined
  })

  test("a failure with no toast region mounted is not prevented and shows nothing", () => {
    let calls = 0
    off = installLazyLoadNotice(() => calls++)
    const a = rejection(new TypeError("Failed to fetch dynamically imported module: https://x/a.js"))
    const b = preload(new Error("Unable to preload CSS"))
    expect(a.defaultPrevented).toBe(false)
    expect(b.defaultPrevented).toBe(false)
    expect(calls).toBe(0)
  })

  test("after the region unmounts the failure is no longer handled", () => {
    let calls = 0
    off = installLazyLoadNotice(() => calls++)
    markToastRegionMounted()()
    const a = rejection(new TypeError("Importing a module script failed."))
    expect(a.defaultPrevented).toBe(false)
    expect(calls).toBe(0)
  })

  test("two failures in a row show one notice with the Reload action", () => {
    region = markToastRegionMounted()
    const shown: { message: string; actionLabel: string; onAction: () => void }[] = []
    off = installLazyLoadNotice((notice) => shown.push(notice))
    const first = rejection(new TypeError("Failed to fetch dynamically imported module: https://x/a.js"))
    const second = preload(new Error("Unable to preload CSS"))
    expect(first.defaultPrevented).toBe(true)
    // vite:preloadError is never prevented, so the import rejects with its original error
    expect(second.defaultPrevented).toBe(false)
    expect(shown).toHaveLength(1)
    expect(shown[0].message).toBe(TEXT)
    expect(shown[0].actionLabel).toBe("Reload")
    expect(typeof shown[0].onAction).toBe("function")
  })

  test("vite:preloadError alone shows one notice and is not prevented", () => {
    region = markToastRegionMounted()
    let calls = 0
    off = installLazyLoadNotice(() => calls++)
    expect(preload(new Error("x")).defaultPrevented).toBe(false)
    preload(new Error("y"))
    expect(calls).toBe(1)
  })

  test("text is read at show time", () => {
    region = markToastRegionMounted()
    let label = "Reload"
    const shown: { actionLabel: string }[] = []
    off = installLazyLoadNotice(
      (notice) => shown.push(notice),
      () => ({ actionLabel: label }),
    )
    label = "Neu laden"
    rejection(new TypeError("Importing a module script failed."))
    expect(shown[0].actionLabel).toBe("Neu laden")
  })

  test("the action reloads the page", () => {
    region = markToastRegionMounted()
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
    region = markToastRegionMounted()
    let calls = 0
    off = installLazyLoadNotice(() => calls++)
    const event = rejection(new Error("boom"))
    expect(event.defaultPrevented).toBe(false)
    expect(calls).toBe(0)
  })

  test("uninstall removes both listeners", () => {
    region = markToastRegionMounted()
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
