import windowState from "electron-window-state"
import { resolveThemeVariant } from "@opencode-ai/ui/theme/resolve"
import type { DesktopTheme } from "@opencode-ai/ui/theme/types"
import praexThemeJson from "../../../ui/src/theme/themes/praex.json"
import { app, BrowserWindow, dialog, net, nativeImage, nativeTheme, protocol, screen, shell } from "electron"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { Session, WebContents } from "electron"
import type { TitlebarTheme } from "../preload/types"
import { trustWebContents } from "./ipc-trust"
import { exportDebugLogs, write as writeLog } from "./logging"
import { applyNavigationGuard } from "./navigation"
import { clampPilotHeight, computePilotBounds, PILOT_DEFAULT_HEIGHT } from "./pilot-hud"
import {
  applyResponseHeaders,
  CONTENT_TYPE_OPTIONS_HEADER,
  CSP_HEADER,
  DOCUMENT_POLICY_HEADER,
  isolationHeaders,
  JS_CALL_STACKS_DOCUMENT_POLICY,
  rendererCsp,
} from "./renderer-headers"
import {
  isRendererUrl,
  RENDERER_HOST,
  RENDERER_PROTOCOL,
  rendererPageUrl,
  resolveRendererAssetPath,
} from "./renderer-origin"
import { getStore } from "./store"
import { PINCH_ZOOM_ENABLED_KEY } from "./store-keys"
import { createUnresponsiveSampler } from "./unresponsive"

const root = dirname(fileURLToPath(import.meta.url))
const rendererRoot = join(root, "../renderer")
// 10-20: A14. renderer-origin.ts is the single source of truth for where the renderer lives
const rendererProtocol = RENDERER_PROTOCOL
const rendererHost = RENDERER_HOST
const clipboardWritePermission = "clipboard-sanitized-write"
const notificationPermission = "notifications"
const rendererPermissions = new Set([clipboardWritePermission, notificationPermission])
const praexTheme = praexThemeJson as DesktopTheme
const themeBackground = {
  light: resolveThemeVariant(praexTheme.light, false)["background-base"],
  dark: resolveThemeVariant(praexTheme.dark, true)["background-base"],
}
const sessionsWithHeaders = new WeakSet<Session>()

protocol.registerSchemesAsPrivileged([
  {
    scheme: rendererProtocol,
    privileges: {
      secure: true,
      standard: true,
      supportFetchAPI: true,
    },
  },
])

let backgroundColor: string | undefined
let relaunchHandler = () => {
  app.relaunch()
  app.exit(0)
}
const titlebarThemes = new WeakMap<BrowserWindow, Partial<TitlebarTheme>>()
const pinchZoomEnabled = new WeakMap<BrowserWindow, boolean>()
const titlebarHeight = 40
const maxZoomLevel = 10
const minZoomLevel = 0.2

export function setRelaunchHandler(handler: () => void) {
  relaunchHandler = handler
}

export function setBackgroundColor(color: string) {
  backgroundColor = color
  BrowserWindow.getAllWindows().forEach((win) => win.setBackgroundColor(color))
}

export function getBackgroundColor(): string | undefined {
  return backgroundColor
}

function iconsDir() {
  return app.isPackaged ? join(process.resourcesPath, "icons") : join(root, "../../resources/icons")
}

function iconPath() {
  const ext = process.platform === "win32" ? "ico" : "png"
  return join(iconsDir(), `icon.${ext}`)
}

function tone() {
  return nativeTheme.shouldUseDarkColors ? "dark" : "light"
}

function defaultBackgroundColor() {
  return themeBackground[tone()]
}

function overlay(theme: Partial<TitlebarTheme> = {}, zoom = 1) {
  const mode = theme.mode ?? tone()
  return {
    color: "#00000000",
    symbolColor: mode === "dark" ? "white" : "black",
    height: Math.max(titlebarHeight, Math.round(titlebarHeight * zoom)),
  }
}

export function setTitlebar(win: BrowserWindow, theme: Partial<TitlebarTheme> = {}) {
  titlebarThemes.set(win, theme)
  updateTitlebar(win)
}

export function updateTitlebar(win: BrowserWindow) {
  if (process.platform !== "win32") return
  win.setTitleBarOverlay(overlay(titlebarThemes.get(win), win.webContents.getZoomFactor()))
}

