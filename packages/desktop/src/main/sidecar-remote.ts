// Stage 2 item 14 part C (6 Dec): Remote Control in the desktop's server process (the sidecar). The tunnel is the
// terminal's own (createRemoteControl) with the same gates, serving the phone in-process through the same server.
// Main drives it over the sidecar's private message port; nothing new listens on the network or on this computer.
//
// Scope is one folder, as in the terminal: the project it was turned on in, plus that project's worktrees. Turning it
// on in another folder moves it there (the old tunnel closes, the new one gets a new key).
//
// Approval mode is always "manual". The desktop's auto-accept lives in the app window (it answers permission asks
// itself); the server-side rules stay "ask". So a phone-driven run asks, and if this desktop has auto-accept on for
// that session, the open window answers it, exactly as the desktop shows. The phone can never raise a session's mode.
import { stat } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"
import type {
  RemoteControlSession as RemoteSessionInfo,
  RemoteControlStartResult as RemoteStartResult,
  RemoteControlState as RemoteState,
  RemoteControlStatus as RemoteStatus,
} from "@opencode-ai/app/remote-control"

export type { RemoteSessionInfo, RemoteStartResult, RemoteState, RemoteStatus }

type ControlResult =
  | { ok: true; status: RemoteStatus }
  | { ok: false; message: string; code: "signed-out" | "too-many" | "relay-address" | "connection" }

export type RemoteControlHandle = {
  start(): Promise<ControlResult>
  stop(): void
  setSession(next: RemoteSessionInfo): void
}

export type CreateRemoteControl = (input: {
  directory: string
  version?: string
  dispatch: (req: Request) => Promise<Response>
  mode: () => "manual" | "auto"
  onStatus: (status: RemoteStatus) => void
}) => RemoteControlHandle

export type RemoteDeps = {
  /** The server module's Remote Control pieces, loaded once the server runs. */
  load: () => Promise<{ createRemoteControl: CreateRemoteControl; dispatch: (req: Request) => Promise<Response> }>
  onState: (state: RemoteState) => void
  isDirectory?: (path: string) => Promise<boolean>
}

const isDirectory = (path: string) =>
  stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  )

export function createSidecarRemote(deps: RemoteDeps) {
  let current: { control: RemoteControlHandle; root: string } | undefined
  let state: RemoteState = { status: { state: "off" } }
  const report = (next: RemoteState) => {
    state = next
    deps.onState(next)
  }

  return {
    state: () => state,

    async start(directory: unknown, version?: unknown): Promise<RemoteStartResult> {
      if (
        typeof directory !== "string" ||
        !isAbsolute(directory) ||
        !(await (deps.isDirectory ?? isDirectory)(directory))
      )
        return { ok: false, code: "folder", message: "Remote Control needs a project folder on this computer." }
      const root = resolve(directory)
      if (current && current.root !== root) {
        const old = current
        current = undefined
        old.control.stop()
      }
      if (!current) {
        let loaded: Awaited<ReturnType<RemoteDeps["load"]>>
        try {
          loaded = await deps.load()
        } catch {
          if (!current) report({ status: { state: "off" } })
          return {
            ok: false,
            code: "connection",
            message: "Couldn't start Remote Control. Restart Praex and try again.",
          }
        }
        const { createRemoteControl, dispatch } = loaded
        // another start may have set one up while the server module loaded
        if (current && (current as { root: string }).root !== root) return superseded()
        if (!current) {
          const holder: { control?: RemoteControlHandle } = {}
          const control = createRemoteControl({
            directory: root,
            version: typeof version === "string" ? version : undefined,
            dispatch,
            mode: () => "manual",
            onStatus: (status) => {
              if (current?.control === holder.control) report({ status, directory: root })
            },
          })
          holder.control = control
          current = { control, root }
        }
      }
      const mine = current
      const result = await mine.control.start()
      if (current !== mine) return superseded()
      return result.ok ? result : { ok: false, code: result.code, message: result.message }
    },

    stop(): RemoteState {
      const old = current
      current = undefined
      old?.control.stop()
      report({ status: { state: "off" } })
      return state
    },

    /** The session open in the window, so the phone lists its title and opens straight into it. */
    session(info: RemoteSessionInfo) {
      const clean: RemoteSessionInfo = {}
      if (typeof info?.title === "string") clean.title = info.title.slice(0, 200)
      if (typeof info?.sessionID === "string") clean.sessionID = info.sessionID
      if (typeof info?.directory === "string" && isAbsolute(info.directory)) clean.directory = info.directory
      current?.control.setSession(clean)
    },
  }
}

function superseded(): RemoteStartResult {
  return { ok: false, code: "superseded", message: "" }
}
