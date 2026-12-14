import { describe, expect, test } from "bun:test"
import {
  hasOpenPermissionOverlay,
  isEditablePermissionTarget,
  OPEN_PERMISSION_OVERLAY_SELECTOR,
  resolvePermissionKey,
  shouldAutoFocusPermissionDock,
} from "./session-permission-keys"

describe("resolvePermissionKey", () => {
  test("maps single-key shortcuts when unguarded and allow-always is available", () => {
    const base = { guarded: false, canAlways: true }
    expect(resolvePermissionKey({ ...base, key: "1" })).toBe("once")
    expect(resolvePermissionKey({ ...base, key: "y" })).toBe("once")
    expect(resolvePermissionKey({ ...base, key: "Y" })).toBe("once")
    expect(resolvePermissionKey({ ...base, key: "2" })).toBe("always")
    expect(resolvePermissionKey({ ...base, key: "a" })).toBe("always")
    expect(resolvePermissionKey({ ...base, key: "A" })).toBe("always")
    expect(resolvePermissionKey({ ...base, key: "3" })).toBe("reject")
    expect(resolvePermissionKey({ ...base, key: "n" })).toBe("reject")
    expect(resolvePermissionKey({ ...base, key: "N" })).toBe("reject")
    expect(resolvePermissionKey({ ...base, key: "Escape" })).toBe("reject")
  })

  test("ignores allow-always shortcuts when canAlways is false", () => {
    const base = { guarded: false, canAlways: false }
    expect(resolvePermissionKey({ ...base, key: "2" })).toBeUndefined()
    expect(resolvePermissionKey({ ...base, key: "a" })).toBeUndefined()
    expect(resolvePermissionKey({ ...base, key: "1" })).toBe("once")
    expect(resolvePermissionKey({ ...base, key: "3" })).toBe("reject")
  })

  test("blocks single-key approve shortcuts when destructive guard is active while keeping deny active", () => {
    const guarded = { guarded: true, canAlways: true }
    expect(resolvePermissionKey({ ...guarded, key: "1" })).toBeUndefined()
    expect(resolvePermissionKey({ ...guarded, key: "y" })).toBeUndefined()
    expect(resolvePermissionKey({ ...guarded, key: "Y" })).toBeUndefined()
    expect(resolvePermissionKey({ ...guarded, key: "2" })).toBeUndefined()
    expect(resolvePermissionKey({ ...guarded, key: "a" })).toBeUndefined()
    expect(resolvePermissionKey({ ...guarded, key: "A" })).toBeUndefined()
    expect(resolvePermissionKey({ ...guarded, key: "3" })).toBe("reject")
    expect(resolvePermissionKey({ ...guarded, key: "n" })).toBe("reject")
    expect(resolvePermissionKey({ ...guarded, key: "Escape" })).toBe("reject")
  })

  test("ignores modified, composing, repeated, or unrelated keys", () => {
    const base = { guarded: false, canAlways: true }
    expect(resolvePermissionKey({ ...base, key: "1", ctrlKey: true })).toBeUndefined()
    expect(resolvePermissionKey({ ...base, key: "y", metaKey: true })).toBeUndefined()
    expect(resolvePermissionKey({ ...base, key: "3", altKey: true })).toBeUndefined()
    expect(resolvePermissionKey({ ...base, key: "Escape", metaKey: true })).toBeUndefined()
    expect(resolvePermissionKey({ ...base, key: "1", isComposing: true })).toBeUndefined()
    expect(resolvePermissionKey({ ...base, key: "1", keyCode: 229 })).toBeUndefined()
    expect(resolvePermissionKey({ ...base, key: "Escape", keyCode: 229 })).toBeUndefined()
    expect(resolvePermissionKey({ ...base, key: "1", repeat: true })).toBeUndefined()
    for (const key of ["Enter", " ", "Tab", "4", "0", "x", "ArrowDown"]) {
      expect(resolvePermissionKey({ ...base, key })).toBeUndefined()
    }
  })
})

describe("isEditablePermissionTarget", () => {
  test("detects text inputs, textareas, selects, and contenteditable targets", () => {
    expect(isEditablePermissionTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true)
    expect(isEditablePermissionTarget({ tagName: "textarea" } as unknown as EventTarget)).toBe(true)
    expect(isEditablePermissionTarget({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true)
    expect(isEditablePermissionTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)).toBe(true)
    expect(
      isEditablePermissionTarget({
        tagName: "SPAN",
        closest: (selector: string) => (selector.includes("contenteditable") ? {} : null),
      } as unknown as EventTarget),
    ).toBe(true)
  })

  test("allows shortcuts when focus is on buttons, non-editable nodes, or empty", () => {
    expect(isEditablePermissionTarget(null)).toBe(false)
    expect(isEditablePermissionTarget(undefined)).toBe(false)
    expect(
      isEditablePermissionTarget({ tagName: "BUTTON", closest: () => null } as unknown as EventTarget),
    ).toBe(false)
    expect(isEditablePermissionTarget({ tagName: "DIV", closest: () => null } as unknown as EventTarget)).toBe(false)
  })
})

describe("hasOpenPermissionOverlay", () => {
  test("detects open Kobalte menu, listbox, and popper overlays", () => {
    const matchedSelectors: string[] = []
    const openDoc = {
      querySelector: (selector: string) => {
        matchedSelectors.push(selector)
        return {} as Element
      },
    }
    const closedDoc = { querySelector: () => null }

    expect(hasOpenPermissionOverlay(openDoc)).toBe(true)
    expect(matchedSelectors).toEqual([OPEN_PERMISSION_OVERLAY_SELECTOR])
    expect(hasOpenPermissionOverlay(closedDoc)).toBe(false)
    expect(hasOpenPermissionOverlay(null)).toBe(false)
  })
})

describe("shouldAutoFocusPermissionDock", () => {
  test("allows auto-focus only when activeElement is absent, document.body, or inside the dock", () => {
    const body = { id: "body" } as unknown as Element
    const insideButton = { id: "inside" } as unknown as Element
    const outsideInput = { id: "outside" } as unknown as Element
    const dock = {
      contains: (node: Node | null) => node === (insideButton as unknown as Node),
    }

    expect(shouldAutoFocusPermissionDock(null, body, dock)).toBe(true)
    expect(shouldAutoFocusPermissionDock(body, body, dock)).toBe(true)
    expect(shouldAutoFocusPermissionDock(insideButton, body, dock)).toBe(true)
    expect(shouldAutoFocusPermissionDock(outsideInput, body, dock)).toBe(false)
  })
})
