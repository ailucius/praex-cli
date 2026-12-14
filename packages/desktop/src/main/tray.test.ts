import { describe, expect, test } from "bun:test"
import type { MenuItemConstructorOptions } from "electron"
import {
  buildTrayMenuTemplate,
  createAppTray,
  shouldCreateAppTray,
  trayIconCandidates,
  type TrayElectron,
  type TrayImage,
  type TrayInstance,
} from "./tray"

function fakeImage(size: { width: number; height: number } | null) {
  let current = size
  let template = false
  const representations: Array<{ scaleFactor: number; width?: number; height?: number }> = []
  const img: TrayImage & { readonly isTemplate: boolean; readonly representations: typeof representations } = {
    isEmpty: () => current === null,
    getSize: () => current ?? { width: 0, height: 0 },
    resize(next) {
      return fakeImage({ width: next.width, height: next.height })
    },
    setTemplateImage(option) {
      template = option
    },
    toPNG() {
      return Buffer.from(`png:${current?.width ?? 0}x${current?.height ?? 0}`)
    },
    addRepresentation(options) {
      representations.push({ scaleFactor: options.scaleFactor, width: options.width, height: options.height })
    },
    get isTemplate() {
      return template
    },
    get representations() {
      return representations
    },
  }
  return img
}

function makeFakeElectron(opts?: {
  availableIcon?: string
  iconSize?: { width: number; height: number }
  throwOnCreate?: boolean
}) {
  let created = 0
  let destroyed = 0
  let tooltip = ""
  let menuTemplate: MenuItemConstructorOptions[] = []
  let createdIcon: ReturnType<typeof fakeImage> | undefined
  const clickHandlers: (() => void)[] = []
  let isDestroyed = false

  const instance: TrayInstance = {
    setToolTip(tip) {
      tooltip = tip
    },
    setContextMenu() {},
    on(event, listener) {
      if (event === "click") clickHandlers.push(listener)
    },
    isDestroyed: () => isDestroyed,
    destroy() {
      isDestroyed = true
      destroyed++
    },
  }

  const electron: TrayElectron = {
    loadImage(path) {
      if (opts?.availableIcon && path.endsWith(opts.availableIcon)) {
        return fakeImage(opts.iconSize ?? { width: 32, height: 32 })
      }
      return fakeImage(null)
    },
    createTray(icon) {
      created++
      createdIcon = icon as ReturnType<typeof fakeImage>
      if (opts?.throwOnCreate) throw new Error("StatusNotifierWatcher unavailable")
      return instance
    },
    buildMenu(template) {
      menuTemplate = template
      return template
    },
  }

  return {
    electron,
    get created() {
      return created
    },
    get destroyed() {
      return destroyed
    },
    get tooltip() {
      return tooltip
    },
    get menuTemplate() {
      return menuTemplate
    },
    get createdIcon() {
      return createdIcon
    },
    triggerClick() {
      for (const fn of clickHandlers) fn()
    },
  }
}

describe("shouldCreateAppTray", () => {
  test("enables tray only when packaged, not onboarding test, not disabled, and not smoke test", () => {
    expect(shouldCreateAppTray({ isPackaged: true, testOnboarding: false, env: {} })).toBe(true)
    expect(shouldCreateAppTray({ isPackaged: false, testOnboarding: false, env: {} })).toBe(false)
    expect(shouldCreateAppTray({ isPackaged: true, testOnboarding: true, env: {} })).toBe(false)
    expect(shouldCreateAppTray({ isPackaged: true, testOnboarding: false, env: { PRAEX_DISABLE_TRAY: "1" } })).toBe(
      false,
    )
    expect(shouldCreateAppTray({ isPackaged: true, testOnboarding: false, env: { PRAEX_SMOKE: "1" } })).toBe(false)
  })
})

describe("trayIconCandidates", () => {
  test("picks platform-appropriate icon order across candidate directories", () => {
    expect(trayIconCandidates({ platform: "win32", iconDirs: ["/res/icons"] })[0]).toBe("/res/icons/icon.ico")
    expect(trayIconCandidates({ platform: "darwin", iconDirs: ["/res/icons"] })[0]).toBe("/res/icons/64x64.png")
    expect(trayIconCandidates({ platform: "linux", iconDirs: ["/res/icons"] })[0]).toBe("/res/icons/24x24.png")
  })
})

