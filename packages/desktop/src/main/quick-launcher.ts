export const DEFAULT_QUICK_LAUNCHER_ACCELERATORS = ["CommandOrControl+Shift+Space", "Alt+Space"] as const

export type QuickLauncherGateInput = {
  isPackaged: boolean
  testOnboarding: boolean
  env?: Record<string, string | undefined>
}

export type QuickLauncherWindow = {
  isDestroyed(): boolean
  isVisible(): boolean
  isMinimized(): boolean
  isFocused(): boolean
  restore(): void
  show(): void
  focus(): void
  hide(): void
  minimize(): void
}

export type QuickLauncherShortcutApi = {
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
  unregisterAll(): void
}

export type QuickLauncherHandle = {
  readonly active: boolean
  readonly accelerator: string | null
  destroy: () => void
}

export type ToggleQuickLauncherWindowOptions<TWindow extends QuickLauncherWindow> = {
  platform: string
  hideOnToggle?: boolean
  getWindow: () => TWindow | null | undefined
  createWindow: () => TWindow | null | undefined
  onFocusComposer?: (win: TWindow) => void
}

export type CreateQuickLauncherOptions<TWindow extends QuickLauncherWindow> = QuickLauncherGateInput &
  ToggleQuickLauncherWindowOptions<TWindow> & {
    accelerators?: readonly string[]
    globalShortcut: QuickLauncherShortcutApi
  }

const NOOP_HANDLE: QuickLauncherHandle = {
  active: false,
  accelerator: null,
  destroy() {},
}

/**
 * Only register the native OS global quick-launcher shortcut for packaged desktop builds
 * outside onboarding tests, smoke tests, and explicit opt-out flags.
 */
export function shouldRegisterQuickLauncher(input: QuickLauncherGateInput): boolean {
  if (!input.isPackaged) return false
  if (input.testOnboarding) return false
  if (input.env?.PRAEX_DISABLE_GLOBAL_SHORTCUT === "1") return false
  if (input.env?.PRAEX_SMOKE === "1") return false
  if (input.env?.PRAEX_QUICK_LAUNCHER_SHORTCUT?.trim().toLowerCase() === "none") return false
  return true
}

export function resolveQuickLauncherAccelerators(
  env?: Record<string, string | undefined>,
  explicit?: readonly string[],
): string[] {
  const configured = env?.PRAEX_QUICK_LAUNCHER_SHORTCUT?.trim()
  const raw =
    configured && configured.toLowerCase() !== "none"
      ? configured.split(",")
      : explicit && explicit.length > 0
        ? explicit
        : DEFAULT_QUICK_LAUNCHER_ACCELERATORS

  const result: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

/**
 * Summon/dismiss toggle for the main Praex window:
 * - Visible + unminimized + focused -> hide (macOS or tray resident) or minimize.
 * - Hidden, minimized, unfocused, or missing -> restore/create, show, focus, and trigger composer focus.
 */
export function toggleQuickLauncherWindow<TWindow extends QuickLauncherWindow>(
  options: ToggleQuickLauncherWindowOptions<TWindow>,
): "focused" | "hidden" | "minimized" | "noop" {
  const existing = options.getWindow()
  if (existing && !existing.isDestroyed() && existing.isVisible() && !existing.isMinimized() && existing.isFocused()) {
    if (options.platform === "darwin" || options.hideOnToggle) {
      existing.hide()
      return "hidden"
    }
    existing.minimize()
    return "minimized"
  }

  const win = existing && !existing.isDestroyed() ? existing : options.createWindow()
  if (!win || win.isDestroyed()) return "noop"

  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()

  try {
    options.onFocusComposer?.(win)
  } catch {}

  return "focused"
}

/**
 * Registers the native OS quick-launcher shortcut defensively so Wayland/headless environments
 * never throw, reject, or log console errors.
 */
export function createQuickLauncher<TWindow extends QuickLauncherWindow>(
  options: CreateQuickLauncherOptions<TWindow>,
): QuickLauncherHandle {
  if (!shouldRegisterQuickLauncher(options)) return NOOP_HANDLE

  const candidates = resolveQuickLauncherAccelerators(options.env, options.accelerators)
  if (candidates.length === 0) return NOOP_HANDLE

  const onTrigger = () => {
    try {
      toggleQuickLauncherWindow(options)
    } catch {}
  }

  let registered: string | null = null
  for (const accelerator of candidates) {
    try {
      if (options.globalShortcut.register(accelerator, onTrigger)) {
        registered = accelerator
        break
      }
    } catch {
      // Wayland, headless Xvfb, or OS-reserved bindings can reject or throw; try next candidate quietly.
    }
  }

  if (!registered) return NOOP_HANDLE

  let destroyed = false
  const boundAccelerator = registered
  return {
    active: true,
    accelerator: boundAccelerator,
    destroy() {
      if (destroyed) return
      destroyed = true
      try {
        options.globalShortcut.unregister(boundAccelerator)
      } catch {}
      try {
        options.globalShortcut.unregisterAll()
      } catch {}
    },
  }
}
