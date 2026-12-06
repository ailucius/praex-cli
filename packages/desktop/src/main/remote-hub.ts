// Stage 2 item 14 part C (6 Dec): the window's one handle on Remote Control. The local sidecar can be replaced (a
// respawn after an update that did not install), so the hub follows whichever sidecar is current and says "off" in
// between. Only the local sidecar is ever attached: not a custom default server, not a WSL server.
import type { SidecarRemote } from "./server"
import type { RemoteSessionInfo, RemoteStartResult, RemoteState } from "./sidecar-remote"

const OFF: RemoteState = { status: { state: "off" } }

export type RemoteHub = ReturnType<typeof createRemoteHub>

export function createRemoteHub(version: () => string) {
  let current: SidecarRemote | null = null
  let detach: (() => void) | undefined
  let state = OFF
  const listeners = new Set<(state: RemoteState) => void>()
  const set = (next: RemoteState) => {
    state = next
    for (const listener of listeners) listener(next)
  }

  return {
    attach(next: SidecarRemote | null) {
      detach?.()
      detach = undefined
      current = next
      if (next) detach = next.subscribe(set)
      set(next ? next.state() : OFF)
    },
    state: () => state,
    subscribe(listener: (state: RemoteState) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    start(directory: unknown): Promise<RemoteStartResult> {
      if (!current)
        return Promise.resolve({ ok: false, code: "connection", message: "The Praex server isn't running." })
      if (typeof directory !== "string")
        return Promise.resolve({ ok: false, code: "folder", message: "Remote Control needs a project folder." })
      return current.start(directory, version())
    },
    async stop(): Promise<RemoteState> {
      if (!current) return state
      return current.stop()
    },
    session(info: unknown) {
      if (!info || typeof info !== "object") return
      current?.session(info as RemoteSessionInfo)
    },
  }
}
