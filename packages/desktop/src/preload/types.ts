import type { DesktopMenuAction } from "@opencode-ai/app/desktop-menu"
import type { WslServersPlatform } from "@opencode-ai/app/wsl/types"
import type { UpdaterState } from "@opencode-ai/app/updater"
import type {
  RemoteControlSession,
  RemoteControlStartResult,
  RemoteControlState,
} from "@opencode-ai/app/remote-control"
export type {
  WslDistroProbe,
  WslInstalledDistro,
  WslJob,
  WslOnlineDistro,
  WslOpencodeCheck,
  WslRuntimeCheck,
  WslServerConfig,
  WslServerItem,
  WslServerRuntime,
  WslServersEvent,
  WslServersState,
} from "@opencode-ai/app/wsl/types"

export type ServerReadyData = {
  url: string
  username: string | null
  password: string | null
}

export type WslServersAPI = WslServersPlatform
export type UpdaterAPI = {
  subscribe: (cb: (state: UpdaterState) => void) => Promise<() => void>
  check: () => Promise<UpdaterState>
  install: () => Promise<void>
}

export type RemoteControlAPI = {
  subscribe: (cb: (state: RemoteControlState) => void) => Promise<() => void>
  start: (directory: string) => Promise<RemoteControlStartResult>
  stop: () => Promise<RemoteControlState>
  session: (info: RemoteControlSession) => Promise<void>
}

export type PilotScreenCapture = {
  dataUrl: string
  width: number
  height: number
  displayName: string
}

export type PilotWindowCapture = {
  id: string
  name: string
  thumbnailDataUrl: string
}

export type PilotClipboardImage = {
  dataUrl: string
  width: number
  height: number
}

export type PilotContextSnapshot = {
  screen: PilotScreenCapture | null
  windows: PilotWindowCapture[]
  clipboardText: string | null
  clipboardImage: PilotClipboardImage | null
  capturedAt: number
}

export type PilotMiniScope = "read-only" | "workspace" | "full"

export type PilotSaveSkillInput = {
  name: string
  description?: string
  prompt: string
  overwrite?: boolean
  mini?: boolean
  schedule?: string
  folder?: string
  scope?: PilotMiniScope
}

export type PilotSaveSkillResult =
  | { ok: true; slug: string; path: string }
  | { ok: false; exists?: boolean; slug?: string; path?: string; error: string }

export type PilotSaveScheduleInput = {
  prompt: string
  at: string
  directory: string
  name?: string
}

export type PilotSaveScheduleResult = {
  ok: boolean
  message: string
  command: string
}

export type PilotHomeThread = {
  sessionID: string
  directory: string
  updatedAt: number
}

export type PilotProactivePreset = {
  id: string
  name: string
  description: string
  at: string
  scope: PilotMiniScope
  prompt: string
}

export type PilotBriefRun = {
  name: string
  started: number
  ended: number
  result: "ok" | "no-changes" | "failed" | "timeout" | "skipped"
  sessionID: string | null
  branch: string | null
  filesChanged: number
  summary: string
}

export type PilotActiveSchedule = {
  name: string
  at: string
  dir: string
  prompt: string
}

export type PilotLocalMini = {
  slug: string
  name: string
  description: string
  prompt: string
  path: string
  mini: boolean
  schedule?: string
  folder?: string
  scope: PilotMiniScope
}

export type PilotMemorySummary = {
  dir: string
  count: number
  titles: string[]
}

export type PilotContinuitySnapshot = {
  homeThread: PilotHomeThread | null
  recentRuns: PilotBriefRun[]
  schedules: PilotActiveSchedule[]
  minis: PilotLocalMini[]
  memory: PilotMemorySummary
  presets: PilotProactivePreset[]
}

export type PilotSaveMiniInput = {
  name: string
  description?: string
  prompt: string
  scope?: PilotMiniScope
  schedule?: string
  folder?: string
  overwrite?: boolean
}

export type PilotSaveMiniResult = {
  skill: PilotSaveSkillResult
  schedule?: PilotSaveScheduleResult
}

