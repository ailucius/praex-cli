// Stage 2 item 14 part C (6 Dec): Remote Control in the desktop's server process, with a fake tunnel.
import { describe, expect, test } from "bun:test"
import { createSidecarRemote, type CreateRemoteControl, type RemoteState, type RemoteStatus } from "./sidecar-remote"

type Fake = {
  directory: string
  version?: string
  mode: () => "manual" | "auto"
  status: (s: RemoteStatus) => void
  stopped: boolean
  sessions: unknown[]
  next?:
    | { ok: true; status: RemoteStatus }
    | { ok: false; message: string; code: "signed-out" | "too-many" | "relay-address" | "connection" }
  gate?: Promise<void>
}

function setup(opts: { folders?: string[]; result?: Fake["next"] } = {}) {
  const made: Fake[] = []
  const states: RemoteState[] = []
  const create: CreateRemoteControl = (input) => {
    const fake: Fake = {
      directory: input.directory,
      version: input.version,
      mode: input.mode,
      status: input.onStatus,
      stopped: false,
      sessions: [],
      next: opts.result,
    }
    made.push(fake)
    return {
      async start() {
        await fake.gate
        if (fake.next) return fake.next
        const on: RemoteStatus = { state: "on", link: "praex.ai/rc", key: `k${made.indexOf(fake)}` }
        input.onStatus(on)
        return { ok: true, status: on }
      },
      stop() {
        fake.stopped = true
        input.onStatus({ state: "off" })
      },
      setSession(next) {
        fake.sessions.push(next)
      },
    }
  }
  const folders = new Set(opts.folders ?? ["/work/a", "/work/b"])
  const remote = createSidecarRemote({
    load: async () => ({ createRemoteControl: create, dispatch: async () => new Response("ok") }),
    onState: (s) => states.push(s),
    isDirectory: async (p) => folders.has(p),
  })
  return { remote, made, states }
}

describe("createSidecarRemote", () => {
  test("turns on for a project folder, always in manual approval mode, with the desktop's version", async () => {
    const { remote, made, states } = setup()
    const result = await remote.start("/work/a", "0.1.43")
    expect(result).toEqual({ ok: true, status: { state: "on", link: "praex.ai/rc", key: "k0" } })
    expect(made).toHaveLength(1)
    expect(made[0].directory).toBe("/work/a")
    expect(made[0].version).toBe("0.1.43")
    expect(made[0].mode()).toBe("manual")
    expect(states.at(-1)).toEqual({ status: { state: "on", link: "praex.ai/rc", key: "k0" }, directory: "/work/a" })
  })

  test("refuses a relative path, a missing folder or a non-string, without loading the tunnel", async () => {
    const { remote, made } = setup()
    for (const bad of ["work/a", "/work/missing", 42, undefined]) {
      const result = await remote.start(bad)
      expect(result).toMatchObject({ ok: false, code: "folder" })
    }
    expect(made).toHaveLength(0)
  })

  test("turning on in another folder closes the old tunnel and opens a new one there", async () => {
    const { remote, made, states } = setup()
    await remote.start("/work/a")
    await remote.start("/work/b")
    expect(made).toHaveLength(2)
    expect(made[0].stopped).toBe(true)
    expect(made[1].directory).toBe("/work/b")
    // the old tunnel's "off" is not reported over the new one's state
    expect(states.at(-1)).toEqual({ status: { state: "on", link: "praex.ai/rc", key: "k1" }, directory: "/work/b" })
    expect(states.some((s) => s.directory === "/work/a" && s.status.state === "off")).toBe(false)
  })

  test("the same folder again reuses the tunnel (a trailing slash is the same folder)", async () => {
    const { remote, made } = setup({ folders: ["/work/a", "/work/a/"] })
    await remote.start("/work/a")
    await remote.start("/work/a/")
    expect(made).toHaveLength(1)
  })

  test("a start overtaken by a start in another folder reports superseded, not a failure", async () => {
    const { remote, made } = setup()
    await remote.start("/work/a")
    let release!: () => void
    made[0].gate = new Promise<void>((r) => (release = r))
    const overtaken = remote.start("/work/a")
    await Bun.sleep(0) // now parked inside the tunnel's start
    const moved = await remote.start("/work/b")
    release()
    expect(await overtaken).toEqual({ ok: false, code: "superseded", message: "" })
    expect(moved).toMatchObject({ ok: true })
    expect(remote.state().directory).toBe("/work/b")
  })

  test("the tunnel's own failure comes back with its code", async () => {
    const { remote } = setup({
      result: { ok: false, message: "Remote Control needs a Praex account.", code: "signed-out" },
    })
    expect(await remote.start("/work/a")).toEqual({
      ok: false,
      code: "signed-out",
      message: "Remote Control needs a Praex account.",
    })
  })

  test("a server module that fails to load is a connection failure and reports off", async () => {
    const states: RemoteState[] = []
    const remote = createSidecarRemote({
      load: async () => {
        throw new Error("boom")
      },
      onState: (s) => states.push(s),
      isDirectory: async () => true,
    })
    expect(await remote.start("/work/a")).toMatchObject({ ok: false, code: "connection" })
    expect(states.at(-1)).toEqual({ status: { state: "off" } })
  })

  test("stop closes the tunnel and reports off", async () => {
    const { remote, made, states } = setup()
    await remote.start("/work/a")
    expect(remote.stop()).toEqual({ status: { state: "off" } })
    expect(made[0].stopped).toBe(true)
    expect(states.at(-1)).toEqual({ status: { state: "off" } })
  })

  test("session info is passed on cleaned: strings only, absolute folders only, titles capped", async () => {
    const { remote, made } = setup()
    remote.session({ title: "before any tunnel" })
    await remote.start("/work/a")
    remote.session({ title: "x".repeat(500), sessionID: "ses_1", directory: "/work/a" })
    remote.session({ title: 5, sessionID: {}, directory: "relative" } as never)
    expect(made[0].sessions).toEqual([{ title: "x".repeat(200), sessionID: "ses_1", directory: "/work/a" }, {}])
  })
})
