import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { SessionLive, type LiveEntry, type LiveFile } from "../../src/session/live"

const ev = (type: string, properties: Record<string, unknown>, directory = "/repo"): GlobalEvent => ({
  directory,
  payload: { type, properties },
})
const created = (id: string, parentID?: string, directory = "/repo") =>
  ev("session.created", { sessionID: id, info: { id, parentID, directory } }, directory)
const status = (id: string, type: string) => ev("session.status", { sessionID: id, status: { type } })
const ask = (id: string, sessionID: string) => ev("permission.asked", { id, sessionID, permission: "bash" })
const replied = (requestID: string, sessionID: string) =>
  ev("permission.replied", { sessionID, requestID, reply: "once" })
const question = (id: string, sessionID: string) => ev("question.asked", { id, sessionID, questions: [] })

function run(events: GlobalEvent[]) {
  const state = SessionLive.empty()
  const changed = events.map((e) => SessionLive.apply(state, e))
  return { state, changed, rows: SessionLive.snapshot(state) }
}

describe("what this process writes", () => {
  test("busy and waiting sessions are written, an idle one is not", () => {
    const { rows } = run([
      created("a"),
      created("b"),
      created("c"),
      status("a", "busy"),
      ask("p1", "b"),
      status("c", "idle"),
    ])
    expect(rows).toEqual([
      { sessionID: "a", directory: "/repo", status: "busy", permission: 0, question: 0 },
      { sessionID: "b", directory: "/repo", status: "idle", permission: 1, question: 0 },
    ])
  })

  test("a subagent's requests and work count for its top-level session", () => {
    const { rows } = run([
      created("top"),
      created("child", "top"),
      created("grandchild", "child"),
      status("grandchild", "busy"),
      ask("p1", "grandchild"),
      question("q1", "child"),
    ])
    expect(rows).toEqual([{ sessionID: "top", directory: "/repo", status: "busy", permission: 1, question: 1 }])
  })

  test("a reply removes the request, and only a real change reports a change", () => {
    const { rows, changed } = run([
      created("a"),
      ask("p1", "a"),
      ask("p1", "a"),
      replied("p1", "a"),
      replied("p1", "a"),
    ])
    expect(rows).toEqual([])
    expect(changed).toEqual([false, true, false, true, false])
  })

  test("a session that goes idle waits on nothing (a cancel drops its request without a reply event)", () => {
    const { rows } = run([created("a"), status("a", "busy"), ask("p1", "a"), question("q1", "a"), status("a", "idle")])
    expect(rows).toEqual([])
  })

  test("deleting a session or disposing its folder clears it", () => {
    expect(run([created("a"), status("a", "busy"), ev("session.deleted", { sessionID: "a", info: {} })]).rows).toEqual(
      [],
    )
    const disposed = run([
      created("a"),
      created("b", undefined, "/other"),
      status("a", "busy"),
      ev("session.status", { sessionID: "b", status: { type: "busy" } }, "/other"),
      ev("server.instance.disposed", { directory: "/repo" }),
    ])
    expect(disposed.rows.map((r) => r.sessionID)).toEqual(["b"])
    expect(run([created("a"), status("a", "busy"), ev("global.disposed", {})]).rows).toEqual([])
  })

  test("a session first seen through its status takes the event's folder, and retry counts as working", () => {
    const { rows } = run([ev("session.status", { sessionID: "a", status: { type: "retry" } }, "/somewhere")])
    expect(rows).toEqual([{ sessionID: "a", directory: "/somewhere", status: "retry", permission: 0, question: 0 }])
  })

  test("a looping parent chain does not hang", () => {
    const { rows } = run([created("x", "y"), created("y", "x"), status("x", "busy")])
    expect(rows).toHaveLength(1)
  })

  test("unrelated or malformed events change nothing", () => {
    const { changed } = run([
      ev("message.part.updated", { sessionID: "a" }),
      { payload: undefined } as unknown as GlobalEvent,
      ev("permission.asked", {}),
    ])
    expect(changed).toEqual([false, false, false])
  })
})

describe("reading other processes' files", () => {
  const file = (pid: number, updated: number, sessions: Partial<LiveEntry>[]): LiveFile => ({
    version: 1,
    pid,
    client: "terminal",
    updated,
    sessions: sessions.map((s) => ({
      sessionID: "s",
      directory: "/r",
      status: "busy",
      permission: 0,
      question: 0,
      ...s,
    })),
  })
  const NOW = 1_000_000

  test("own, stale and dead processes are skipped; a newer file wins a session both report", () => {
    const out = SessionLive.merge({
      files: [
        file(1, NOW - 1000, [{ sessionID: "mine" }]),
        file(2, NOW - SessionLive.STALE_MS - 1, [{ sessionID: "stale" }]),
        file(3, NOW - 1000, [{ sessionID: "dead" }]),
        file(4, NOW - 5000, [{ sessionID: "shared", permission: 1 }]),
        file(5, NOW - 100, [{ sessionID: "shared", question: 2 }, { sessionID: "other" }]),
        undefined,
      ],
      self: 1,
      now: NOW,
      alive: (pid) => pid !== 3,
    })
    expect(out.map((x) => [x.sessionID, x.pid, x.permission, x.question])).toEqual([
      ["other", 5, 0, 0],
      ["shared", 5, 0, 2],
    ])
  })

  test("parse accepts a written file and rejects broken ones", () => {
    const good = file(7, NOW, [{ sessionID: "a" }])
    expect(SessionLive.parse(JSON.stringify(good))).toEqual(good)
    expect(SessionLive.parse("{")).toBeUndefined()
    expect(SessionLive.parse(JSON.stringify({ ...good, version: 2 }))).toBeUndefined()
    const mixed = SessionLive.parse(JSON.stringify({ ...good, sessions: [{ sessionID: 1 }, good.sessions[0]] }))
    expect(mixed?.sessions).toEqual(good.sessions)
  })

  test("a running process counts as alive and a finished one does not", () => {
    expect(SessionLive.alive(process.pid)).toBe(true)
    const done = Bun.spawnSync(["true"])
    expect(SessionLive.alive(done.pid)).toBe(false)
  })
})

