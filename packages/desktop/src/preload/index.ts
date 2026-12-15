import { contextBridge, ipcRenderer } from "electron"
import type { ElectronAPI, WslServersEvent } from "./types"
import type { UpdaterState } from "@opencode-ai/app/updater"
import type { RemoteControlState } from "@opencode-ai/app/remote-control"

const updaterCallbacks = new Set<(state: UpdaterState) => void>()
let updaterState: UpdaterState | undefined
let updaterSubscription: Promise<void> | undefined
const updaterHandler = (_: unknown, state: UpdaterState) => {
  updaterState = state
  updaterCallbacks.forEach((callback) => callback(state))
}

// Stage 2 item 14 part C (6 Dec): one subscription per window, shared by every caller (like the updater's).
const remoteCallbacks = new Set<(state: RemoteControlState) => void>()
let remoteState: RemoteControlState | undefined
let remoteSubscription: Promise<void> | undefined
const remoteHandler = (_: unknown, state: RemoteControlState) => {
  remoteState = state
  remoteCallbacks.forEach((callback) => callback(state))
}

const api: ElectronAPI = {
  killSidecar: () => ipcRenderer.invoke("kill-sidecar"),
  awaitInitialization: () => ipcRenderer.invoke("await-initialization"),
  wslServers: {
    getState: () => ipcRenderer.invoke("wsl-servers-get-state"),
    subscribe: (cb) => {
      const handler = (_: unknown, event: WslServersEvent) => cb(event)
      ipcRenderer.on("wsl-servers-event", handler)
      void ipcRenderer.invoke("wsl-servers-subscribe")
      return () => {
        ipcRenderer.removeListener("wsl-servers-event", handler)
        void ipcRenderer.invoke("wsl-servers-unsubscribe")
      }
    },
    probeRuntime: () => ipcRenderer.invoke("wsl-servers-probe-runtime"),
    refreshDistros: () => ipcRenderer.invoke("wsl-servers-refresh-distros"),
    installWsl: () => ipcRenderer.invoke("wsl-servers-install-wsl"),
    installDistro: (name) => ipcRenderer.invoke("wsl-servers-install-distro", name),
    probeDistro: (name) => ipcRenderer.invoke("wsl-servers-probe-distro", name),
    probeOpencode: (name) => ipcRenderer.invoke("wsl-servers-probe-opencode", name),
    installOpencode: (name) => ipcRenderer.invoke("wsl-servers-install-opencode", name),
    openTerminal: (name) => ipcRenderer.invoke("wsl-servers-open-terminal", name),
    addServer: (distro) => ipcRenderer.invoke("wsl-servers-add", distro),
    removeServer: (id) => ipcRenderer.invoke("wsl-servers-remove", id),
    startServer: (id) => ipcRenderer.invoke("wsl-servers-start", id),
  },
  updater: {
    subscribe: async (cb) => {
      updaterCallbacks.add(cb)
      if (updaterState) cb(updaterState)
      if (!updaterSubscription) {
        ipcRenderer.on("updater-state", updaterHandler)
        updaterSubscription = ipcRenderer.invoke("updater-subscribe")
      }
      await updaterSubscription
      return () => {
        updaterCallbacks.delete(cb)
        if (updaterCallbacks.size > 0) return
        ipcRenderer.removeListener("updater-state", updaterHandler)
        updaterSubscription = undefined
        void ipcRenderer.invoke("updater-unsubscribe")
      }
    },
    check: () => ipcRenderer.invoke("updater-check"),
    install: () => ipcRenderer.invoke("updater-install"),
  },
  remoteControl: {
    subscribe: async (cb) => {
      remoteCallbacks.add(cb)
      if (remoteState) cb(remoteState)
      if (!remoteSubscription) {
        ipcRenderer.on("remote-control-state", remoteHandler)
        remoteSubscription = ipcRenderer.invoke("remote-control-subscribe").then((state: RemoteControlState) => {
          remoteHandler(undefined, state)
        })
      }
      await remoteSubscription
      return () => {
        remoteCallbacks.delete(cb)
        if (remoteCallbacks.size > 0) return
        ipcRenderer.removeListener("remote-control-state", remoteHandler)
        remoteSubscription = undefined
        void ipcRenderer.invoke("remote-control-unsubscribe")
      }
    },
    start: (directory) => ipcRenderer.invoke("remote-control-start", directory),
    stop: () => ipcRenderer.invoke("remote-control-stop"),
    session: (info) => ipcRenderer.invoke("remote-control-session", info),
  },
  pilot: {
    open: () => ipcRenderer.invoke("pilot-open"),
    hide: () => ipcRenderer.invoke("pilot-hide"),
    resize: (height) => ipcRenderer.invoke("pilot-resize", height),
    getDefaultDirectory: () => ipcRenderer.invoke("pilot-get-cwd"),
    captureContext: (opts) => ipcRenderer.invoke("pilot-capture-context", opts),
    expandToMain: (payload) => ipcRenderer.invoke("pilot-expand-to-main", payload),
    saveSkill: (input) => ipcRenderer.invoke("pilot-save-skill", input),
    saveSchedule: (input) => ipcRenderer.invoke("pilot-save-schedule", input),
    getContinuity: () => ipcRenderer.invoke("pilot-get-continuity"),
    setHomeThread: (thread) => ipcRenderer.invoke("pilot-set-home-thread", thread),
    clearHomeThread: () => ipcRenderer.invoke("pilot-clear-home-thread"),
    saveMini: (input) => ipcRenderer.invoke("pilot-save-mini", input),
    pulse: {
      getSnapshot: () => ipcRenderer.invoke("pilot-pulse-get-snapshot"),
      updateBudget: (input) => ipcRenderer.invoke("pilot-pulse-update-budget", input),
      getRunDiff: (input) => ipcRenderer.invoke("pilot-pulse-get-run-diff", input),
      approveWorktree: (input) => ipcRenderer.invoke("pilot-pulse-approve-worktree", input),
      discardWorktree: (input) => ipcRenderer.invoke("pilot-pulse-discard-worktree", input),
      saveMemory: (input) => ipcRenderer.invoke("pilot-pulse-save-memory", input),
      toggleMemoryPin: (input) => ipcRenderer.invoke("pilot-pulse-toggle-memory-pin", input),
      forgetMemory: (slug) => ipcRenderer.invoke("pilot-pulse-forget-memory", slug),
      approvePendingMemory: (id) => ipcRenderer.invoke("pilot-pulse-approve-pending-memory", id),
      rejectPendingMemory: (id) => ipcRenderer.invoke("pilot-pulse-reject-pending-memory", id),
      dreamMemories: () => ipcRenderer.invoke("pilot-pulse-dream-memories"),
      saveTrigger: (input) => ipcRenderer.invoke("pilot-pulse-save-trigger", input),
      toggleTrigger: (input) => ipcRenderer.invoke("pilot-pulse-toggle-trigger", input),
      removeTrigger: (id) => ipcRenderer.invoke("pilot-pulse-remove-trigger", id),
    },
    onSummon: (cb) => {
      const handler = () => cb()
      ipcRenderer.on("praex:pilot-summon", handler)
      return () => ipcRenderer.removeListener("praex:pilot-summon", handler)
    },
    onNavigate: (cb) => {
      const handler = (_: unknown, href: string) => cb(href)
      ipcRenderer.on("praex:pilot-navigate", handler)
      return () => ipcRenderer.removeListener("praex:pilot-navigate", handler)
    },
  },
  consumeInitialDeepLinks: () => ipcRenderer.invoke("consume-initial-deep-links"),
  getDefaultServerUrl: () => ipcRenderer.invoke("get-default-server-url"),
  setDefaultServerUrl: (url) => ipcRenderer.invoke("set-default-server-url", url),
  getDisplayBackend: () => ipcRenderer.invoke("get-display-backend"),
  setDisplayBackend: (backend) => ipcRenderer.invoke("set-display-backend", backend),
  parseMarkdownCommand: (markdown) => ipcRenderer.invoke("parse-markdown", markdown),
  checkAppExists: (appName) => ipcRenderer.invoke("check-app-exists", appName),
  resolveAppPath: (appName) => ipcRenderer.invoke("resolve-app-path", appName),
  storeGet: (name, key) => ipcRenderer.invoke("store-get", name, key),
  storeSet: (name, key, value) => ipcRenderer.invoke("store-set", name, key, value),
  storeDelete: (name, key) => ipcRenderer.invoke("store-delete", name, key),
  storeClear: (name) => ipcRenderer.invoke("store-clear", name),
  storeKeys: (name) => ipcRenderer.invoke("store-keys", name),
  storeLength: (name) => ipcRenderer.invoke("store-length", name),

  getWindowCount: () => ipcRenderer.invoke("get-window-count"),
  onMenuCommand: (cb) => {
    const handler = (_: unknown, id: string) => cb(id)
    ipcRenderer.on("menu-command", handler)
    return () => ipcRenderer.removeListener("menu-command", handler)
  },
  onDeepLink: (cb) => {
    const handler = (_: unknown, urls: string[]) => cb(urls)
    ipcRenderer.on("deep-link", handler)
    return () => ipcRenderer.removeListener("deep-link", handler)
  },
  onFocusComposer: (cb) => {
    const handler = () => cb()
    ipcRenderer.on("praex:focus-composer", handler)
    return () => ipcRenderer.removeListener("praex:focus-composer", handler)
  },

  openDirectoryPicker: (opts) => ipcRenderer.invoke("open-directory-picker", opts),
  openFilePicker: (opts) => ipcRenderer.invoke("open-file-picker", opts),
  readPickedFile: (token, path) => ipcRenderer.invoke("read-picked-file", token, path),
  releasePickedFiles: (token) => ipcRenderer.invoke("release-picked-files", token),
  saveFilePicker: (opts) => ipcRenderer.invoke("save-file-picker", opts),
  openLink: (url) => ipcRenderer.send("open-link", url),
  openPath: (path, app) => ipcRenderer.invoke("open-path", path, app),
  readClipboardImage: () => ipcRenderer.invoke("read-clipboard-image"),
  captureScreen: () => ipcRenderer.invoke("capture-screen"),
  showNotification: (title, body) => ipcRenderer.send("show-notification", title, body),
  getWindowFocused: () => ipcRenderer.invoke("get-window-focused"),
  setWindowFocus: () => ipcRenderer.invoke("set-window-focus"),
  showWindow: () => ipcRenderer.invoke("show-window"),
  relaunch: () => ipcRenderer.send("relaunch"),
  getZoomFactor: () => ipcRenderer.invoke("get-zoom-factor"),
  setZoomFactor: (factor) => ipcRenderer.invoke("set-zoom-factor", factor),
  getPinchZoomEnabled: () => ipcRenderer.invoke("get-pinch-zoom-enabled"),
  setPinchZoomEnabled: (enabled) => ipcRenderer.invoke("set-pinch-zoom-enabled", enabled),
  onPinchZoomEnabledChanged: (cb) => {
    const handler = (_: unknown, enabled: boolean) => cb(enabled)
    ipcRenderer.on("pinch-zoom-enabled-changed", handler)
    return () => ipcRenderer.removeListener("pinch-zoom-enabled-changed", handler)
  },
  onZoomFactorChanged: (cb) => {
    const handler = (_: unknown, factor: number) => cb(factor)
    ipcRenderer.on("zoom-factor-changed", handler)
    return () => ipcRenderer.removeListener("zoom-factor-changed", handler)
  },
  setTitlebar: (theme) => ipcRenderer.invoke("set-titlebar", theme),
  runDesktopMenuAction: (action) => ipcRenderer.invoke("run-desktop-menu-action", action),
  setBackgroundColor: (color: string) => ipcRenderer.invoke("set-background-color", color),
  exportDebugLogs: () => ipcRenderer.invoke("export-debug-logs"),
  recordFatalRendererError: (error) => ipcRenderer.invoke("record-fatal-renderer-error", error),
}

contextBridge.exposeInMainWorld("api", api)
