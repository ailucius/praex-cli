import { describe, expect, test } from "bun:test"
import {
  createQuickLauncher,
  DEFAULT_QUICK_LAUNCHER_ACCELERATORS,
  resolveQuickLauncherAccelerators,
  shouldRegisterQuickLauncher,
  toggleQuickLauncherWindow,
  type QuickLauncherShortcutApi,
  type QuickLauncherWindow,
} from "./quick-launcher"

function createMockWindow(initial?: Partial<{
  destroyed: boolean
  visible: boolean
  minimized: boolean
  focused: boolean
}>) {
  const calls: string[] = []
  let destroyed = initial?.destroyed ?? false
  let visible = initial?.visible ?? true
  let minimized = initial?.minimized ?? false
  let focused = initial?.focused ?? false

  const win: QuickLauncherWindow = {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => focused,
    restore: () => {
      calls.push("restore")
      minimized = false
    },
    show: () => {
      calls.push("show")
      visible = true
    },
    focus: () => {
      calls.push("focus")
      focused = true
    },
    hide: () => {
      calls.push("hide")
      visible = false
      focused = false
    },
    minimize: () => {
      calls.push("minimize")
      minimized = true
      focused = false
    },
  }

  return {
    win,
    calls,
    setDestroyed: (value: boolean) => {
      destroyed = value
    },
    setState: (next: Partial<{ visible: boolean; minimized: boolean; focused: boolean }>) => {
      if (next.visible !== undefined) visible = next.visible
      if (next.minimized !== undefined) minimized = next.minimized
      if (next.focused !== undefined) focused = next.focused
    },
  }
}

function createMockShortcuts(opts?: {
  reject?: Set<string>
  throwOn?: Set<string>
  throwOnUnregister?: boolean
}) {
  const handlers = new Map<string, () => void>()
  const calls: string[] = []

  const api: QuickLauncherShortcutApi = {
    register(accelerator, callback) {
      calls.push(`register:${accelerator}`)
      if (opts?.throwOn?.has(accelerator)) {
        throw new Error(`Wayland portal unavailable for ${accelerator}`)
      }
      if (opts?.reject?.has(accelerator)) {
        return false
      }
      handlers.set(accelerator, callback)
      return true
    },
    unregister(accelerator) {
      calls.push(`unregister:${accelerator}`)
      handlers.delete(accelerator)
      if (opts?.throwOnUnregister) throw new Error("unregister failed")
    },
    unregisterAll() {
      calls.push("unregisterAll")
      handlers.clear()
      if (opts?.throwOnUnregister) throw new Error("unregisterAll failed")
    },
  }

  return { api, handlers, calls }
}

describe("shouldRegisterQuickLauncher", () => {
  test("enables only for packaged builds outside onboarding, smoke, and opt-out env flags", () => {
    expect(shouldRegisterQuickLauncher({ isPackaged: true, testOnboarding: false, env: {} })).toBe(true)
    expect(shouldRegisterQuickLauncher({ isPackaged: false, testOnboarding: false, env: {} })).toBe(false)
    expect(shouldRegisterQuickLauncher({ isPackaged: true, testOnboarding: true, env: {} })).toBe(false)
    expect(
      shouldRegisterQuickLauncher({
        isPackaged: true,
        testOnboarding: false,
        env: { PRAEX_DISABLE_GLOBAL_SHORTCUT: "1" },
      }),
    ).toBe(false)
    expect(
      shouldRegisterQuickLauncher({
        isPackaged: true,
        testOnboarding: false,
        env: { PRAEX_SMOKE: "1" },
      }),
    ).toBe(false)
    expect(
      shouldRegisterQuickLauncher({
        isPackaged: true,
        testOnboarding: false,
        env: { PRAEX_QUICK_LAUNCHER_SHORTCUT: "none" },
      }),
    ).toBe(false)
  })
})

describe("resolveQuickLauncherAccelerators", () => {
  test("uses default primary and fallback accelerators unless overridden by env", () => {
    expect(resolveQuickLauncherAccelerators({})).toEqual([...DEFAULT_QUICK_LAUNCHER_ACCELERATORS])
    expect(resolveQuickLauncherAccelerators({ PRAEX_QUICK_LAUNCHER_SHORTCUT: "Alt+Space, CommandOrControl+Shift+P" })).toEqual([
      "Alt+Space",
      "CommandOrControl+Shift+P",
    ])
  })
})