export function setPinchZoomEnabled(enabled: boolean) {
  getStore().set(PINCH_ZOOM_ENABLED_KEY, enabled)
  for (const win of BrowserWindow.getAllWindows()) {
    pinchZoomEnabled.set(win, enabled)
    win.webContents.send("pinch-zoom-enabled-changed", enabled)
    if (!enabled && win.webContents.getZoomFactor() !== 1) win.webContents.setZoomFactor(1)
    updateZoom(win)
  }
}

export function getPinchZoomEnabled() {
  return getStore().get(PINCH_ZOOM_ENABLED_KEY) === true
}

export function setDockIcon() {
  if (process.platform !== "darwin") return
  const icon = nativeImage.createFromPath(join(iconsDir(), "dock.png"))
  if (!icon.isEmpty()) app.dock?.setIcon(icon)
}

export function createMainWindow() {
  const state = windowState({
    defaultWidth: 1280,
    defaultHeight: 800,
  })

  const mode = tone()
  const win = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    // below this the sidebar becomes a drawer and the composer still fits
    minWidth: 720,
    minHeight: 520,
    show: false,
    autoHideMenuBar: true,
    title: "Praex",
    icon: iconPath(),
    backgroundColor: backgroundColor ?? defaultBackgroundColor(),
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hidden" as const,
          trafficLightPosition: { x: 12, y: 14 },
        }
      : {}),
    ...(process.platform === "win32"
      ? {
          frame: false,
          titleBarStyle: "hidden" as const,
          titleBarOverlay: overlay({ mode }),
        }
      : {}),
    webPreferences: {
      preload: join(root, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  // 10-20: A14. IPC is served only to this window's main frame, and it may not navigate away
  trustWebContents(win.webContents)
  guardNavigation(win.webContents)
  allowRendererPermissions(win)
  wireWindowRecovery(win, "main")

  if (!sessionsWithHeaders.has(win.webContents.session)) {
    sessionsWithHeaders.add(win.webContents.session)
    win.webContents.session.webRequest.onHeadersReceived((details, callback) => {
      const { responseHeaders = {} } = details
      applyResponseHeaders(details.url, responseHeaders)
      callback({ responseHeaders })
    })
  }

  state.manage(win)
  loadWindow(win, "index.html")
  wireZoom(win)

  win.once("ready-to-show", () => {
    win.show()
  })

  return win
}

/**
 * Repositions the floating Praex Pilot HUD onto the active display (where the cursor currently is),
 * keeping it centered near the top fifth and safely clamped inside the work area.
 */
export function positionPilotWindow(win: BrowserWindow, height?: number) {
  if (win.isDestroyed()) return
  const cursor = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursor) ?? screen.getPrimaryDisplay()
  const currentHeight = height ?? win.getBounds().height
  const bounds = computePilotBounds(display.workArea, currentHeight)
  win.setBounds(bounds, false)
}

export function resizePilotWindow(win: BrowserWindow, requestedHeight: number) {
  if (win.isDestroyed()) return
  const current = win.getBounds()
  const display = screen.getDisplayMatching(current) ?? screen.getPrimaryDisplay()
  const nextHeight = clampPilotHeight(requestedHeight)
  const maxHeight = Math.max(96, Math.min(nextHeight, display.workArea.height - 32))
  const maxY = display.workArea.y + display.workArea.height - maxHeight - 16
  const y = Math.max(display.workArea.y + 12, Math.min(current.y, maxY))
  win.setBounds({ x: current.x, y, width: current.width, height: maxHeight }, false)
}

/**
 * Creates the frameless, always-on-top Praex Pilot floating HUD window.
 * Reuses the exact same renderer origin, preload bridge, CSP, navigation guard, and IPC sender gate as the main window.
 */
