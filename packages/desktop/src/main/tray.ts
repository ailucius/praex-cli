import { join } from "node:path"
import type { MenuItemConstructorOptions } from "electron"

export type TrayImage = {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  resize(options: { width: number; height: number; quality?: "good" | "better" | "best" }): TrayImage
  setTemplateImage?(option: boolean): void
  toPNG?(): Buffer
  addRepresentation?(options: { scaleFactor: number; width?: number; height?: number; buffer?: Buffer }): void
}

export type TrayInstance = {
  setToolTip(tip: string): void
  setContextMenu(menu: unknown): void
  on(event: "click", listener: () => void): void
  isDestroyed?(): boolean
  destroy(): void
}

export type TrayElectron = {
  createTray: (icon: TrayImage) => TrayInstance
  buildMenu: (template: MenuItemConstructorOptions[]) => unknown
  loadImage: (path: string) => TrayImage
}

export type AppTrayHandle = {
  readonly active: boolean
  destroy: () => void
}

export type TrayGateInput = {
  isPackaged: boolean
  testOnboarding: boolean
  env?: Record<string, string | undefined>
}

export type TrayActions = {
  onOpen: () => void
  onOpenPilot?: () => void
  onNewSession: () => void
  onCheckForUpdates: () => void
  onQuit: () => void
  updaterEnabled?: boolean
}

export type CreateAppTrayOptions = TrayGateInput &
  TrayActions & {
    platform: string
    iconDirs: readonly string[]
    tooltip?: string
    electron: TrayElectron
  }

const NOOP_HANDLE: AppTrayHandle = {
  active: false,
  destroy() {},
}

/**
 * Only enable the native system tray for packaged desktop builds outside onboarding tests,
 * smoke tests, and explicit opt-out via PRAEX_DISABLE_TRAY=1.
 */
export function shouldCreateAppTray(input: TrayGateInput): boolean {
  if (!input.isPackaged) return false
  if (input.testOnboarding) return false
  if (input.env?.PRAEX_DISABLE_TRAY === "1") return false
  if (input.env?.PRAEX_SMOKE === "1") return false
  return true
}

export function trayIconCandidates(input: { platform: string; iconDirs: readonly string[] }): string[] {
  const names =
    input.platform === "win32"
      ? ["icon.ico", "16x16.png", "32x32.png", "icon.png"]
      : input.platform === "darwin"
        ? ["64x64.png", "32x32.png", "icon.png", "16x16.png"]
        : ["24x24.png", "32x32.png", "16x16.png", "icon.png"]

  const result: string[] = []
  for (const dir of input.iconDirs) {
    for (const name of names) {
      result.push(join(dir, name))
    }
  }
  return result
}

export function buildTrayMenuTemplate(actions: TrayActions): MenuItemConstructorOptions[] {
  return [
    { label: "Open Praex", click: () => actions.onOpen() },
    ...(actions.onOpenPilot ? [{ label: "Open Pilot", click: () => actions.onOpenPilot?.() }] : []),
    { label: "New Session", click: () => actions.onNewSession() },
    {
      label: "Check for Updates",
      enabled: actions.updaterEnabled ?? true,
      click: () => actions.onCheckForUpdates(),
    },
    { type: "separator" },
    { label: "Quit Praex", click: () => actions.onQuit() },
  ]
}

function loadTrayIcon(options: Pick<CreateAppTrayOptions, "platform" | "iconDirs" | "electron">): TrayImage | null {
  const target = options.platform === "linux" ? 22 : options.platform === "darwin" ? 18 : 16
  for (const candidate of trayIconCandidates(options)) {
    const image = options.electron.loadImage(candidate)
    if (image.isEmpty()) continue
    const size = image.getSize()
    if (options.platform === "darwin") {
      const icon =
        size.width !== target || size.height !== target
          ? image.resize({ width: target, height: target, quality: "best" })
          : image
      if (size.width >= target * 2 && size.height >= target * 2 && icon.addRepresentation && image.toPNG) {
        const retina = image.resize({ width: target * 2, height: target * 2, quality: "best" })
        if (retina.toPNG) {
          icon.addRepresentation({
            scaleFactor: 2,
            width: target * 2,
            height: target * 2,
            buffer: retina.toPNG(),
          })
        }
      }
      icon.setTemplateImage?.(true)
      return icon
    }
    if (size.width > target || size.height > target) {
      return image.resize({ width: target, height: target })
    }
    return image
  }
  return null
}

/**
 * Creates a resident system tray menu for quick access to Praex.
 * Wrapped defensively so headless Linux/CI environments without StatusNotifierWatcher never throw or log errors.
 */
export function createAppTray(options: CreateAppTrayOptions): AppTrayHandle {
  if (!shouldCreateAppTray(options)) return NOOP_HANDLE

  let tray: TrayInstance | undefined
  try {
    const icon = loadTrayIcon(options)
    if (!icon) return NOOP_HANDLE

    tray = options.electron.createTray(icon)
    tray.setToolTip(options.tooltip ?? "Praex")

    const menu = options.electron.buildMenu(buildTrayMenuTemplate(options))
    tray.setContextMenu(menu)

    if (options.platform !== "darwin") {
      tray.on("click", () => options.onOpen())
    }

    let destroyed = false
    const activeTray = tray
    return {
      active: true,
      destroy() {
        if (destroyed) return
        destroyed = true
        try {
          if (!activeTray.isDestroyed?.()) activeTray.destroy()
        } catch {}
      },
    }
  } catch {
    try {
      if (tray && !tray.isDestroyed?.()) tray.destroy()
    } catch {}
    return NOOP_HANDLE
  }
}
