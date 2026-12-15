import { spawn } from "node:child_process"
import { stat } from "node:fs/promises"
import { basename } from "node:path"
import {
  app,
  BrowserWindow,
  Notification,
  clipboard,
  desktopCapturer,
  dialog,
  ipcMain,
  nativeImage,
  screen,
  shell,
} from "electron"
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron"
import type { DesktopMenuAction } from "@opencode-ai/app/desktop-menu"

import type {
  FatalRendererError,
  PilotHomeThread,
  PilotSaveMiniInput,
  PilotSaveScheduleInput,
  PilotSaveSkillInput,
  PulseBudgetPolicy,
  PulseSaveMemoryInput,
  PulseSaveTriggerInput,
  PulseWorktreeRef,
  ServerReadyData,
  TitlebarTheme,
} from "../preload/types"
import { runDesktopMenuAction } from "./desktop-menu-actions"
import { assertAttachmentBudget, createPickedFileAuthorizations } from "./attachment-picker"
import { planOpenPath, safeExternalUrl } from "./external"
import { createDialogGate, createFolderPickerStart } from "./folder-picker"
import { guardIpc } from "./ipc-trust"
import { write as writeLog } from "./logging"
import { parseStoredHomeThread, readPilotContinuitySnapshot, savePilotMini } from "./pilot-continuity"
import {
  normalizePilotContextCapture,
  savePilotSchedule,
  savePilotSkill,
  type PilotClipboardImage,
  type PilotScreenCapture,
} from "./pilot-hud"
import {
  approvePendingPulseMemory,
  approvePulseWorktree,
  discardPulseWorktree,
  dreamPulseMemories,
  forgetPulseMemory,
  getPulseRunDiff,
  readPulseSnapshot,
  rejectPendingPulseMemory,
  removePulseTrigger,
  savePulseMemory,
  savePulseTrigger,
  togglePulseMemoryPin,
  togglePulseTrigger,
  updatePulseBudget,
} from "./pilot-pulse"
import { getStore } from "./store"
import { PILOT_HOME_THREAD_KEY } from "./store-keys"
import type { RemoteHub } from "./remote-hub"
import { getPinchZoomEnabled, resizePilotWindow, setPinchZoomEnabled, setTitlebar, updateTitlebar } from "./windows"
import type { UpdaterController } from "./updater-controller"
import { createUpdaterSubscriptions } from "./updater-subscriptions"

const pickerFilters = (ext?: string[]) => {
  if (!ext || ext.length === 0) return undefined
  return [{ name: "Files", extensions: ext }]
}

const pickedFiles = createPickedFileAuthorizations()
const folderPickerStart = createFolderPickerStart(() => app.getPath("home"))
const dialogGate = createDialogGate()

type Deps = {
  killSidecar: () => Promise<void> | void
  relaunch: () => void
  awaitInitialization: () => Promise<ServerReadyData>
  consumeInitialDeepLinks: () => Promise<string[]> | string[]
  getDefaultServerUrl: () => Promise<string | null> | string | null
  setDefaultServerUrl: (url: string | null) => Promise<void> | void
  getDisplayBackend: () => Promise<string | null>
  setDisplayBackend: (backend: string | null) => Promise<void> | void
  parseMarkdown: (markdown: string) => Promise<string> | string
  checkAppExists: (appName: string) => Promise<boolean> | boolean
  resolveAppPath: (appName: string) => Promise<string | null>
  updater: UpdaterController
  showUpdater: () => Promise<void> | void
  setBackgroundColor: (color: string) => void
  exportDebugLogs: () => Promise<string>
  recordFatalRendererError: (error: FatalRendererError) => Promise<void> | void
  remote: RemoteHub
  openPilot: () => void
  hidePilot: () => void
  expandPilotToMain: (payload?: { directory?: string; sessionID?: string }) => void
}

