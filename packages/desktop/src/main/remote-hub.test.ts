// Stage 2 item 14 part C (6 Dec): the window's one handle on Remote Control follows whichever sidecar is current.
import { describe, expect, test } from "bun:test"
import { createRemoteHub } from "./remote-hub"
import type { SidecarRemote } from "./server"
import type { RemoteState } from "./sidecar-remote"

function fakeSidecar(initial: RemoteState = { status: { state: "off" } }) {
  let state = initial
  const listeners = new Set<(s: RemoteState) => void>()
  const calls: unknown[][] = []
  const remote: SidecarRemote = {
    start: async (directory, version) => {
      calls.push(["start", directory, version])
      return { ok: true, status: { state: "on", link: "praex.ai/rc", key: "k" } }
    },
    stop: async () => {
      calls.push(["stop"])
      return { status: { state: "off" } }
    },
    session: (info) => calls.push(["session", info]),
    state: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const emit = (next: RemoteState) => {
    state = next
    for (const l of listeners) l(next)
  }
  return { remote, calls, emit, listeners }
}

describe("createRemoteHub", () => {
  test("with no sidecar it is off and a start fails plainly", async () => {
    const hub = createRemoteHub(() => "0.1.43")
    expect(hub.state()).toEqual({ status: { state: "off" } })
    expect(await hub.start("/work/a")).toMatchObject({ ok: false, code: "connection" })
  })

  test("passes starts on with the app's version and relays the sidecar's state to subscribers", async () => {
    const hub = createRemoteHub(() => "0.1.43")
    const side = fakeSidecar()
    const seen: RemoteState[] = []
    hub.subscribe((s) => seen.push(s))
    hub.attach(side.remote)
    expect(await hub.start("/work/a")).toMatchObject({ ok: true })
    expect(side.calls[0]).toEqual(["start", "/work/a", "0.1.43"])
    side.emit({ status: { state: "on", link: "praex.ai/rc", key: "k" }, directory: "/work/a" })
    expect(hub.state()).toEqual({ status: { state: "on", link: "praex.ai/rc", key: "k" }, directory: "/work/a" })
    expect(seen.at(-1)).toEqual(hub.state())
  })

  test("a non-string folder is refused before it reaches the sidecar", async () => {
    const hub = createRemoteHub(() => "0.1.43")
    const side = fakeSidecar()
    hub.attach(side.remote)
    expect(await hub.start(42)).toMatchObject({ ok: false, code: "folder" })
    expect(side.calls).toEqual([])
  })

  test("detaching (sidecar killed) reports off and stops listening to the old sidecar", () => {
    const hub = createRemoteHub(() => "0.1.43")
    const side = fakeSidecar({ status: { state: "on", link: "praex.ai/rc", key: "k" }, directory: "/work/a" })
    hub.attach(side.remote)
    expect(hub.state().status.state).toBe("on")
    hub.attach(null)
    expect(hub.state()).toEqual({ status: { state: "off" } })
    expect(side.listeners.size).toBe(0)
    side.emit({ status: { state: "reconnecting", link: "praex.ai/rc", key: "k" }, directory: "/work/a" })
    expect(hub.state()).toEqual({ status: { state: "off" } })
  })

  test("a respawned sidecar replaces the old one", async () => {
    const hub = createRemoteHub(() => "0.1.43")
    const first = fakeSidecar()
    const second = fakeSidecar()
    hub.attach(first.remote)
    hub.attach(second.remote)
    await hub.start("/work/a")
    hub.session({ title: "t" })
    hub.session("not an object")
    expect(first.calls).toEqual([])
    expect(second.calls).toEqual([
      ["start", "/work/a", "0.1.43"],
      ["session", { title: "t" }],
    ])
  })
})
