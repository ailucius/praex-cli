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
 * suppressed. Only the rejection that showed the notice is cancelled; later
 * failures show nothing more and reach the console. If `show` throws, the
 * error is logged and the next failure tries again. `vite:preloadError` is
 * never prevented: the import then rejects with its original error, which
 * reaches `unhandledrejection`. Any other unhandled rejection is left
 * untouched. Returns the uninstall function. `text` is read at show time, so a
 * locale switch is honoured.
 */
export function installLazyLoadNotice(
  show: (notice: LazyLoadNotice) => void,
  text: () => { message?: string; actionLabel?: string } = () => ({}),
): () => void {
  let shown = false
  // True only when this call showed the notice.
  const notify = () => {
    if (shown) return false
    try {
      const t = text()
      show({
        message: t.message ?? "This part of Praex could not load. Reload to continue.",
        actionLabel: t.actionLabel ?? "Reload",
        onAction: () => location.reload(),
      })
    } catch (error) {
      console.error("Could not show the load failure notice", error)
      return false
    }
    shown = true
    return true
  }
  const onPreload = () => {
    if (regions === 0) return
    notify()
  }
  const onRejection = (event: PromiseRejectionEvent) => {
    if (regions === 0) return
    if (!isLazyLoadFailure(event.reason)) return
    if (notify()) event.preventDefault()
  }
  window.addEventListener("vite:preloadError", onPreload)
  window.addEventListener("unhandledrejection", onRejection)
  return () => {
    window.removeEventListener("vite:preloadError", onPreload)
    window.removeEventListener("unhandledrejection", onRejection)
  }
}
