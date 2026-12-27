import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync } from "node:fs"
import * as http from "node:http"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import type { Event } from "electron"
import { app, BrowserWindow, dialog, globalShortcut, Menu, nativeImage, Tray } from "electron"

import { Cause, Deferred, Effect, Fiber } from "effect"
import contextMenu from "electron-context-menu"

import type { ServerReadyData } from "../preload/types"
import { checkAppExists, resolveAppPath } from "./apps"
import { CHANNEL, UPDATER_ENABLED } from "./constants"
import {
  registerIpcHandlers,
  sendDeepLinks,
  sendFocusComposer,
  sendMenuCommand,
  sendPilotNavigate,
  sendPilotSummon,
} from "./ipc"
import { forwardInitializationFailure, optionalStartupStep } from "./initialization"
import { exportDebugLogs, initCrashReporter, initLogging, startNetLog, write as writeLog } from "./logging"
import { parseMarkdown } from "./markdown"
import { createMenu } from "./menu"
import { createBeforeQuitHandler, stopWithDeadline } from "./quit"
import { createRemoteHub } from "./remote-hub"
import {
  getDefaultServerUrl,
  preferAppEnv,
  setDefaultServerUrl,
  spawnLocalServer,
  type SidecarListener,
} from "./server"
import { setupAutoUpdater, showUpdaterDialog } from "./updater"
import { createAppTray, type AppTrayHandle } from "./tray"
import { createQuickLauncher, type QuickLauncherHandle } from "./quick-launcher"
import { encodePilotSessionHref, shouldUsePilotForQuickLauncher } from "./pilot-hud"
import {
  createMainWindow,
  createPilotWindow,
  guardNavigation,
  positionPilotWindow,
  registerRendererProtocol,
  setRelaunchHandler,
  setBackgroundColor,
  setDockIcon,
} from "./windows"
import { createWslServersController } from "./wsl/servers"
import { registerWslIpcHandlers } from "./wsl/ipc"
import { spawnWslSidecar } from "./wsl/sidecar"

const APP_NAMES: Record<string, string> = {
  dev: "Praex Dev",
  beta: "Praex Beta",
  prod: "Praex",
}
const APP_IDS: Record<string, string> = {
  dev: "ai.praex.desktop.dev",
  beta: "ai.praex.desktop.beta",
  prod: "ai.praex.desktop",
}
const TEST_ONBOARDING = process.env.OPENCODE_TEST_ONBOARDING === "1"
const jsCallStackFeature = "DocumentPolicyIncludeJSCallStacksInCrashReports"

let logger: ReturnType<typeof initLogging>
let mainWindow: BrowserWindow | null = null
let pilotWindow: BrowserWindow | null = null
let isQuitting = false
let appTray: AppTrayHandle | null = null
let quickLauncher: QuickLauncherHandle | null = null
let server: SidecarListener | null = null
// Stage 2 item 14 part C (6 Dec): Remote Control of the local sidecar (never a custom or WSL server).
const remote = createRemoteHub(() => app.getVersion())

const pendingDeepLinks: string[] = []

function useEnvProxy() {
  try {
    // Electron 41.2 runs Node 24.14.1; latest @types/node@24 is 24.12.2.
    ;(http as any).setGlobalProxyFromEnv()
  } catch (error) {
    logger.warn("failed to load proxy environment", error)
  }
}

function emitDeepLinks(urls: string[]) {
  if (urls.length === 0) return
  pendingDeepLinks.push(...urls)
  if (mainWindow) sendDeepLinks(mainWindow, urls)
}

function destroyTray() {
  if (!appTray) return
  const current = appTray
  appTray = null
  current.destroy()
}

function destroyQuickLauncher() {
  if (!quickLauncher) return
  const current = quickLauncher
  quickLauncher = null
  current.destroy()
}

function destroyPilotWindow() {
  if (!pilotWindow) return
  const current = pilotWindow
  pilotWindow = null
  if (!current.isDestroyed()) current.destroy()
}

async function killSidecar() {
  if (!server) return
  const current = server
  server = null
  remote.attach(null)
  await current.stop()
}

// The web build of the app, served by the sidecar to a phone on Remote Control: shipped as an extra resource
// (electron-builder.config.ts), read from the source checkout in development.
function webUIDir() {
  if (app.isPackaged) return join(process.resourcesPath, "web-ui")
  return join(dirname(fileURLToPath(import.meta.url)), "../../../app/dist")
}

