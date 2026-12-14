export type PermissionDecision = "once" | "always" | "reject"

type EditableElementLike = {
  tagName?: string
  isContentEditable?: boolean
  closest?: (selector: string) => unknown
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"])

export const OPEN_PERMISSION_OVERLAY_SELECTOR = '[role="menu"], [role="listbox"], [data-kb-popper-content-wrapper]'

/** True when keyboard focus is inside a text input or editable surface where single-key shortcuts must not fire. */
export function isEditablePermissionTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") return false
  const el = target as EditableElementLike
  if (el.isContentEditable) return true
  if (typeof el.tagName === "string" && EDITABLE_TAGS.has(el.tagName.toUpperCase())) return true
  if (typeof el.closest === "function" && el.closest("input, textarea, select, [contenteditable='true']")) return true
  return false
}

/** True when a Kobalte menu, listbox, or popover overlay is open and should own keyboard input. */
export function hasOpenPermissionOverlay(doc: Pick<Document, "querySelector"> | null | undefined): boolean {
  if (!doc || typeof doc.querySelector !== "function") return false
  return Boolean(doc.querySelector(OPEN_PERMISSION_OVERLAY_SELECTOR))
}

/**
 * Only auto-focus the permission dock action when focus is idle (on body or absent)
 * or already inside the dock so focus is never stolen from active inputs or menus.
 */
export function shouldAutoFocusPermissionDock(
  active: Element | null | undefined,
  body: Element | null | undefined,
  dock: Pick<Node, "contains"> | null | undefined,
): boolean {
  if (!active || active === body) return true
  if (dock && typeof dock.contains === "function" && dock.contains(active)) return true
  return false
}

export type PermissionKeyInput = {
  key: string
  keyCode?: number
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  isComposing?: boolean
  repeat?: boolean
  guarded: boolean
  canAlways: boolean
}

/**
 * Resolves single-key shortcuts for an active permission prompt.
 *
 * - `1` / `y`: allow once (disabled when the destructive guard is active so risky actions cannot be approved by accident)
 * - `2` / `a`: allow for this project (only when `canAlways` is true and not guarded)
 * - `3` / `n` / `Escape`: deny (always available, including guarded prompts)
 */
export function resolvePermissionKey(input: PermissionKeyInput): PermissionDecision | undefined {
  if (input.isComposing || input.keyCode === 229 || input.repeat) return undefined
  if (input.ctrlKey || input.metaKey || input.altKey) return undefined

  if (input.key === "Escape") return "reject"

  const key = input.key.toLowerCase()
  if (key === "3" || key === "n") return "reject"

  // Guarded prompts require explicit confirmation via click or focused Enter/Space; single-key allow is disabled.
  if (input.guarded) return undefined

  if (key === "1" || key === "y") return "once"
  if ((key === "2" || key === "a") && input.canAlways) return "always"

  return undefined
}
