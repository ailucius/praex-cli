// Stage 2 item 14 part C (6 Dec): what the desktop's Remote Control dialog shows.
import { describe, expect, test } from "bun:test"
import type { RemoteControlState } from "@/remote-control"
import { remoteControlActive, remoteControlFolder, remoteControlView, sameFolder } from "./remote-control-view"

const on = (directory?: string, state: "on" | "connecting" | "reconnecting" = "on"): RemoteControlState => ({
  status: { state, link: "praex.ai/rc", key: "k" },
  directory,
})
const off: RemoteControlState = { status: { state: "off" } }

describe("remoteControlFolder", () => {
  const projects = [{ worktree: "/work/app", sandboxes: ["/home/me/.local/share/praex/worktree/abc/feature"] }]
  test("a session in a project's worktree is served from the project root", () => {
    expect(remoteControlFolder(projects, "/home/me/.local/share/praex/worktree/abc/feature")).toBe("/work/app")
    expect(remoteControlFolder(projects, "/work/app")).toBe("/work/app")
  })
  test("a folder that is no known project serves itself", () => {
    expect(remoteControlFolder(projects, "/work/other")).toBe("/work/other")
  })
})

describe("sameFolder", () => {
  test("ignores a trailing separator, nothing else", () => {
    expect(sameFolder("/work/app/", "/work/app")).toBe(true)
    expect(sameFolder("C:\\work\\app\\", "C:\\work\\app")).toBe(true)
    expect(sameFolder("/work/app", "/work/apps")).toBe(false)
    expect(sameFolder("/", "/")).toBe(true)
    expect(sameFolder(undefined, "/work/app")).toBe(false)
  })
})

describe("remoteControlView", () => {
  test("off, with nothing failed", () => {
    expect(remoteControlView(off, "/work/app")).toEqual({ kind: "off" })
    expect(remoteControlActive(off)).toBe(false)
  })

  test("on, connecting or reconnecting for this folder", () => {
    expect(remoteControlView(on("/work/app"), "/work/app")).toEqual({ kind: "on", folder: "/work/app" })
    expect(remoteControlView(on("/work/app", "connecting"), "/work/app").kind).toBe("connecting")
    expect(remoteControlView(on("/work/app", "reconnecting"), "/work/app").kind).toBe("reconnecting")
  })

  test("on for another folder says where, so the user can move it or turn it off", () => {
    expect(remoteControlView(on("/work/api"), "/work/app")).toEqual({ kind: "elsewhere", folder: "/work/api" })
  })

  test("a failed Turn on shows its error; an overtaken one does not", () => {
    expect(remoteControlView(off, "/work/app", "signed-out")).toEqual({ kind: "error", error: "signed-out" })
    expect(remoteControlView(off, "/work/app", "relay-address")).toEqual({ kind: "error", error: "connection" })
    expect(remoteControlView(off, "/work/app", "superseded")).toEqual({ kind: "off" })
  })

  test("a tunnel that stopped with an error shows its reason, else a connection error", () => {
    expect(remoteControlView({ status: { state: "error", message: "m", reason: "too-many" } }, "/work/app")).toEqual({
      kind: "error",
      error: "too-many",
    })
    expect(remoteControlView({ status: { state: "error", message: "m" } }, "/work/app")).toEqual({
      kind: "error",
      error: "connection",
    })
  })

  test("once on, an earlier failure no longer shows", () => {
    expect(remoteControlView(on("/work/app"), "/work/app", "connection").kind).toBe("on")
  })
})