function ensureLoopbackNoProxy() {
  const loopback = ["127.0.0.1", "localhost", "::1"]
  const upsert = (key: string) => {
    const items = (process.env[key] ?? "")
      .split(",")
      .map((value: string) => value.trim())
      .filter((value: string) => Boolean(value))

    for (const host of loopback) {
      if (items.some((value: string) => value.toLowerCase() === host)) continue
      items.push(host)
    }

    process.env[key] = items.join(",")
  }

  upsert("NO_PROXY")
  upsert("no_proxy")
}

const main = Effect.gen(function* () {
  contextMenu({ showSaveImageAs: true, showLookUpSelection: false, showSearchWithGoogle: false })

  // on macOS apps run in `/` which can cause issues with ripgrep
  try {
    process.chdir(homedir())
  } catch {}

  process.env.OPENCODE_DISABLE_EMBEDDED_WEB_UI = "true"

  const appId = app.isPackaged ? APP_IDS[CHANNEL] : "ai.praex.desktop.dev"
  const onboardingTestRoot = ((): string | undefined => {
    if (!TEST_ONBOARDING) return

    const root = join(tmpdir(), `praex-onboarding-${randomUUID()}`)
    rmSync(root, { recursive: true, force: true })
    ;["data", "config", "cache", "state", "desktop", "session"].forEach((dir) =>
      mkdirSync(join(root, dir), { recursive: true }),
    )
    process.env.OPENCODE_DB = ":memory:"
    process.env.XDG_DATA_HOME = join(root, "data")
    process.env.XDG_CONFIG_HOME = join(root, "config")
    process.env.XDG_CACHE_HOME = join(root, "cache")
    process.env.XDG_STATE_HOME = join(root, "state")
    return root
  })()
  app.setName(app.isPackaged ? APP_NAMES[CHANNEL] : "Praex Dev")
  app.setAppUserModelId(appId)
  app.setPath(
    "userData",
    onboardingTestRoot ? join(onboardingTestRoot, "desktop") : join(app.getPath("appData"), appId),
  )
  if (onboardingTestRoot) app.setPath("sessionData", join(onboardingTestRoot, "session"))
  logger = initLogging()
  initCrashReporter()

  const wslServers = createWslServersController(
    app.getVersion(),
    async (distro) => {
      logger.log("spawning wsl sidecar", { distro })
      return spawnWslSidecar(distro, {
        onLine: (line) => logger.log("wsl sidecar", { distro, stream: line.stream, text: line.text }),
      })
    },
    {
      logger: {
        log: (message, meta) => logger.log(message, meta),
        error: (message, meta) => logger.error(message, meta),
      },
    },
  )
  const stopSidecars = async () => {
    isQuitting = true
    destroyQuickLauncher()
    destroyPilotWindow()
    destroyTray()
    await killSidecar()
    wslServers.stopAll()
  }
  const relaunch = () => {
    void stopWithDeadline(stopSidecars, 3000).finally(() => {
      app.relaunch()
      app.exit(0)
    })
  }

  try {
    setDefaultCACertificates([...new Set([...getCACertificates("default"), ...getCACertificates("system")])])
  } catch (error) {
    logger.warn("failed to load system certificates", error)
  }

  logger.log("app starting", {
    version: app.getVersion(),
    packaged: app.isPackaged,
    onboardingTest: Boolean(onboardingTestRoot),
  })

  ensureLoopbackNoProxy()
  useEnvProxy()
  app.commandLine.appendSwitch("proxy-bypass-list", "<-loopback>")
  const features = app.commandLine.getSwitchValue("enable-features")
  app.commandLine.appendSwitch("enable-features", features ? `${jsCallStackFeature},${features}` : jsCallStackFeature)
  if (!app.isPackaged && !app.commandLine.hasSwitch("remote-debugging-port"))
    app.commandLine.appendSwitch("remote-debugging-port", "9222")

  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  preferAppEnv(app.getPath("userData"))

  const getExistingMainWindow = () =>
    mainWindow && !mainWindow.isDestroyed()
      ? mainWindow
      : BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win !== pilotWindow) ?? null

  const getExistingPilotWindow = () => (pilotWindow && !pilotWindow.isDestroyed() ? pilotWindow : null)

  const createTrackedPilotWindow = () => {
    const win = createPilotWindow()
    pilotWindow = win
    win.on("close", (event) => {
      if (isQuitting) return
      event.preventDefault()
      win.hide()
    })
    win.on("closed", () => {
      if (pilotWindow === win) pilotWindow = null
    })
    return win
  }

  const showPilotWindow = () => {
    const existing = getExistingPilotWindow()
    const win = existing ?? createTrackedPilotWindow()
    positionPilotWindow(win)
    if (win.isMinimized()) win.restore()
    win.show()
    if (process.platform === "darwin") app.focus({ steal: true })
    win.focus()
    whenWindowLoaded(win, (ready) => sendPilotSummon(ready))
    return win
  }

  const hidePilotWindow = () => {
    const existing = getExistingPilotWindow()
    if (!existing || existing.isDestroyed()) return
    existing.hide()
    if (process.platform === "darwin") {
      const mainVisible = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()
      if (!mainVisible) app.hide()
    }
  }

  const createTrackedMainWindow = () => {
    const win = createMainWindow()
    mainWindow = win
    win.on("closed", () => {
      if (mainWindow === win) mainWindow = null
      if (process.platform !== "darwin" && !appTray?.active) {
        const otherVisible = BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w !== pilotWindow)
        if (!otherVisible && pilotWindow && !pilotWindow.isDestroyed() && !pilotWindow.isVisible()) {
          isQuitting = true
          destroyPilotWindow()
        }
      }
    })
    return win
  }

  const whenWindowLoaded = (win: BrowserWindow, fn: (target: BrowserWindow) => void) => {
    if (win.isDestroyed()) return
    if (!win.webContents.isLoading()) {
      fn(win)
      return
    }
    win.webContents.once("did-finish-load", () => {
      if (!win.isDestroyed()) fn(win)
    })
  }

  let canReopenWindow = false
  const focusMainWindow = () => {
    const existing = getExistingMainWindow()
    if (existing) {
      if (existing.isMinimized()) existing.restore()
      existing.show()
      if (process.platform === "darwin") app.focus({ steal: true })
      existing.focus()
      return { win: existing, created: false }
    }
    const created = createTrackedMainWindow()
    if (process.platform === "darwin") {
      created.once("ready-to-show", () => {
        if (created.isDestroyed()) return
        app.focus({ steal: true })
        created.focus()
      })
    }
    return { win: created, created: true }
  }

  app.on("window-all-closed", () => {
    if (process.platform === "darwin" || appTray?.active) return
    app.quit()
  })

  app.on("activate", () => {
    if (!canReopenWindow) return
    focusMainWindow()
  })

  app.on("second-instance", (_event: Event, argv: string[]) => {
    const urls = argv.filter((arg: string) => arg.startsWith("praex://"))
    if (urls.length) {
      logger.log("deep link received via second-instance", { urls })
      emitDeepLinks(urls)
    }
    if (canReopenWindow) {
      focusMainWindow()
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show()
      mainWindow.focus()
    }
  })

  app.on("open-url", (event: Event, url: string) => {
    event.preventDefault()
    logger.log("deep link received via open-url", { url })
    emitDeepLinks([url])
  })

  app.on("before-quit", () => {
    isQuitting = true
    destroyQuickLauncher()
    destroyPilotWindow()
    destroyTray()
  })

  app.on(
    "before-quit",
    createBeforeQuitHandler(stopSidecars, () => app.quit(), 3000),
  )

  app.on("will-quit", () => {
    isQuitting = true
    destroyQuickLauncher()
    destroyPilotWindow()
    destroyTray()
    void stopSidecars()
  })

  app.on("child-process-gone", (_event, details) => {
    writeLog("utility", "child process gone", { details }, "error")
  })

  app.on("render-process-gone", (_event, webContents, details) => {
    writeLog("window", "app render process gone", { url: webContents.getURL(), details }, "error")
  })

  // 10-20: A14. Every webContents (our windows, and anything else Electron creates) stays on the
  // renderer origin; window.open and off-origin links go to the system browser via the allowlist.
  app.on("web-contents-created", (_event, contents) => {
    guardNavigation(contents)
  })

  setRelaunchHandler(() => {
    relaunch()
  })

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void stopWithDeadline(stopSidecars, 3000).finally(() => app.exit(0))
    })
  }

  const serverReady = Deferred.makeUnsafe<ServerReadyData, unknown>()

  yield* Effect.promise(() => app.whenReady())

  // 10-20: F14. No Tauri import: Praex never shipped a Tauri build, and the only Tauri data on a
  // machine belongs to upstream OpenCode (including its default server URL).
  app.setAsDefaultProtocolClient("praex")
  registerRendererProtocol()
  setDockIcon()
  // Set once the local server's address is known; the updater uses it to bring the server back
  // when an install does not go through.
  let respawn: (() => Promise<void>) | undefined
  const updater = setupAutoUpdater({
    stop: () => killSidecar(),
    restart: async () => {
      await respawn?.()
    },
  })
  registerIpcHandlers({
    killSidecar: () => killSidecar(),
    relaunch,
    awaitInitialization: Effect.fnUntraced(
      function* () {
        logger.log("awaiting server ready")
        const res = yield* Deferred.await(serverReady)
        logger.log("server ready", { url: res.url })
        return res
      },
      (e) => Effect.runPromise(e),
    ),
    consumeInitialDeepLinks: () => pendingDeepLinks.splice(0),
    getDefaultServerUrl: () => getDefaultServerUrl(),
    setDefaultServerUrl: (url) => setDefaultServerUrl(url),
    getDisplayBackend: async () => null,
    setDisplayBackend: async () => undefined,
    parseMarkdown: async (markdown) => parseMarkdown(markdown),
    checkAppExists: (appName) => checkAppExists(appName),
    resolveAppPath: async (appName) => resolveAppPath(appName),
    updater,
    showUpdater: () => showUpdaterDialog(updater, true),
    setBackgroundColor: (color) => setBackgroundColor(color),
    exportDebugLogs: () => exportDebugLogs(),
    recordFatalRendererError: (error) => writeLog("renderer", "fatal renderer error", { ...error }, "error"),
    remote,
    openPilot: () => {
      showPilotWindow()
    },
    hidePilot: () => {
      hidePilotWindow()
    },
    expandPilotToMain: (payload) => {
      const existingPilot = getExistingPilotWindow()
      if (existingPilot && !existingPilot.isDestroyed()) existingPilot.hide()
      const { win } = focusMainWindow()
      const href = encodePilotSessionHref(payload?.directory, payload?.sessionID)
      if (href) whenWindowLoaded(win, (ready) => sendPilotNavigate(ready, href))
    },
  })
  registerWslIpcHandlers(wslServers)
  // Not awaited and never fatal: a failed check ends in the updater's own error state.
  void updater.start().catch((error) => logger.warn("update check could not start", error))
  const updateTimer = setInterval(() => void updater.check(), 10 * 60 * 1000)
  updateTimer.unref()
  app.once("will-quit", () => clearInterval(updateTimer))
  // The net log is diagnostics only. Its start is refused on macOS under Electron 45 (net-log.ts
  // falls back), and whatever else goes wrong with it must not keep the app from starting.
  yield* optionalStartupStep(
    () => startNetLog(),
    (error) => logger.warn("failed to start net log", error),
  )

  const port = yield* Effect.gen(function* () {
    const fromEnv = process.env.OPENCODE_PORT
    if (fromEnv) {
      const parsed = Number.parseInt(fromEnv, 10)
      if (!Number.isNaN(parsed)) return parsed
    }

    const res = yield* Deferred.make<number, unknown>()
    const server = createServer()
    server.on("error", (e) => Deferred.failSync(res, () => e))
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (typeof address !== "object" || !address) {
        server.close()
        Deferred.failSync(res, () => new Error("Failed to get port"))
        return
      }
      const port = address.port
      server.close(() => Effect.runSync(Deferred.succeed(res, port)))
    })

    return yield* Deferred.await(res)
  })
  const hostname = "127.0.0.1"
  const url = `http://${hostname}:${port}`
  const password = randomUUID()

  const loadingTask = yield* Effect.gen(function* () {
    logger.log("sidecar connection started", { url })

    ensureLoopbackNoProxy()
    useEnvProxy()

    logger.log("spawning sidecar", { url })
    const spawn = () =>
      spawnLocalServer(hostname, port, password, {
        userDataPath: app.getPath("userData"),
        onStdout: (message) => writeLog("server", "stdout", { message }),
        onStderr: (message) => writeLog("server", "stderr", { message }, "warn"),
        onExit: (code) => writeLog("utility", "sidecar exited", { code }, "warn"),
        webUIDir: webUIDir(),
      })
    const { listener, health, remote: sidecarRemote } = yield* Effect.promise(() => spawn())
    server = listener
    remote.attach(sidecarRemote)
    respawn = async () => {
      if (server) return
      logger.log("respawning sidecar", { url })
      const next = await spawn()
      server = next.listener
      remote.attach(next.remote)
    }
    yield* Deferred.succeed(serverReady, {
      url,
      username: "opencode",
      password,
    })

    if (process.platform === "win32") {
      void wslServers.initialize().catch((error) => logger.error("wsl server initialization failed", error))
    }

    // 10-27 (audit9 R9-13): health.wait also rejects at its own deadline, on child exit or on stop;
    // tryPromise sends that to the log below instead of an unlogged defect of the loading task
    yield* Effect.tryPromise({ try: () => health.wait, catch: (error) => error }).pipe(
      Effect.timeout("30 seconds"),
      Effect.catch((e) =>
        Effect.sync(() => {
          logger.error("sidecar health check failed", String(e))
        }),
      ),
    )

    logger.log("loading task finished")
  }).pipe(forwardInitializationFailure(serverReady), Effect.forkChild)

  yield* Fiber.await(loadingTask)

  canReopenWindow = true
  mainWindow = createTrackedMainWindow()
  if (mainWindow) {
    createMenu({
      trigger: (id) => {
        const win = BrowserWindow.getFocusedWindow() ?? mainWindow
        if (win) sendMenuCommand(win, id)
      },
      checkForUpdates: () => {
        void showUpdaterDialog(updater, true)
      },
      relaunch: () => {
        relaunch()
      },
    })

    const mainDir = dirname(fileURLToPath(import.meta.url))
    appTray = createAppTray({
      isPackaged: app.isPackaged,
      testOnboarding: TEST_ONBOARDING,
      env: process.env,
      platform: process.platform,
      updaterEnabled: UPDATER_ENABLED,
      iconDirs: [join(process.resourcesPath, "icons"), join(mainDir, "../../resources/icons")],
      electron: {
        createTray: (icon) => new Tray(icon as Electron.NativeImage),
        buildMenu: (template) => Menu.buildFromTemplate(template),
        loadImage: (path) => nativeImage.createFromPath(path),
      },
      onOpen: () => {
        focusMainWindow()
      },
      onOpenPilot: () => {
        showPilotWindow()
      },
      onNewSession: () => {
        const { win, created } = focusMainWindow()
        if (created) {
          whenWindowLoaded(win, (ready) => sendMenuCommand(ready, "session.new"))
          return
        }
        if (!win.isDestroyed()) whenWindowLoaded(win, (ready) => sendMenuCommand(ready, "session.new"))
      },
      onCheckForUpdates: () => {
        void showUpdaterDialog(updater, true)
      },
      onQuit: () => {
        app.quit()
      },
    })

    const pilotQuickLauncher = shouldUsePilotForQuickLauncher(process.env)
    quickLauncher = createQuickLauncher({
      isPackaged: app.isPackaged,
      testOnboarding: TEST_ONBOARDING,
      env: process.env,
      platform: process.platform,
      hideOnToggle: pilotQuickLauncher ? true : Boolean(appTray?.active),
      globalShortcut,
      app: {
        hide: () => {
          if (pilotQuickLauncher) {
            hidePilotWindow()
            return
          }
          app.hide()
        },
        focus: (opts) => app.focus(opts),
      },
      getWindow: () => {
        if (!pilotQuickLauncher) return getExistingMainWindow()
        const win = getExistingPilotWindow()
        if (win && !win.isVisible()) positionPilotWindow(win)
        return win
      },
      createWindow: () => (pilotQuickLauncher ? createTrackedPilotWindow() : createTrackedMainWindow()),
      onFocusComposer: (win) => {
        if (pilotQuickLauncher) {
          sendPilotSummon(win)
          return
        }
        sendFocusComposer(win)
      },
    })
  }
})