export function createPilotWindow() {
  const cursor = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursor) ?? screen.getPrimaryDisplay()
  const bounds = computePilotBounds(display.workArea, PILOT_DEFAULT_HEIGHT)

  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 360,
    minHeight: 96,
    show: false,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: true,
    roundedCorners: true,
    autoHideMenuBar: true,
    title: "Praex Pilot",
    icon: iconPath(),
    backgroundColor: backgroundColor ?? defaultBackgroundColor(),
    webPreferences: {
      preload: join(root, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  try {
    win.setAlwaysOnTop(true, "floating")
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  } catch {
    // Some Linux compositors ignore workspace/level hints; normal alwaysOnTop still applies.
  }

  trustWebContents(win.webContents)
  guardNavigation(win.webContents)
  allowRendererPermissions(win)
  wireWindowRecovery(win, "pilot")

  if (!sessionsWithHeaders.has(win.webContents.session)) {
    sessionsWithHeaders.add(win.webContents.session)
    win.webContents.session.webRequest.onHeadersReceived((details, callback) => {
      const { responseHeaders = {} } = details
      applyResponseHeaders(details.url, responseHeaders)
      callback({ responseHeaders })
    })
  }

  loadWindow(win, "index.html?pilot=1")
  wireZoom(win)

  return win
}

export function registerRendererProtocol() {
  if (protocol.isProtocolHandled(rendererProtocol)) return

  protocol.handle(rendererProtocol, async (request) => {
    const url = new URL(request.url)
    if (url.host !== rendererHost) {
      writeLog("protocol", "rejected host", { url: request.url }, "warn")
      return new Response("Not found", { status: 404 })
    }

    const roots = app.isPackaged ? [rendererRoot, join(process.resourcesPath, "web-ui")] : [rendererRoot]
    const resolved = resolveRendererAssetPath(url.pathname, roots)
    if ("rejected" in resolved) {
      writeLog("protocol", "rejected path", { url: request.url, file: resolved.rejected }, "warn")
      return new Response("Not found", { status: 404 })
    }
    const file = resolved.file

    try {
      const response = await net.fetch(pathToFileURL(file).toString())
      if (response.status >= 400) {
        writeLog(
          "protocol",
          "fetch failed",
          {
            url: request.url,
            file,
            status: response.status,
            statusText: response.statusText,
          },
          "error",
        )
      }
      return addDocumentPolicy(response, file, request.url)
    } catch (error) {
      writeLog("protocol", "fetch error", { url: request.url, file, error }, "error")
      return new Response("Not found", { status: 404 })
    }
  })
}

function loadWindow(win: BrowserWindow, html: string) {
  void win.loadURL(rendererPageUrl(html))
}

/**
 * 10-20: A14. Navigation and window-open allowlist for a webContents. Applied to our windows
 * here and to every other webContents from app "web-contents-created" (index.ts). The WeakSet
 * keeps it to one set of listeners per contents, so a click opens the browser once.
 */
const guardedContents = new WeakSet<WebContents>()
export function guardNavigation(contents: WebContents) {
  if (guardedContents.has(contents)) return
  guardedContents.add(contents)
  applyNavigationGuard(contents, {
    openExternal: (url) => shell.openExternal(url),
    log: (message, data) => writeLog("window", message, data, "warn"),
  })
}

function wireWindowRecovery(win: BrowserWindow, name: string) {
  let showing = false
  const sampler = createUnresponsiveSampler(win, name)

  const handle = async (button: string | undefined, wait: boolean) => {
    if (button === "Export Logs") {
      const sampling = sampler.stopAndFlush()
      await exportDebugLogs().catch((error) => writeLog("main", "failed to export debug logs", { error }, "error"))
      if (wait && sampling) sampler.start()
      return true
    }
    if (button === "Relaunch") {
      sampler.stopAndFlush()
      relaunchHandler()
      return false
    }
    if (button === "Quit") {
      sampler.stopAndFlush()
      app.quit()
    }
    return false
  }

  const show = async (message: string, detail: string, wait: boolean) => {
    if (showing || win.isDestroyed()) return
    showing = true
    try {
      while (!win.isDestroyed()) {
        const buttons = wait ? ["Relaunch", "Export Logs", "Keep Waiting"] : ["Relaunch", "Export Logs", "Quit"]
        const result = await dialog.showMessageBox(win, {
          type: "warning",
          buttons,
          defaultId: 0,
          cancelId: 2,
          message,
          detail,
        })
        if (await handle(buttons[result.response], wait)) continue
        return
      }
    } finally {
      showing = false
    }
  }

  const failed = (
    event: string,
    errorCode: number,
    errorDescription: string,
    validatedURL: string,
    isMainFrame: boolean,
  ) => {
    writeLog(
      "window",
      "renderer load failed",
      {
        window: name,
        event,
        errorCode,
        errorDescription,
        validatedURL,
        currentURL: win.webContents.getURL(),
        isMainFrame,
      },
      "error",
    )

    if (!isMainFrame || errorCode === -3) return
    void show(
      "Praex failed to load",
      [`Window: ${name}`, `URL: ${validatedURL}`, `Error: ${errorCode} ${errorDescription}`].join("\n"),
      false,
    )
  }

  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    failed("did-fail-load", errorCode, errorDescription, validatedURL, isMainFrame)
  })
  win.webContents.on("did-fail-provisional-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    failed("did-fail-provisional-load", errorCode, errorDescription, validatedURL, isMainFrame)
  })
  win.webContents.on("render-process-gone", (_event, details) => {
    sampler.stopAndFlush()
    writeLog(
      "window",
      "renderer process gone",
      { window: name, currentURL: win.webContents.getURL(), details },
      "error",
    )
    void show(
      "Praex window terminated unexpectedly",
      [`Window: ${name}`, `Reason: ${details.reason}`, `Code: ${details.exitCode ?? "<unknown>"}`].join("\n"),
      false,
    )
  })
  win.on("unresponsive", () => {
    writeLog("window", "renderer unresponsive", { window: name, currentURL: win.webContents.getURL() }, "error")
    sampler.start()
    void show("Praex is not responding", "You can relaunch the app, open the logs, or keep waiting.", true)
  })
  win.on("responsive", () => {
    writeLog("window", "renderer responsive", { window: name, currentURL: win.webContents.getURL() }, "error")
    sampler.stopAndFlush()
  })
  win.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    if (message.toLowerCase().includes("terminal") || sourceId.toLowerCase().includes("terminal")) {
      writeLog("pty", "console", { window: name, level, message, line, sourceId })
    }
  })
  win.webContents.on("preload-error", (_event, preloadPath, error) => {
    writeLog("preload", "preload error", { window: name, preloadPath, error }, "error")
  })
}

