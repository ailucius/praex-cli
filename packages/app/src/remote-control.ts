// Stage 2 item 14 part C (6 Dec): Remote Control in the desktop app. The tunnel is the terminal's own (/rc), run by
// the desktop's local server; these are the shapes the window sees. Shared with packages/desktop (type imports only).
import type { Accessor } from "solid-js"

export const REMOTE_CONTROL_LINK = "praex.ai/rc"

export type RemoteControlStatus =
  | { state: "off" }
  | { state: "connecting" | "on" | "reconnecting"; link: string; key: string }
  | { state: "error"; message: string; reason?: "signed-out" | "too-many" }

/** The tunnel's own failures, plus the desktop's: a folder that is not one, a start overtaken by a later one. */
export type RemoteControlFailure = "signed-out" | "too-many" | "relay-address" | "connection" | "folder" | "superseded"

export type RemoteControlStartResult =
  | { ok: true; status: RemoteControlStatus }
  | { ok: false; code: RemoteControlFailure; message: string }

export type RemoteControlSession = { title?: string; sessionID?: string; directory?: string }

/** The tunnel's status and the folder it is on for. */
export type RemoteControlState = { status: RemoteControlStatus; directory?: string }

export type RemoteControlPlatform = {
  state: Accessor<RemoteControlState>
  /** Turn it on for this folder (moves it here if it is on elsewhere). */
  start(directory: string): Promise<RemoteControlStartResult>
  stop(): Promise<RemoteControlState>
  /** The session open in the window, so the phone lists its title and opens straight into it. */
  session(info: RemoteControlSession): void
}