describe("toggleQuickLauncherWindow", () => {
  test("restores, shows, focuses, and signals focus-composer when window is minimized or hidden", () => {
    const mock = createMockWindow({ visible: false, minimized: true, focused: false })
    let focusSignals = 0

    const result = toggleQuickLauncherWindow({
      platform: "linux",
      getWindow: () => mock.win,
      createWindow: () => {
        throw new Error("should not create a new window")
      },
      onFocusComposer: () => {
        focusSignals += 1
      },
    })

    expect(result).toBe("focused")
    expect(mock.calls).toEqual(["restore", "show", "focus"])
    expect(focusSignals).toBe(1)
  })

  test("focuses and signals focus-composer when window is visible but unfocused", () => {
    const mock = createMockWindow({ visible: true, minimized: false, focused: false })
    let focusSignals = 0

    const result = toggleQuickLauncherWindow({
      platform: "win32",
      getWindow: () => mock.win,
      createWindow: () => mock.win,
      onFocusComposer: () => {
        focusSignals += 1
      },
    })

    expect(result).toBe("focused")
    expect(mock.calls).toEqual(["show", "focus"])
    expect(focusSignals).toBe(1)
  })

  test("hides via app.hide on macOS or win.hide when tray is active if already visible and focused", () => {
    const macWin = createMockWindow({ visible: true, minimized: false, focused: true })
    const appCalls: string[] = []
    let focusSignals = 0

    expect(
      toggleQuickLauncherWindow({
        platform: "darwin",
        app: {
          hide: () => appCalls.push("app.hide"),
          focus: (opts) => appCalls.push(`app.focus:${Boolean(opts?.steal)}`),
        },
        getWindow: () => macWin.win,
        createWindow: () => macWin.win,
        onFocusComposer: () => {
          focusSignals += 1
        },
      }),
    ).toBe("hidden")
    expect(appCalls).toEqual(["app.hide"])
    expect(macWin.calls).toEqual([])
    expect(focusSignals).toBe(0)

    const trayWin = createMockWindow({ visible: true, minimized: false, focused: true })
    expect(
      toggleQuickLauncherWindow({
        platform: "linux",
        hideOnToggle: true,
        getWindow: () => trayWin.win,
        createWindow: () => trayWin.win,
      }),
    ).toBe("hidden")
    expect(trayWin.calls).toEqual(["hide"])
  })

  test("waits for ready-to-show and did-finish-load on newly created windows and steals focus on macOS", () => {
    const destroyed = createMockWindow({ destroyed: true })
    const fresh = createMockWindow({ visible: false, minimized: false, focused: false })
    let readyHandler: (() => void) | undefined
    let finishLoadHandler: (() => void) | undefined
    let loading = true
    const appCalls: string[] = []
    let focusSignals = 0

    const richFresh: QuickLauncherWindow = {
      ...fresh.win,
      once: (event, listener) => {
        if (event === "ready-to-show") readyHandler = listener
      },
      webContents: {
        isLoading: () => loading,
        once: (event, listener) => {
          if (event === "did-finish-load") finishLoadHandler = listener
        },
      },
    }

    const result = toggleQuickLauncherWindow({
      platform: "darwin",
      app: {
        hide: () => appCalls.push("app.hide"),
        focus: (opts) => appCalls.push(`app.focus:${Boolean(opts?.steal)}`),
      },
      getWindow: () => destroyed.win,
      createWindow: () => richFresh,
      onFocusComposer: () => {
        focusSignals += 1
      },
    })

    expect(result).toBe("focused")
    // Not shown or signaled before ready-to-show / did-finish-load.
    expect(fresh.calls).toEqual([])
    expect(focusSignals).toBe(0)

    readyHandler?.()
    expect(fresh.calls).toEqual(["show", "focus"])
    expect(appCalls).toEqual(["app.focus:true"])
    expect(focusSignals).toBe(0)

    loading = false
    finishLoadHandler?.()
    expect(focusSignals).toBe(1)
  })

  test("minimizes on non-macOS without active tray if already visible and focused", () => {
    const win = createMockWindow({ visible: true, minimized: false, focused: true })
    expect(
      toggleQuickLauncherWindow({
        platform: "linux",
        hideOnToggle: false,
        getWindow: () => win.win,
        createWindow: () => win.win,
      }),
    ).toBe("minimized")
    expect(win.calls).toEqual(["minimize"])
  })

  test("recreates window when none exists or existing window is destroyed", () => {
    const destroyed = createMockWindow({ destroyed: true })
    const fresh = createMockWindow({ visible: false, minimized: false, focused: false })
    let focusSignals = 0

    const result = toggleQuickLauncherWindow({
      platform: "darwin",
      getWindow: () => destroyed.win,
      createWindow: () => fresh.win,
      onFocusComposer: () => {
        focusSignals += 1
      },
    })

    expect(result).toBe("focused")
    expect(fresh.calls).toEqual(["show", "focus"])
    expect(focusSignals).toBe(1)
  })
})