export type PilotAPI = {
  open: () => Promise<void>
  hide: () => Promise<void>
  resize: (height: number) => Promise<void>
  getDefaultDirectory: () => Promise<string>
  captureContext: (opts?: {
    includeScreen?: boolean
    includeWindows?: boolean
    includeClipboard?: boolean
  }) => Promise<PilotContextSnapshot>
  expandToMain: (payload?: { directory?: string; sessionID?: string }) => Promise<void>
  saveSkill: (input: PilotSaveSkillInput) => Promise<PilotSaveSkillResult>
  saveSchedule: (input: PilotSaveScheduleInput) => Promise<PilotSaveScheduleResult>
  getContinuity: () => Promise<PilotContinuitySnapshot>
  setHomeThread: (thread: PilotHomeThread) => Promise<void>
  clearHomeThread: () => Promise<void>
  saveMini: (input: PilotSaveMiniInput) => Promise<PilotSaveMiniResult>
  onSummon: (cb: () => void) => () => void
  onNavigate: (cb: (href: string) => void) => () => void
}

export type LinuxDisplayBackend = "wayland" | "auto"
export type TitlebarTheme = {
  mode: "light" | "dark"
}
export type FatalRendererError = {
  error: string
  url: string
  version?: string
  platform: string
  os?: string
}

export type ElectronAPI = {
  killSidecar: () => Promise<void>
  awaitInitialization: () => Promise<ServerReadyData>
  wslServers: WslServersAPI
  updater: UpdaterAPI
  remoteControl: RemoteControlAPI
  pilot: PilotAPI
  consumeInitialDeepLinks: () => Promise<string[]>
  getDefaultServerUrl: () => Promise<string | null>
  setDefaultServerUrl: (url: string | null) => Promise<void>
  getDisplayBackend: () => Promise<LinuxDisplayBackend | null>
  setDisplayBackend: (backend: LinuxDisplayBackend | null) => Promise<void>
  parseMarkdownCommand: (markdown: string) => Promise<string>
  checkAppExists: (appName: string) => Promise<boolean>
  resolveAppPath: (appName: string) => Promise<string | null>
  storeGet: (name: string, key: string) => Promise<string | null>
  storeSet: (name: string, key: string, value: string) => Promise<void>
  storeDelete: (name: string, key: string) => Promise<void>
  storeClear: (name: string) => Promise<void>
  storeKeys: (name: string) => Promise<string[]>
  storeLength: (name: string) => Promise<number>

  getWindowCount: () => Promise<number>
  onMenuCommand: (cb: (id: string) => void) => () => void
  onDeepLink: (cb: (urls: string[]) => void) => () => void
  onFocusComposer: (cb: () => void) => () => void

  openDirectoryPicker: (opts?: {
    multiple?: boolean
    title?: string
    defaultPath?: string
  }) => Promise<string | string[] | null>
  openFilePicker: (opts?: {
    multiple?: boolean
    title?: string
    defaultPath?: string
    extensions?: string[]
  }) => Promise<{ token: string; files: { path: string; name: string; size: number }[] } | null>
  readPickedFile: (token: string, path: string) => Promise<ArrayBuffer>
  releasePickedFiles: (token: string) => Promise<void>
  saveFilePicker: (opts?: { title?: string; defaultPath?: string }) => Promise<string | null>
  openLink: (url: string) => void
  openPath: (path: string, app?: string) => Promise<void>
  readClipboardImage: () => Promise<{ buffer: ArrayBuffer; width: number; height: number } | null>
  captureScreen: () => Promise<{ buffer: ArrayBuffer; width: number; height: number } | null>
  showNotification: (title: string, body?: string) => void
  getWindowFocused: () => Promise<boolean>
  setWindowFocus: () => Promise<void>
  showWindow: () => Promise<void>
  relaunch: () => void
  getZoomFactor: () => Promise<number>
  setZoomFactor: (factor: number) => Promise<void>
  getPinchZoomEnabled: () => Promise<boolean>
  setPinchZoomEnabled: (enabled: boolean) => Promise<void>
  onPinchZoomEnabledChanged: (cb: (enabled: boolean) => void) => () => void
  onZoomFactorChanged: (cb: (factor: number) => void) => () => void
  setTitlebar: (theme: TitlebarTheme) => Promise<void>
  runDesktopMenuAction: (action: DesktopMenuAction) => Promise<void>
  setBackgroundColor: (color: string) => Promise<void>
  exportDebugLogs: () => Promise<string>
  recordFatalRendererError: (error: FatalRendererError) => Promise<void>
}