describe("on disk", () => {
  test("the writer keeps its file while a session is live and removes it after; the watcher sends others' sessions", async () => {
    const dir = SessionLive.dir()
    const own = path.join(dir, `${process.pid}.json`)
    const seen: LiveEntry[][] = []
    const listener = (e: GlobalEvent) => {
      if (e.payload?.type === SessionLive.EVENT) seen.push(e.payload.properties.sessions)
    }
    GlobalBus.on("event", listener)
    try {
      SessionLive.start("terminal")
      SessionLive.watch()

      GlobalBus.emit("event", created("ses_disk", undefined, "/proj"))
      GlobalBus.emit("event", ask("per_1", "ses_disk"))
      await Bun.sleep(400)
      const written = SessionLive.parse(fs.readFileSync(own, "utf8"))
      expect(written?.sessions).toEqual([
        { sessionID: "ses_disk", directory: "/proj", status: "idle", permission: 1, question: 0 },
      ])
      expect((fs.statSync(own).mode & 0o777).toString(8)).toBe("600")
      // Its own file is never sent back to its own app.
      expect(SessionLive.current()).toEqual([])

      GlobalBus.emit("event", replied("per_1", "ses_disk"))
      await Bun.sleep(400)
      expect(fs.existsSync(own)).toBe(false)

      // Another live process (our parent) and a dead one.
      const other: LiveFile = {
        version: 1,
        pid: process.ppid,
        client: "terminal",
        updated: Date.now(),
        sessions: [{ sessionID: "ses_other", directory: "/proj", status: "busy", permission: 0, question: 1 }],
      }
      const dead = Bun.spawnSync(["true"]).pid
      fs.writeFileSync(path.join(dir, `${process.ppid}.json`), JSON.stringify(other))
      fs.writeFileSync(path.join(dir, `${dead}.json`), JSON.stringify({ ...other, pid: dead }))
      await Bun.sleep(500)
      expect(SessionLive.current()).toEqual([{ ...other.sessions[0], pid: process.ppid, client: "terminal" }])
      expect(seen.at(-1)).toEqual(SessionLive.current())
      expect(fs.existsSync(path.join(dir, `${dead}.json`))).toBe(false)

      fs.rmSync(path.join(dir, `${process.ppid}.json`))
      await Bun.sleep(500)
      expect(SessionLive.current()).toEqual([])
    } finally {
      GlobalBus.off("event", listener)
      fs.rmSync(path.join(dir, `${process.ppid}.json`), { force: true })
    }
  })

  test("a failed write leaves no temporary file, and an old one left by a killed process is swept", async () => {
    const dir = SessionLive.dir()
    const own = path.join(dir, `${process.pid}.json`)
    const temps = () => fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))
    SessionLive.start("terminal")
    SessionLive.watch()
    // A folder in the way makes the rename fail.
    fs.mkdirSync(path.join(own, "blocker"), { recursive: true })
    try {
      GlobalBus.emit("event", created("ses_fail", undefined, "/proj"))
      GlobalBus.emit("event", ask("per_fail", "ses_fail"))
      await Bun.sleep(400)
      expect(temps()).toEqual([])
    } finally {
      fs.rmSync(own, { recursive: true, force: true })
      GlobalBus.emit("event", replied("per_fail", "ses_fail"))
      await Bun.sleep(300)
    }

    const old = path.join(dir, "4242.json.abc123.tmp")
    const fresh = path.join(dir, "4243.json.def456.tmp")
    fs.writeFileSync(old, "{")
    fs.writeFileSync(fresh, "{")
    const past = (Date.now() - SessionLive.STALE_MS - 10_000) / 1000
    fs.utimesSync(old, past, past)
    SessionLive.read()
    expect(fs.existsSync(old)).toBe(false)
    expect(fs.existsSync(fresh)).toBe(true)
    fs.rmSync(fresh, { force: true })
  })

  test("the watcher keeps working after its folder is deleted and made again", async () => {
    const dir = SessionLive.dir()
    // Only ever in the tests' own temporary data folder.
    expect(dir.startsWith(path.join(os.tmpdir(), "opencode-test-data-"))).toBe(true)
    SessionLive.watch()
    fs.rmSync(dir, { recursive: true, force: true })
    await Bun.sleep(400)
    fs.mkdirSync(dir, { recursive: true })
    const other: LiveFile = {
      version: 1,
      pid: process.ppid,
      client: "server",
      updated: Date.now(),
      sessions: [{ sessionID: "ses_again", directory: "/proj", status: "idle", permission: 1, question: 0 }],
    }
    try {
      fs.writeFileSync(path.join(dir, `${process.ppid}.json`), JSON.stringify(other))
      // Well inside the 30 s periodic scan: only a live watch sees this in time.
      await Bun.sleep(600)
      expect(SessionLive.current()).toEqual([{ ...other.sessions[0], pid: process.ppid, client: "server" }])
    } finally {
      fs.rmSync(path.join(dir, `${process.ppid}.json`), { force: true })
      await Bun.sleep(400)
    }
    expect(SessionLive.current()).toEqual([])
  })
})
