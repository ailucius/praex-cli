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
  model?: string
}

export type PilotSaveSkillResult =
  | { ok: true; slug: string; path: string }
  | { ok: false; exists?: boolean; slug?: string; path?: string; error: string }

export type PilotSaveScheduleInput = {
  prompt: string
  at: string
  directory: string
  name?: string
  model?: string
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
  model?: string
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
  model?: string
  overwrite?: boolean
}

export type PilotSaveMiniResult = {
  skill: PilotSaveSkillResult
  schedule?: PilotSaveScheduleResult
}

export type PulseBudgetPolicy = {
  dailyBudgetUsd: number | null
  maxRunsPerDay: number | null
  defaultWatcherModel?: string
}

export type PulseTriggerType = "git-branch" | "file-pattern" | "ci-failure"

export type PulseTrigger = {
  id: string
  name: string
  enabled: boolean
  type: PulseTriggerType
  dir: string
  prompt: string
  scope: PilotMiniScope
  model?: string
  cooldownSec: number
  branch?: string
  filePath?: string
  pattern?: string
  workflow?: string
  createdAt: number
  lastFiredAt?: number
  lastFingerprint?: string
}

export type PulseBridgeKind = "telegram" | "slack" | "imap"

export type PulseBridgeSummary = {
  kind: PulseBridgeKind
  enabled: boolean
  configured: boolean
  allowlistCount: number
  envVar: string
  target?: string
}

export type PulseApprovalStatus = "pending" | "merged" | "discarded" | "none"

export type PulseRunResult = "ok" | "no-changes" | "failed" | "timeout" | "skipped"

export type PulseRunEntry = {
  name: string
  started: number
  ended: number
  result: PulseRunResult
  sessionID: string | null
  branch: string | null
  filesChanged: number
  summary: string
  dir?: string
  model?: string
  costUsd?: number
  source?: string
  triggerId?: string
  scope?: PilotMiniScope
  reason?: string
  approvalStatus: PulseApprovalStatus
}

export type PulseDaemonSummary = {
  running: boolean
  pid?: number
  lastTickAt?: number
  pollIntervalSec?: number
}

export type PulseTodayUsage = {
  runs: number
  costUsd: number
  overBudget: boolean
  reason?: string
}

export type PulseMemoryItem = {
  slug: string
  title: string
  content: string
  pinned: boolean
  source: string
  updatedAt: number
}

export type PulsePendingMemory = {
  id: string
  slug: string
  title: string
  content: string
  source: string
  createdAt: number
  reason?: string
}

export type PulseSnapshot = {
  budget: PulseBudgetPolicy
  today: PulseTodayUsage
  daemon: PulseDaemonSummary
  runs: PulseRunEntry[]
  triggers: PulseTrigger[]
  bridges: PulseBridgeSummary[]
  memories: PulseMemoryItem[]
  pendingMemories: PulsePendingMemory[]
}

export type PulseWorktreeRef = {
  dir: string
  branch: string
}

export type PulseUpdateBudgetResult =
  | { ok: true; budget: PulseBudgetPolicy }
  | { ok: false; error: string }

export type PulseRunDiffResult =
  | { ok: true; branch: string; base: string; stat: string; diff: string; truncated: boolean }
  | { ok: false; error: string }

export type PulseApproveWorktreeResult =
  | { ok: true; branch: string; mergedInto: string; commitSha: string }
  | { ok: false; conflict?: boolean; error: string }

export type PulseDiscardWorktreeResult =
  | { ok: true; branch: string }
  | { ok: false; error: string }

export type PulseSaveMemoryInput = {
  slug?: string
  title: string
  content: string
  pinned?: boolean
  source?: string
  overwrite?: boolean
}

export type PulseSaveMemoryResult =
  | { ok: true; memory: PulseMemoryItem }
  | { ok: false; exists?: boolean; slug?: string; error: string }

export type PulseMemoryMutationResult =
  | { ok: true; memory: PulseMemoryItem }
  | { ok: false; error: string }

export type PulseMemoryForgetResult =
  | { ok: true; slug: string }
  | { ok: false; error: string }

export type PulsePendingRejectResult =
  | { ok: true; id: string }
  | { ok: false; error: string }

export type PulseDreamResult =
  | { ok: true; staged: number; skipped: number; proposals: PulsePendingMemory[] }
  | { ok: false; error: string }

export type PulseSaveTriggerInput = {
  id?: string
  name: string
  enabled?: boolean
  type: PulseTriggerType
  dir: string
  prompt: string
  scope?: PilotMiniScope
  model?: string
  cooldownSec?: number
  branch?: string
  filePath?: string
  pattern?: string
  workflow?: string
}

export type PulseSaveTriggerResult =
  | { ok: true; trigger: PulseTrigger }
  | { ok: false; error: string }

export type PulseRemoveTriggerResult =
  | { ok: true; id: string }
  | { ok: false; error: string }

export type PilotPulseAPI = {
  getSnapshot: () => Promise<PulseSnapshot>
  updateBudget: (input: PulseBudgetPolicy) => Promise<PulseUpdateBudgetResult>
  getRunDiff: (input: PulseWorktreeRef) => Promise<PulseRunDiffResult>
  approveWorktree: (input: PulseWorktreeRef) => Promise<PulseApproveWorktreeResult>
  discardWorktree: (input: PulseWorktreeRef) => Promise<PulseDiscardWorktreeResult>
  saveMemory: (input: PulseSaveMemoryInput) => Promise<PulseSaveMemoryResult>
  toggleMemoryPin: (input: { slug: string; pinned: boolean }) => Promise<PulseMemoryMutationResult>
  forgetMemory: (slug: string) => Promise<PulseMemoryForgetResult>
  approvePendingMemory: (id: string) => Promise<PulseSaveMemoryResult>
  rejectPendingMemory: (id: string) => Promise<PulsePendingRejectResult>
  dreamMemories: () => Promise<PulseDreamResult>
  saveTrigger: (input: PulseSaveTriggerInput) => Promise<PulseSaveTriggerResult>
  toggleTrigger: (input: { id: string; enabled: boolean }) => Promise<PulseSaveTriggerResult>
  removeTrigger: (id: string) => Promise<PulseRemoveTriggerResult>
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
  pulse: PilotPulseAPI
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
