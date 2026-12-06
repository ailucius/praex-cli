// Stage 2 item 14 (5 Dec): the terminal tells the phone list what waits and what runs, for its Remote Control scope only.
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Auth } from "../../src/auth"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { AppRuntime } from "../../src/effect/app-runtime"
import { BOARD_DELAY_MS, createRemoteControl, remoteBoard } from "../../src/remote"
import { SessionLive, type LiveSession } from "../../src/session/live"

// The relay's own check for a route the computer may ask the phone to open (praex-relay src/relay.ts NEXT_PATH).
const NEXT_PATH = /^\/[A-Za-z0-9_-]{1,2048}\/session(\/[A-Za-z0-9_]{1,128})?$/

const row = (sessionID: string, directory: string, s: Partial<LiveSession> = {}): LiveSession => ({
  sessionID,
  directory,
  status: "idle",
  permission: 0,
  question: 0,
  ...s,
})
const inProject = (full: string) => full === "/repo" || full.startsWith("/repo/")

describe("remoteBoard", () => {
  test("counts only sessions in scope: requests waiting, sessions working, and the route of the longest wait", () => {
    const since = new Map<string, number>()
    const rows = [
      row("ses_b", "/repo", { permission: 1 }),
      row("ses_a", "/repo/packages/app", { question: 2, status: "busy" }),
      row("ses_c", "/repo", { status: "retry" }),
      row("ses_out", "/other", { permission: 5, status: "busy" }),
      row("ses_rel", "relative", { permission: 1 }),
    ]
    const first = remoteBoard(rows, inProject, since, 1000)
    expect(first.waiting).toBe(3)
    expect(first.working).toBe(2)
    // both started waiting at the same moment: the ID decides, so the result is stable
    expect(first.next).toBe(`/${Buffer.from("/repo/packages/app").toString("base64url")}/session/ses_a`)
    expect(first.next).toMatch(NEXT_PATH)

    // ses_a is answered; a new wait in ses_d starts later; ses_b has now waited longest
    const second = remoteBoard(
      [row("ses_b", "/repo", { permission: 1 }), row("ses_d", "/repo", { permission: 1 })],
      inProject,
      since,
      2000,
    )
    expect(second).toEqual({
      waiting: 2,
      working: 0,
      next: `/${Buffer.from("/repo").toString("base64url")}/session/ses_b`,
    })
    expect([...since.keys()].sort()).toEqual(["ses_b", "ses_d"])

    expect(remoteBoard([], inProject, since, 3000)).toEqual({ waiting: 0, working: 0, next: undefined })
    expect(since.size).toBe(0)
  })
})

describe("live.ts: this process's own board", () => {
  test("own() follows the bus and onOwnChange fires only on a real change", () => {
    SessionLive.start("terminal")
    let calls = 0
    const off = SessionLive.onOwnChange(() => calls++)
    const ev = (type: string, properties: Record<string, unknown>): GlobalEvent => ({
      directory: "/own",
      payload: { type, properties },
    })
    try {
      GlobalBus.emit(
        "event",
        ev("session.created", { sessionID: "ses_own", info: { id: "ses_own", directory: "/own" } }),
      )
      GlobalBus.emit("event", ev("permission.asked", { id: "per_own", sessionID: "ses_own" }))
      GlobalBus.emit("event", ev("permission.asked", { id: "per_own", sessionID: "ses_own" }))
      expect(SessionLive.own().find((r) => r.sessionID === "ses_own")).toMatchObject({ permission: 1 })
      expect(calls).toBe(1)
      GlobalBus.emit("event", ev("permission.replied", { requestID: "per_own", sessionID: "ses_own", reply: "once" }))
      expect(SessionLive.own().find((r) => r.sessionID === "ses_own")).toBeUndefined()
      expect(calls).toBe(2)
    } finally {
      off()
    }
    GlobalBus.emit("event", ev("permission.asked", { id: "per_after", sessionID: "ses_own" }))
    expect(calls).toBe(2)
    GlobalBus.emit("event", ev("permission.replied", { requestID: "per_after", sessionID: "ses_own", reply: "once" }))
  })
})