export function registerIpcHandlers(deps: Deps) {
  // 10-20: A14. Every channel below goes through the sender gate (ipc-trust.ts): only our
  // window's main frame on the renderer origin is served.
  const ipc = guardIpc(ipcMain, (message, data) => writeLog("ipc", message, data, "warn"))
  const updaterSubscriptions = createUpdaterSubscriptions()
  app.once("will-quit", updaterSubscriptions.clear)
  const remoteSubscriptions = createUpdaterSubscriptions()
  app.once("will-quit", remoteSubscriptions.clear)

  ipc.handle("kill-sidecar", () => deps.killSidecar())
  ipc.handle("await-initialization", () => deps.awaitInitialization())
  ipc.handle("consume-initial-deep-links", () => deps.consumeInitialDeepLinks())
  ipc.handle("get-default-server-url", () => deps.getDefaultServerUrl())
  ipc.handle("set-default-server-url", (_event: IpcMainInvokeEvent, url: string | null) =>
    deps.setDefaultServerUrl(url),
  )
  ipc.handle("get-display-backend", () => deps.getDisplayBackend())
  ipc.handle("set-display-backend", (_event: IpcMainInvokeEvent, backend: string | null) =>
    deps.setDisplayBackend(backend),
  )
  ipc.handle("parse-markdown", (_event: IpcMainInvokeEvent, markdown: string) => deps.parseMarkdown(markdown))
  ipc.handle("check-app-exists", (_event: IpcMainInvokeEvent, appName: string) => deps.checkAppExists(appName))
  ipc.handle("resolve-app-path", (_event: IpcMainInvokeEvent, appName: string) => deps.resolveAppPath(appName))
  ipc.handle("updater-subscribe", (event) => {
    const id = event.sender.id
    updaterSubscriptions.set(
      id,
      deps.updater.subscribe((state) => {
        if (event.sender.isDestroyed()) return updaterSubscriptions.delete(id)
        event.sender.send("updater-state", state)
      }),
    )
    event.sender.once("destroyed", () => updaterSubscriptions.delete(id))
  })
  ipc.handle("updater-unsubscribe", (event) => updaterSubscriptions.delete(event.sender.id))
  // Stage 2 item 14 part C (6 Dec): Remote Control of the local sidecar. Status goes to every subscribed window.
  ipc.handle("remote-control-subscribe", (event) => {
    const id = event.sender.id
    remoteSubscriptions.set(
      id,
      deps.remote.subscribe((state) => {
        if (event.sender.isDestroyed()) return remoteSubscriptions.delete(id)
        event.sender.send("remote-control-state", state)
      }),
    )
    event.sender.once("destroyed", () => remoteSubscriptions.delete(id))
    return deps.remote.state()
  })
  ipc.handle("remote-control-unsubscribe", (event) => remoteSubscriptions.delete(event.sender.id))
  ipc.handle("remote-control-start", (_event: IpcMainInvokeEvent, directory: unknown) => deps.remote.start(directory))
  ipc.handle("remote-control-stop", () => deps.remote.stop())
  ipc.handle("remote-control-session", (_event: IpcMainInvokeEvent, info: unknown) => deps.remote.session(info))
  ipc.handle("updater-check", () => deps.updater.check())
  ipc.handle("updater-install", () => deps.updater.install())
  ipc.handle("set-background-color", (_event: IpcMainInvokeEvent, color: string) => deps.setBackgroundColor(color))
  ipc.handle("export-debug-logs", () => deps.exportDebugLogs())
  ipc.handle("record-fatal-renderer-error", (_event: IpcMainInvokeEvent, error: FatalRendererError) =>
    deps.recordFatalRendererError(error),
  )
  ipc.handle("store-get", (_event: IpcMainInvokeEvent, name: string, key: string) => {
    try {
      const store = getStore(name)
      const value = store.get(key)
      if (value === undefined || value === null) return null
      return typeof value === "string" ? value : JSON.stringify(value)
    } catch {
      return null
    }
  })
  ipc.handle("store-set", (_event: IpcMainInvokeEvent, name: string, key: string, value: string) => {
    getStore(name).set(key, value)
  })
  ipc.handle("store-delete", (_event: IpcMainInvokeEvent, name: string, key: string) => {
    getStore(name).delete(key)
  })
  ipc.handle("store-clear", (_event: IpcMainInvokeEvent, name: string) => {
    getStore(name).clear()
  })
  ipc.handle("store-keys", (_event: IpcMainInvokeEvent, name: string) => {
    const store = getStore(name)
    return Object.keys(store.store)
  })
  ipc.handle("store-length", (_event: IpcMainInvokeEvent, name: string) => {
    const store = getStore(name)
    return Object.keys(store.store).length
  })

  ipc.handle(
    "open-directory-picker",
    async (event: IpcMainInvokeEvent, opts?: { multiple?: boolean; title?: string; defaultPath?: string }) => {
      return dialogGate.run(event.sender.id, async () => {
        const parent = BrowserWindow.fromWebContents(event.sender)
        const win = parent && !parent.isDestroyed() ? parent : undefined
        const options = {
          properties: ["openDirectory", ...(opts?.multiple ? ["multiSelections" as const] : []), "createDirectory"] as (
            | "openDirectory"
            | "multiSelections"
            | "createDirectory"
          )[],
          title: opts?.title ?? "Choose a folder",
          defaultPath: folderPickerStart.path(opts?.defaultPath),
        }
        const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
        if (result.canceled) return null
        folderPickerStart.picked(result.filePaths)
        return opts?.multiple ? result.filePaths : result.filePaths[0]
      })
    },
  )

  ipc.handle(
    "open-file-picker",
    async (
      event: IpcMainInvokeEvent,
      opts?: { multiple?: boolean; title?: string; defaultPath?: string; extensions?: string[] },
    ) => {
      return dialogGate.run(event.sender.id, async () => {
        const parent = BrowserWindow.fromWebContents(event.sender)
        const win = parent && !parent.isDestroyed() ? parent : undefined
        const options = {
          properties: ["openFile", ...(opts?.multiple ? ["multiSelections" as const] : [])] as (
            | "openFile"
            | "multiSelections"
          )[],
          title: opts?.title ?? "Choose a file",
          defaultPath: opts?.defaultPath,
          filters: pickerFilters(opts?.extensions),
        }
        const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
        if (result.canceled) return null
        const files = await Promise.all(
          result.filePaths.map(async (filePath) => ({
            path: filePath,
            name: basename(filePath),
            size: (await stat(filePath)).size,
          })),
        )
        assertAttachmentBudget(files)
        const token = pickedFiles.add(event.sender.id, result.filePaths)
        return { token, files }
      })
    },
  )

  ipc.handle("read-picked-file", async (event: IpcMainInvokeEvent, token: string, filePath: string) => {
    return pickedFiles.read(event.sender.id, token, filePath)
  })

  ipc.handle("release-picked-files", (event: IpcMainInvokeEvent, token: string) => {
    pickedFiles.release(event.sender.id, token)
  })

  ipc.handle(
    "save-file-picker",
    async (event: IpcMainInvokeEvent, opts?: { title?: string; defaultPath?: string }) => {
      return dialogGate.run(event.sender.id, async () => {
        const parent = BrowserWindow.fromWebContents(event.sender)
        const win = parent && !parent.isDestroyed() ? parent : undefined
        const options = {
          title: opts?.title ?? "Save file",
          defaultPath: opts?.defaultPath,
        }
        const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
        if (result.canceled) return null
        return result.filePath ?? null
      })
    },
  )

  ipc.on("open-link", (_event: IpcMainEvent, url: string) => {
    // web and mail links only: file:, smb:, custom schemes and the like never reach the OS
    const safe = safeExternalUrl(url)
    if (safe) void shell.openExternal(safe)
  })

  ipc.handle("open-path", async (_event: IpcMainInvokeEvent, path: string, app?: string) => {
    const plan = await planOpenPath(path, app, process.platform, deps.resolveAppPath)
    if (plan.kind === "refused") throw new Error(`Can't open this folder: ${plan.reason}.`)
    // the only caller opens the project folder; a file path could launch a program
    const info = await stat(path).catch(() => undefined)
    if (!info?.isDirectory()) throw new Error("Can't open this folder: it is not a folder.")
    if (plan.kind === "default") {
      const error = await shell.openPath(path)
      if (error) throw new Error(error)
      return
    }
    await new Promise<void>((resolve, reject) => {
      const child = spawn(plan.cmd, plan.args, {
        detached: true,
        stdio: "ignore",
        cwd: plan.cwd,
      })
      child.once("error", reject)
      child.once("spawn", () => {
        child.unref()
        resolve()
      })
    })
  })

  // "Take a screenshot" in the composer's + menu: hide our window, grab the display it was on,
  // bring the window back. Returns null when the platform gives us nothing (e.g. denied).
  ipc.handle("capture-screen", async (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const bounds = win?.getBounds()
    const display = bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()
    const visible = win?.isVisible() ?? false
    try {
      if (visible) win?.hide()
      await new Promise((resolve) => setTimeout(resolve, 250))
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: {
          width: Math.round(display.size.width * display.scaleFactor),
          height: Math.round(display.size.height * display.scaleFactor),
        },
      })
      const source = sources.find((item) => item.display_id === String(display.id)) ?? sources[0]
      if (!source || source.thumbnail.isEmpty()) return null
      const size = source.thumbnail.getSize()
      return { buffer: source.thumbnail.toPNG().buffer, width: size.width, height: size.height }
    } finally {
      if (visible) {
        win?.show()
        win?.focus()
      }
    }
  })

  // Electron 44 removed clipboard.readImage(): the clipboard is read as MIME-keyed items now.
  // The renderer still gets a PNG, whatever image type was on the clipboard.
  ipc.handle("read-clipboard-image", async () => {
    const items = await clipboard.read()
    for (const type of ["image/png", "image/jpeg"] as const) {
      const item = items.find((entry) => entry.types.includes(type))
      if (!item) continue
      const blob = await item.getType(type)
      const image = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()))
      if (image.isEmpty()) continue
      const size = image.getSize()
      return { buffer: image.toPNG().buffer, width: size.width, height: size.height }
    }
    return null
  })

  ipc.on("show-notification", (_event: IpcMainEvent, title: string, body?: string) => {
    new Notification({ title, body }).show()
  })

  ipc.handle("get-window-count", () => BrowserWindow.getAllWindows().length)

  ipc.handle("get-window-focused", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win?.isFocused() ?? false
  })

  ipc.handle("set-window-focus", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.focus()
  })

  ipc.handle("show-window", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.show()
  })

  ipc.on("relaunch", () => {
    deps.relaunch()
  })

  ipc.handle("get-zoom-factor", (event: IpcMainInvokeEvent) => event.sender.getZoomFactor())
  ipc.handle("set-zoom-factor", (event: IpcMainInvokeEvent, factor: number) => {
    event.sender.setZoomFactor(factor)
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    updateTitlebar(win)
  })
  ipc.handle("get-pinch-zoom-enabled", () => getPinchZoomEnabled())
  ipc.handle("set-pinch-zoom-enabled", (_event: IpcMainInvokeEvent, enabled: boolean) => {
    setPinchZoomEnabled(enabled)
  })
  ipc.handle("set-titlebar", (event: IpcMainInvokeEvent, theme: TitlebarTheme) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    setTitlebar(win, theme)
  })
  ipc.handle("run-desktop-menu-action", (event: IpcMainInvokeEvent, action: DesktopMenuAction) => {
    runDesktopMenuAction(BrowserWindow.fromWebContents(event.sender), action, {
      checkForUpdates: () => void deps.showUpdater(),
      relaunch: deps.relaunch,
    })
  })

  // Praex Pilot floating HUD IPC (all sender-gated via guardIpc above).
  ipc.handle("pilot-open", () => {
    deps.openPilot()
  })
  ipc.handle("pilot-hide", () => {
    deps.hidePilot()
  })
  ipc.handle("pilot-resize", (event: IpcMainInvokeEvent, height: number) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) resizePilotWindow(win, height)
  })
  ipc.handle("pilot-get-cwd", () => app.getPath("home"))
  ipc.handle(
    "pilot-capture-context",
    async (
      event: IpcMainInvokeEvent,
      opts?: { includeScreen?: boolean; includeWindows?: boolean; includeClipboard?: boolean },
    ) => {
      const includeScreen = opts?.includeScreen !== false
      const includeWindows = opts?.includeWindows !== false
      const includeClipboard = opts?.includeClipboard !== false

      const win = BrowserWindow.fromWebContents(event.sender)
      const bounds = win?.getBounds()
      const display = bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()
      const visible = win?.isVisible() ?? false

      let screenCapture: PilotScreenCapture | null = null
      let rawWindows: Array<{ id: string; name: string; thumbnailDataUrl: string }> = []

      if (includeScreen || includeWindows) {
        try {
          if (includeScreen && visible) {
            win?.hide()
            await new Promise((resolve) => setTimeout(resolve, 180))
          }
          if (includeScreen) {
            const screens = await desktopCapturer.getSources({
              types: ["screen"],
              thumbnailSize: {
                width: Math.min(1920, Math.round(display.size.width * display.scaleFactor)),
                height: Math.min(1080, Math.round(display.size.height * display.scaleFactor)),
              },
            })
            const matched = screens.find((item) => item.display_id === String(display.id)) ?? screens[0]
            if (matched && !matched.thumbnail.isEmpty()) {
              const size = matched.thumbnail.getSize()
              screenCapture = {
                dataUrl: matched.thumbnail.toDataURL(),
                width: size.width,
                height: size.height,
                displayName: matched.name || "Display",
              }
            }
          }
          if (includeWindows) {
            const windows = await desktopCapturer.getSources({
              types: ["window"],
              thumbnailSize: { width: 480, height: 300 },
            })
            rawWindows = windows
              .filter((item) => !item.thumbnail.isEmpty())
              .map((item) => ({
                id: item.id,
                name: item.name,
                thumbnailDataUrl: item.thumbnail.toDataURL(),
              }))
          }
        } catch (error) {
          writeLog("pilot", "context capture failed", { error: String(error) }, "warn")
        } finally {
          if (includeScreen && visible && win && !win.isDestroyed()) {
            win.show()
            win.focus()
          }
        }
      }

      let clipboardText: string | null = null
      let clipboardImage: PilotClipboardImage | null = null
      if (includeClipboard) {
        try {
          clipboardText = (await clipboard.readText()) || null
        } catch {}
        try {
          const items = await clipboard.read()
          for (const type of ["image/png", "image/jpeg"] as const) {
            const item = items.find((entry) => entry.types.includes(type))
            if (!item) continue
            const blob = await item.getType(type)
            const image = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()))
            if (image.isEmpty()) continue
            const size = image.getSize()
            clipboardImage = { dataUrl: image.toDataURL(), width: size.width, height: size.height }
            break
          }
        } catch {}
      }

      return normalizePilotContextCapture({
        screen: screenCapture,
        windows: rawWindows,
        clipboardText,
        clipboardImage,
      })
    },
  )
  ipc.handle("pilot-expand-to-main", (_event: IpcMainInvokeEvent, payload?: { directory?: string; sessionID?: string }) => {
    deps.expandPilotToMain(payload)
  })
  ipc.handle("pilot-save-skill", (_event: IpcMainInvokeEvent, input: PilotSaveSkillInput) => savePilotSkill(input))
  ipc.handle("pilot-save-schedule", (_event: IpcMainInvokeEvent, input: PilotSaveScheduleInput) =>
    savePilotSchedule(input),
  )
  ipc.handle("pilot-get-continuity", () => {
    const stored = getStore().get(PILOT_HOME_THREAD_KEY)
    const homeThread = parseStoredHomeThread(stored)
    return readPilotContinuitySnapshot({ homeThread })
  })
  ipc.handle("pilot-set-home-thread", (_event: IpcMainInvokeEvent, thread: PilotHomeThread) => {
    const valid = parseStoredHomeThread(thread)
    if (!valid) return
    getStore().set(PILOT_HOME_THREAD_KEY, JSON.stringify(valid))
  })
  ipc.handle("pilot-clear-home-thread", () => {
    getStore().delete(PILOT_HOME_THREAD_KEY)
  })
  ipc.handle("pilot-save-mini", (_event: IpcMainInvokeEvent, input: PilotSaveMiniInput) => savePilotMini(input))

  // Praex Pulse IPC (all sender-gated via guardIpc above).
  ipc.handle("pilot-pulse-get-snapshot", () => readPulseSnapshot())
  ipc.handle("pilot-pulse-update-budget", (_event: IpcMainInvokeEvent, input: PulseBudgetPolicy) =>
    updatePulseBudget(input),
  )
  ipc.handle("pilot-pulse-get-run-diff", (_event: IpcMainInvokeEvent, input: PulseWorktreeRef) =>
    getPulseRunDiff(input),
  )
  ipc.handle("pilot-pulse-approve-worktree", (_event: IpcMainInvokeEvent, input: PulseWorktreeRef) =>
    approvePulseWorktree(input),
  )
  ipc.handle("pilot-pulse-discard-worktree", (_event: IpcMainInvokeEvent, input: PulseWorktreeRef) =>
    discardPulseWorktree(input),
  )
  ipc.handle("pilot-pulse-save-memory", (_event: IpcMainInvokeEvent, input: PulseSaveMemoryInput) =>
    savePulseMemory(input),
  )
  ipc.handle(
    "pilot-pulse-toggle-memory-pin",
    (_event: IpcMainInvokeEvent, input: { slug: string; pinned: boolean }) => togglePulseMemoryPin(input),
  )
  ipc.handle("pilot-pulse-forget-memory", (_event: IpcMainInvokeEvent, slug: string) => forgetPulseMemory(slug))
  ipc.handle("pilot-pulse-approve-pending-memory", (_event: IpcMainInvokeEvent, id: string) =>
    approvePendingPulseMemory(id),
  )
  ipc.handle("pilot-pulse-reject-pending-memory", (_event: IpcMainInvokeEvent, id: string) =>
    rejectPendingPulseMemory(id),
  )
  ipc.handle("pilot-pulse-dream-memories", () => dreamPulseMemories())
  ipc.handle("pilot-pulse-save-trigger", (_event: IpcMainInvokeEvent, input: PulseSaveTriggerInput) =>
    savePulseTrigger(input),
  )
  ipc.handle(
    "pilot-pulse-toggle-trigger",
    (_event: IpcMainInvokeEvent, input: { id: string; enabled: boolean }) => togglePulseTrigger(input),
  )
  ipc.handle("pilot-pulse-remove-trigger", (_event: IpcMainInvokeEvent, id: string) => removePulseTrigger(id))
}

export const FOCUS_COMPOSER_CHANNEL = "praex:focus-composer"
export const PILOT_SUMMON_CHANNEL = "praex:pilot-summon"
export const PILOT_NAVIGATE_CHANNEL = "praex:pilot-navigate"

export function sendMenuCommand(win: BrowserWindow, id: string) {
  win.webContents.send("menu-command", id)
}

export function sendDeepLinks(win: BrowserWindow, urls: string[]) {
  win.webContents.send("deep-link", urls)
}

export function sendFocusComposer(win: BrowserWindow) {
  if (win.isDestroyed()) return
  win.webContents.send(FOCUS_COMPOSER_CHANNEL)
}

export function sendPilotSummon(win: BrowserWindow) {
  if (win.isDestroyed()) return
  win.webContents.send(PILOT_SUMMON_CHANNEL)
}

export function sendPilotNavigate(win: BrowserWindow, href: string) {
  if (win.isDestroyed()) return
  win.webContents.send(PILOT_NAVIGATE_CHANNEL, href)
}
