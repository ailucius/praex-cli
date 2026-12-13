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

function fakeImage(size: { width: number; height: number } | null): TrayImage {
  let current = size
  return {
    isEmpty: () => current === null,
    getSize: () => current ?? { width: 0, height: 0 },
    resize(next) {
      current = next
      return this
    },
  }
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
    createTray() {
      created++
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
    expect(trayIconCandidates({ platform: "darwin", iconDirs: ["/res/icons"] })[0]).toBe("/res/icons/16x16.png")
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

  test("does not bind left-click opener on macOS where menu bar click opens context menu", () => {
    const fake = makeFakeElectron({ availableIcon: "16x16.png" })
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
})
