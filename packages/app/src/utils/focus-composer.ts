export const FOCUS_COMPOSER_EVENT = "praex:focus-composer"

const COMPOSER_SELECTORS = [
  '[data-component="prompt-input"][contenteditable="true"]',
  '[data-component="session-prompt-dock"] [contenteditable="true"]',
  '[data-action="copartner-composer-input"]',
  '[data-component="prompt-input"] textarea',
  '[data-component="prompt-input"] input',
] as const

function isFocusableComposer(el: HTMLElement): boolean {
  if (el.hidden) return false
  if (el.getAttribute("aria-hidden") === "true") return false
  if (el.closest('[aria-hidden="true"], [hidden], [inert]')) return false
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (el.disabled || el.readOnly) return false
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      const style = window.getComputedStyle(el)
      if (style.display === "none" || style.visibility === "hidden") return false
    } catch {}
  }
  return true
}

function moveCaretToEnd(el: HTMLElement, doc: Document) {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    try {
      const end = el.value.length
      el.setSelectionRange(end, end)
    } catch {}
    return
  }

  if (el.isContentEditable || el.getAttribute("contenteditable") === "true") {
    try {
      const selection = doc.getSelection?.()
      if (!selection) return
      const range = doc.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
      selection.removeAllRanges()
      selection.addRange(range)
    } catch {}
  }
}

export function focusActiveComposer(doc: Document = document): boolean {
  for (const selector of COMPOSER_SELECTORS) {
    const matches = doc.querySelectorAll<HTMLElement>(selector)
    for (const candidate of matches) {
      if (!isFocusableComposer(candidate)) continue
      try {
        candidate.focus({ preventScroll: false })
      } catch {
        candidate.focus()
      }
      moveCaretToEnd(candidate, doc)
      return true
    }
  }
  return false
}

export function installFocusComposerListener(
  target: Pick<Window, "addEventListener" | "removeEventListener"> = window,
  doc: Document = document,
): () => void {
  const handler = () => {
    focusActiveComposer(doc)
  }
  target.addEventListener(FOCUS_COMPOSER_EVENT, handler)
  return () => {
    target.removeEventListener(FOCUS_COMPOSER_EVENT, handler)
  }
}