function addDocumentPolicy(response: Response, file: string, url: string) {
  const html = file.toLowerCase().endsWith(".html")
  const isolation = Object.entries(isolationHeaders(url))
  if (!html && isolation.length === 0) return response
  const headers = new Headers(response.headers)
  for (const [name, value] of isolation) headers.set(name, value)
  if (html) {
    headers.set(DOCUMENT_POLICY_HEADER, JS_CALL_STACKS_DOCUMENT_POLICY)
    headers.set(CSP_HEADER, rendererCsp(undefined))
    headers.set(CONTENT_TYPE_OPTIONS_HEADER, "nosniff")
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

// 10-24 (audit C13): every window shares the default session, so its permission handlers must trust all
// app windows; checking only the newest one broke clipboard and notifications in the others.
const trustedContents = new Set<number>()

function allowRendererPermissions(win: BrowserWindow) {
  const id = win.webContents.id
  trustedContents.add(id)
  win.on("closed", () => trustedContents.delete(id))
  win.webContents.session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const mediaTypes = (details as { mediaTypes?: unknown }).mediaTypes
    const audioOnlyMedia =
      permission === "media" &&
      Array.isArray(mediaTypes) &&
      mediaTypes.length > 0 &&
      mediaTypes.every((type) => type === "audio")
    callback(
      (rendererPermissions.has(permission) || audioOnlyMedia) &&
        isTrustedRendererUrl(details.requestingUrl) &&
        trustedContents.has(webContents.id),
    )
  })
  win.webContents.session.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    const mediaType = (details as { mediaType?: unknown }).mediaType
    const audioOnlyMedia = permission === "media" && mediaType === "audio"
    if (!rendererPermissions.has(permission) && !audioOnlyMedia) return false
    if (webContents && !trustedContents.has(webContents.id)) return false
    return isTrustedRendererUrl(details.requestingUrl) || isTrustedRendererUrl(requestingOrigin)
  })
}

function isTrustedRendererUrl(value?: string) {
  return isRendererUrl(value)
}

function wireZoom(win: BrowserWindow) {
  pinchZoomEnabled.set(win, getPinchZoomEnabled())
  win.webContents.setZoomFactor(1)
  win.webContents.on("zoom-changed", (event, zoomDirection) => {
    event.preventDefault()
    if (pinchZoomEnabled.get(win)) {
      win.webContents.setZoomFactor(clampZoom(win.webContents.getZoomFactor() + (zoomDirection === "in" ? 0.2 : -0.2)))
      updateZoom(win)
      return
    }
    if (win.webContents.getZoomFactor() !== 1) win.webContents.setZoomFactor(1)
    updateZoom(win)
  })
}

function clampZoom(value: number) {
  return Math.min(Math.max(value, minZoomLevel), maxZoomLevel)
}

function updateZoom(win: BrowserWindow) {
  updateTitlebar(win)
  win.webContents.send("zoom-factor-changed", win.webContents.getZoomFactor())
}
