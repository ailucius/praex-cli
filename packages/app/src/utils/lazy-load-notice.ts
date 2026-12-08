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

let regions = 0

/** A toast region calls this on mount; the returned function clears it on cleanup. */
export function markToastRegionMounted(): () => void {
  regions++
  let done = false
  return () => {
    if (done) return
    done = true
    regions--
  }
}

/**
 * Listens for failed dynamic imports (a lazy chunk that cannot be fetched) and
 * calls `show` once per install with a Reload action. It only acts while a
 * toast region is mounted, so a failure the user could not see is never
 * suppressed. `vite:preloadError` is never prevented: the import then rejects
 * with its original error, which reaches `unhandledrejection`. Any other
 * unhandled rejection is left untouched. Returns the uninstall function.
 * `text` is read at show time, so a locale switch is honoured.
 */
export function installLazyLoadNotice(
  show: (notice: LazyLoadNotice) => void,
  text: () => { message?: string; actionLabel?: string } = () => ({}),
): () => void {
  let shown = false
  const notify = () => {
    if (shown) return
    shown = true
    const t = text()
    show({
      message: t.message ?? "This part of Praex could not load. Reload to continue.",
      actionLabel: t.actionLabel ?? "Reload",
      onAction: () => location.reload(),
    })
  }
  const onPreload = () => {
    if (regions === 0) return
    notify()
  }
  const onRejection = (event: PromiseRejectionEvent) => {
    if (regions === 0) return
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