// A stub relay that records the computer's frames.
function stubRelay() {
  const frames: any[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const key = new URL(req.url).searchParams.get("key")
      if (srv.upgrade(req, { data: { key } } as any)) return undefined
      return new Response("no", { status: 400 })
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ t: "welcome", key: (ws.data as any).key }))
      },
      message(_ws, msg) {
        frames.push(JSON.parse(String(msg)))
      },
    },
  })
  const wait = async (match: (f: any) => boolean, ms: number) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const i = frames.findIndex(match)
      if (i >= 0) return { frame: frames.splice(i, 1)[0], at: Date.now() }
      await Bun.sleep(20)
    }
    throw new Error("no matching frame within " + ms + " ms")
  }
  return { url: `http://127.0.0.1:${server.port}`, frames, wait, stop: () => server.stop(true) }
}

describe("createRemoteControl: the board goes to the relay", () => {
  const env = { url: process.env.PRAEX_RELAY_URL, fake: process.env.PRAEX_RC_FAKE_AUTH }
  let relay: ReturnType<typeof stubRelay> | undefined
  afterEach(async () => {
    relay?.stop()
    relay = undefined
    // The sign-in is process-wide: left behind, it makes Praex the default model for every later test file,
    // and their chats go to the real gateway instead of their local test server.
    await AppRuntime.runPromise(
      Effect.gen(function* () {
        yield* (yield* Auth.Service).remove("praex-cloud")
      }),
    )
    process.env.PRAEX_RELAY_URL = env.url
    process.env.PRAEX_RC_FAKE_AUTH = env.fake
    if (env.url === undefined) delete process.env.PRAEX_RELAY_URL
    if (env.fake === undefined) delete process.env.PRAEX_RC_FAKE_AUTH
  })

  test("a new wait is sent at once, a settled one within the delay, and other folders never count", async () => {
    relay = stubRelay()
    process.env.PRAEX_RELAY_URL = relay.url
    process.env.PRAEX_RC_FAKE_AUTH = "1"
    await AppRuntime.runPromise(
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        yield* auth.set("praex-cloud", {
          type: "oauth",
          refresh: "r",
          access: "test:alice",
          expires: Date.now() + 3600_000,
        })
      }),
    )
    SessionLive.start("terminal")
    const project = "/tmp/rc-board-project"
    const rc = createRemoteControl({
      directory: project,
      dispatch: async () => Response.json({}),
      mode: () => "manual",
      onStatus: () => {},
    })
    const ev = (directory: string, type: string, properties: Record<string, unknown>): GlobalEvent => ({
      directory,
      payload: { type, properties },
    })
    try {
      const started = await rc.start()
      expect(started.ok).toBe(true)
      const hello = (await relay.wait((f) => f.t === "hello", 3000)).frame
      expect(hello).toMatchObject({ waiting: 0, working: 0 })

      // another folder: nothing is sent for it
      GlobalBus.emit(
        "event",
        ev("/tmp/elsewhere", "session.created", {
          sessionID: "ses_far",
          info: { id: "ses_far", directory: "/tmp/elsewhere" },
        }),
      )
      GlobalBus.emit("event", ev("/tmp/elsewhere", "permission.asked", { id: "per_far", sessionID: "ses_far" }))

      GlobalBus.emit(
        "event",
        ev(project, "session.created", { sessionID: "ses_near", info: { id: "ses_near", directory: project } }),
      )
      const asked = Date.now()
      GlobalBus.emit("event", ev(project, "permission.asked", { id: "per_near", sessionID: "ses_near" }))
      const waiting = await relay.wait((f) => f.t === "meta" && f.waiting === 1, 1000)
      expect(waiting.at - asked).toBeLessThan(500)
      expect(waiting.frame.next).toBe(`/${Buffer.from(project).toString("base64url")}/session/ses_near`)
      expect(JSON.stringify(waiting.frame)).not.toContain("elsewhere")

      const replied = Date.now()
      GlobalBus.emit(
        "event",
        ev(project, "permission.replied", { requestID: "per_near", sessionID: "ses_near", reply: "once" }),
      )
      const settled = await relay.wait((f) => f.t === "meta" && f.waiting === 0, BOARD_DELAY_MS + 1500)
      expect(settled.at - replied).toBeLessThan(BOARD_DELAY_MS + 1000)
      expect(settled.frame.next).toBeUndefined()

      // the far wait never made it into a frame
      expect(relay.frames.some((f) => JSON.stringify(f).includes("ses_far"))).toBe(false)
    } finally {
      rc.stop()
      GlobalBus.emit(
        "event",
        ev("/tmp/elsewhere", "permission.replied", { requestID: "per_far", sessionID: "ses_far", reply: "once" }),
      )
    }
  })
})