// 10-20: F12. A failure before the window exists used to leave a silent, windowless process that
// held the single-instance lock, so every relaunch quit at once. Log it, say so, and exit.
function startupFailed(error: unknown) {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
  console.error("praex desktop startup failed", detail)
  try {
    logger?.error("startup failed", detail)
  } catch {}
  if (mainWindow) return
  // The box is modal: it holds the main thread until someone clicks it. Under the smoke test
  // (scripts/smoke.mjs sets PRAEX_SMOKE) nobody can, so there the failure is the exit code.
  if (process.env.PRAEX_SMOKE !== "1") {
    try {
      dialog.showErrorBox("Praex could not start", error instanceof Error ? error.message : String(error))
    } catch {}
  }
  app.exit(1)
}

process.on("uncaughtException", (error) => {
  console.error("praex desktop uncaught exception", error)
  try {
    logger?.error("uncaught exception", error instanceof Error ? (error.stack ?? error.message) : String(error))
  } catch {}
})
process.on("unhandledRejection", (reason) => {
  try {
    logger?.error("unhandled rejection", reason instanceof Error ? (reason.stack ?? reason.message) : String(reason))
  } catch {}
})

Effect.runFork(main.pipe(Effect.catchCause((cause) => Effect.sync(() => startupFailed(Cause.squash(cause))))))
