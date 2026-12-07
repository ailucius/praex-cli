export type LazyLoadNotice = {
  message: string
  actionLabel: string
  onAction: () => void
}

const MESSAGES = [
  "Failed to fetch dynamically imported module", // Chromium
  "Importing a module script failed", // Safari
  "error loading dynamically imported module", // Firefox
]

export function isLazyLoadFailure(reason: unknown): boolean {
  if (typeof reason !== "object" || reason === null) return false
  const message = (reason as { message?: unknown }).message
  if (typeof message !== "string") return false
  return MESSAGES.some((item) => message.includes(item))
}

/**
 * Listens for failed dynamic imports (a lazy chunk that cannot be fetched) and
 * calls `show` once per install with a Reload action. Any other unhandled
 * rejection is left untouched. Returns the uninstall function.
 */
export function installLazyLoadNotice(
  show: (notice: LazyLoadNotice) => void,
  text: { message?: string; actionLabel?: string } = {},
): () => void {
  let shown = false
  const notify = () => {
    if (shown) return
    shown = true
    show({
      message: text.message ?? "This part of Praex could not load. Reload to continue.",
      actionLabel: text.actionLabel ?? "Reload",
      onAction: () => location.reload(),
    })
  }
  const onPreload = (event: Event) => {
    event.preventDefault()
    notify()
  }
  const onRejection = (event: PromiseRejectionEvent) => {
    if (!isLazyLoadFailure(event.reason)) return
    event.preventDefault()
    notify()
  }
  window.addEventListener("vite:preloadError", onPreload)
  window.addEventListener("unhandledrejection", onRejection)
  return () => {
    window.removeEventListener("vite:preloadError", onPreload)
    window.removeEventListener("unhandledrejection", onRejection)
  }
}