describe("createAppTray", () => {
  const noopActions = () => {
    const calls: string[] = []
    return {
      calls,
      onOpen: () => calls.push("open"),
      onNewSession: () => calls.push("new-session"),
      onCheckForUpdates: () => calls.push("check-updates"),
      onQuit: () => calls.push("quit"),
    }
  }

  test("does nothing when unpackaged or disabled", () => {
    const fake = makeFakeElectron({ availableIcon: "16x16.png" })
    const actions = noopActions()
    const handle = createAppTray({
      isPackaged: false,
      testOnboarding: false,
      env: {},
      platform: "darwin",
      iconDirs: ["/res/icons"],
      electron: fake.electron,
      ...actions,
    })

    expect(handle.active).toBe(false)
    expect(fake.created).toBe(0)
    handle.destroy()
    expect(fake.destroyed).toBe(0)
  })

  test("creates tray menu with expected actions and destroys cleanly once", () => {
    const fake = makeFakeElectron({ availableIcon: "24x24.png" })
    const actions = noopActions()
    const handle = createAppTray({
      isPackaged: true,
      testOnboarding: false,
      env: {},
      platform: "linux",
      iconDirs: ["/res/icons"],
      electron: fake.electron,
      ...actions,
    })

    expect(handle.active).toBe(true)
    expect(fake.created).toBe(1)
    expect(fake.tooltip).toBe("Praex")

    const labels = fake.menuTemplate.map((item) => item.label ?? item.type)
    expect(labels).toEqual(["Open Praex", "New Session", "Check for Updates", "separator", "Quit Praex"])

    for (const item of fake.menuTemplate) {
      if (item.click) item.click(undefined as never, undefined as never, undefined as never)
    }
    fake.triggerClick()
    expect(actions.calls).toEqual(["open", "new-session", "check-updates", "quit", "open"])

    // Idempotent destroy for before-quit / will-quit cleanup
    handle.destroy()
    handle.destroy()
    expect(fake.destroyed).toBe(1)
  })

  test("does not bind left-click opener on macOS, resizes icon to 18x18 (@2x), and marks it template", () => {
    const fake = makeFakeElectron({ availableIcon: "64x64.png", iconSize: { width: 64, height: 64 } })
    const actions = noopActions()
    const handle = createAppTray({
      isPackaged: true,
      testOnboarding: false,
      env: {},
      platform: "darwin",
      iconDirs: ["/res/icons"],
      electron: fake.electron,
      ...actions,
    })

    expect(handle.active).toBe(true)
    expect(fake.createdIcon?.getSize()).toEqual({ width: 18, height: 18 })
    expect(fake.createdIcon?.isTemplate).toBe(true)
    expect(fake.createdIcon?.representations).toEqual([{ scaleFactor: 2, width: 36, height: 36 }])
    fake.triggerClick()
    expect(actions.calls).toEqual([])
    handle.destroy()
  })

  test("swallows headless Linux / StatusNotifierWatcher errors silently without throwing", () => {
    const fake = makeFakeElectron({ availableIcon: "24x24.png", throwOnCreate: true })
    const actions = noopActions()
    const handle = createAppTray({
      isPackaged: true,
      testOnboarding: false,
      env: {},
      platform: "linux",
      iconDirs: ["/res/icons"],
      electron: fake.electron,
      ...actions,
    })

    expect(handle.active).toBe(false)
    expect(fake.created).toBe(1)
    expect(() => handle.destroy()).not.toThrow()
  })

  test("skips tray creation safely when no icon file is available", () => {
    const fake = makeFakeElectron()
    const actions = noopActions()
    const handle = createAppTray({
      isPackaged: true,
      testOnboarding: false,
      env: {},
      platform: "linux",
      iconDirs: ["/missing"],
      electron: fake.electron,
      ...actions,
    })

    expect(handle.active).toBe(false)
    expect(fake.created).toBe(0)
  })

  test("buildTrayMenuTemplate respects updaterEnabled flag", () => {
    const actions = noopActions()
    const template = buildTrayMenuTemplate({ ...actions, updaterEnabled: false })
    const updateItem = template.find((item) => item.label === "Check for Updates")
    expect(updateItem?.enabled).toBe(false)
  })

  test("buildTrayMenuTemplate includes Open Pilot when onOpenPilot is provided", () => {
    const actions = noopActions()
    let pilotClicks = 0
    const template = buildTrayMenuTemplate({ ...actions, onOpenPilot: () => (pilotClicks += 1) })
    const labels = template.map((item) => item.label ?? item.type)
    expect(labels).toEqual(["Open Praex", "Open Pilot", "New Session", "Check for Updates", "separator", "Quit Praex"])
    const pilotItem = template.find((item) => item.label === "Open Pilot")
    pilotItem?.click?.(undefined as never, undefined as never, undefined as never)
    expect(pilotClicks).toBe(1)
  })
})