describe("createQuickLauncher", () => {
  test("does not touch globalShortcut when gated off in smoke or onboarding tests", () => {
    const shortcuts = createMockShortcuts()
    const mock = createMockWindow()

    const smokeHandle = createQuickLauncher({
      isPackaged: true,
      testOnboarding: false,
      env: { PRAEX_SMOKE: "1" },
      platform: "linux",
      globalShortcut: shortcuts.api,
      getWindow: () => mock.win,
      createWindow: () => mock.win,
    })

    expect(smokeHandle.active).toBe(false)
    expect(smokeHandle.accelerator).toBeNull()
    expect(shortcuts.calls).toEqual([])
  })

  test("falls back to Alt+Space when CommandOrControl+Shift+Space fails or throws", () => {
    const shortcuts = createMockShortcuts({
      throwOn: new Set(["CommandOrControl+Shift+Space"]),
    })
    const mock = createMockWindow({ visible: false, focused: false })
    let focusSignals = 0

    const handle = createQuickLauncher({
      isPackaged: true,
      testOnboarding: false,
      env: {},
      platform: "linux",
      hideOnToggle: true,
      globalShortcut: shortcuts.api,
      getWindow: () => mock.win,
      createWindow: () => mock.win,
      onFocusComposer: () => {
        focusSignals += 1
      },
    })

    expect(handle.active).toBe(true)
    expect(handle.accelerator).toBe("Alt+Space")
    expect(shortcuts.calls).toEqual(["register:CommandOrControl+Shift+Space", "register:Alt+Space"])

    // First summon shows + focuses + signals composer.
    shortcuts.handlers.get("Alt+Space")?.()
    expect(mock.calls).toEqual(["show", "focus"])
    expect(focusSignals).toBe(1)

    // Second summon toggles hidden cleanly.
    shortcuts.handlers.get("Alt+Space")?.()
    expect(mock.calls).toEqual(["show", "focus", "hide"])
    expect(focusSignals).toBe(1)

    // Destroy unregisters only our accelerator cleanly and is idempotent.
    handle.destroy()
    handle.destroy()
    expect(shortcuts.calls).toEqual([
      "register:CommandOrControl+Shift+Space",
      "register:Alt+Space",
      "unregister:Alt+Space",
    ])
  })

  test("returns inactive handle without throwing on Wayland/headless registration failures", () => {
    const shortcuts = createMockShortcuts({
      throwOn: new Set(["CommandOrControl+Shift+Space", "Alt+Space"]),
    })
    const mock = createMockWindow()

    const handle = createQuickLauncher({
      isPackaged: true,
      testOnboarding: false,
      env: {},
      platform: "linux",
      globalShortcut: shortcuts.api,
      getWindow: () => mock.win,
      createWindow: () => mock.win,
    })

    expect(handle.active).toBe(false)
    expect(handle.accelerator).toBeNull()
    expect(() => handle.destroy()).not.toThrow()
  })

  test("swallows unregister errors cleanly during teardown", () => {
    const shortcuts = createMockShortcuts({ throwOnUnregister: true })
    const mock = createMockWindow()

    const handle = createQuickLauncher({
      isPackaged: true,
      testOnboarding: false,
      env: {},
      platform: "linux",
      globalShortcut: shortcuts.api,
      getWindow: () => mock.win,
      createWindow: () => mock.win,
    })

    expect(handle.active).toBe(true)
    expect(() => handle.destroy()).not.toThrow()
  })
})
