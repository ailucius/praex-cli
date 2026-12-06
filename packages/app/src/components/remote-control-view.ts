// Stage 2 item 14 part C (6 Dec): what the desktop's Remote Control dialog shows, kept apart from the UI for tests.
import type { RemoteControlFailure, RemoteControlState } from "@/remote-control"

/** The folder Remote Control serves for a session's directory: its project's root (worktrees are in scope there). */
export function remoteControlFolder(
  projects: readonly { worktree: string; sandboxes?: string[] }[],
  directory: string,
) {
  const project = projects.find((p) => p.worktree === directory || p.sandboxes?.includes(directory))
  return project?.worktree ?? directory
}

const trimSlash = (path: string) => (path.length > 1 ? path.replace(/[\\/]+$/, "") : path)
export const sameFolder = (a: string | undefined, b: string | undefined) => !!a && !!b && trimSlash(a) === trimSlash(b)

export const remoteControlActive = (state: RemoteControlState) =>
  state.status.state === "on" || state.status.state === "connecting" || state.status.state === "reconnecting"

export type RemoteControlError = Exclude<RemoteControlFailure, "superseded" | "relay-address">

export type RemoteControlView =
  | { kind: "off" }
  | { kind: "connecting" | "on" | "reconnecting"; folder: string }
  | { kind: "elsewhere"; folder: string }
  | { kind: "error"; error: RemoteControlError }

/**
 * What the dialog shows for `folder`, given the tunnel's state and the failure of the last Turn on in this dialog
 * (a start overtaken by a later one is not a failure).
 */
export function remoteControlView(
  state: RemoteControlState,
  folder: string,
  failure?: RemoteControlFailure,
): RemoteControlView {
  const status = state.status
  if (remoteControlActive(state)) {
    const at = state.directory ?? folder
    if (!sameFolder(at, folder)) return { kind: "elsewhere", folder: at }
    return { kind: status.state as "connecting" | "on" | "reconnecting", folder: at }
  }
  if (failure && failure !== "superseded")
    return { kind: "error", error: failure === "relay-address" ? "connection" : failure }
  if (status.state === "error") return { kind: "error", error: status.reason ?? "connection" }
  return { kind: "off" }
}
