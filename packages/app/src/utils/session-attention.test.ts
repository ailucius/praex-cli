import { describe, expect, test } from "bun:test"
import type { PermissionRequest, QuestionRequest, Session } from "@opencode-ai/sdk/v2/client"
import {
  type AttentionDirectory,
  pickUpSessions,
  RECENT_MS,
  rootSession,
  waitingRoots,
  waitingSessions,
  withElsewhere,
} from "./session-attention"
import { parseLive, type LiveEntry } from "./session-live"

const NOW = 1_800_000_000_000
const HOUR = 60 * 60 * 1000

function session(id: string, input: { updated?: number; parentID?: string; archived?: number; dir?: string } = {}) {
  return {
    id,
    slug: id,
    projectID: "p",
    directory: input.dir ?? "/repo",
    parentID: input.parentID,
    title: `title ${id}`,
    version: "1",
    time: { created: NOW - 10 * HOUR, updated: input.updated ?? NOW - 10 * HOUR, archived: input.archived },
  } as Session
}

const permission = (sessionID: string) => ({ id: `per_${sessionID}`, sessionID }) as PermissionRequest
const question = (sessionID: string) => ({ id: `que_${sessionID}`, sessionID }) as QuestionRequest

function dir(input: Partial<AttentionDirectory> & { session: Session[] }): AttentionDirectory {
  return { directory: "/repo", permission: {}, question: {}, status: {}, ...input }
}

const none = () => ({ count: 0, error: false })

describe("rootSession", () => {
  test("walks a subagent up to its root", () => {
    const list = [session("root"), session("child", { parentID: "root" }), session("grand", { parentID: "child" })]
    const byID = new Map(list.map((item) => [item.id, item]))
    expect(rootSession("grand", byID)?.id).toBe("root")
    expect(rootSession("root", byID)?.id).toBe("root")
  })

  test("stops at the highest parent the store holds, and gives undefined for an unknown session", () => {
    const list = [session("child", { parentID: "gone" })]
    const byID = new Map(list.map((item) => [item.id, item]))
    expect(rootSession("child", byID)?.id).toBe("child")
    expect(rootSession("nope", byID)).toBeUndefined()
  })

  test("a parent loop does not hang", () => {
    const list = [session("a", { parentID: "b" }), session("b", { parentID: "a" })]
    const byID = new Map(list.map((item) => [item.id, item]))
    expect(["a", "b"]).toContain(rootSession("a", byID)?.id ?? "")
  })
})

describe("waitingSessions", () => {
  test("a pending question or permission request puts its root session in the list", () => {
    const store = dir({
      session: [session("s1"), session("s2"), session("s3"), session("sub", { parentID: "s3" })],
      question: { s1: [question("s1")] },
      permission: { s2: [permission("s2")], sub: [permission("sub")] },
    })
    const items = waitingSessions([store])
    expect(items.map((item) => [item.session.id, item.kind])).toEqual([
      ["s1", "question"],
      ["s2", "permission"],
      ["s3", "permission"],
    ])
  })

  test("a question wins over a permission request on the same session", () => {
    const store = dir({
      session: [session("s1"), session("sub", { parentID: "s1" })],
      permission: { s1: [permission("s1")] },
      question: { sub: [question("sub")] },
    })
    expect(waitingSessions([store]).map((item) => [item.session.id, item.kind])).toEqual([["s1", "question"]])
  })

  test("empty request lists, archived sessions and sessions the store does not hold are left out", () => {
    const store = dir({
      session: [session("s1"), session("old", { archived: NOW - HOUR })],
      question: { s1: [] },
      permission: { old: [permission("old")], unknown: [permission("unknown")] },
    })
    expect(waitingSessions([store])).toEqual([])
  })

  test("several folders keep their own sessions, newest first within a kind", () => {
    const a = dir({
      directory: "/a",
      session: [session("a1", { updated: NOW - 3 * HOUR })],
      question: { a1: [question("a1")] },
    })
    const b = dir({
      directory: "/b",
      session: [session("b1", { updated: NOW - HOUR })],
      question: { b1: [question("b1")] },
    })
    const items = waitingSessions([a, b])
    expect(items.map((item) => [item.directory, item.session.id])).toEqual([
      ["/b", "b1"],
      ["/a", "a1"],
    ])
  })
})

describe("pickUpSessions", () => {
  test("orders waiting, error, finished, working, then recent; older idle sessions are left out", () => {
    const store = dir({
      session: [
        session("recent", { updated: NOW - HOUR }),
        session("working", { updated: NOW - 2 * RECENT_MS }),
        session("finished", { updated: NOW - 2 * RECENT_MS }),
        session("error", { updated: NOW - 2 * RECENT_MS }),
        session("asked", { updated: NOW - 2 * RECENT_MS }),
        session("stale", { updated: NOW - RECENT_MS - 1 }),
      ],
      question: { asked: [question("asked")] },
      status: { working: { type: "busy" } },
    })
    const unseen = (id: string) =>
      id === "finished" ? { count: 1, error: false } : id === "error" ? { count: 1, error: true } : none()
    const items = pickUpSessions({ directories: [store], unseen, now: NOW, limit: 10 })
    expect(items.map((item) => [item.session.id, item.kind])).toEqual([
      ["asked", "question"],
      ["error", "error"],
      ["finished", "finished"],
      ["working", "working"],
      ["recent", "recent"],
    ])
  })

  test("changes not reviewed rank after an unseen finish and before a running turn", () => {
    const store = dir({
      session: [
        session("working", { updated: NOW - 2 * RECENT_MS }),
        session("changed", { updated: NOW - 2 * RECENT_MS }),
        session("finished", { updated: NOW - 2 * RECENT_MS }),
        session("busy-changed", { updated: NOW - 2 * RECENT_MS }),
      ],
      status: { working: { type: "busy" }, "busy-changed": { type: "busy" } },
    })
    const unseen = (id: string) => (id === "finished" ? { count: 1, error: false } : none())
    const unreviewed = (item: Session) => item.id !== "working"
    const items = pickUpSessions({ directories: [store], unseen, unreviewed, now: NOW, limit: 10 })
    expect(items.map((item) => [item.session.id, item.kind])).toEqual([
      ["finished", "finished"],
      ["changed", "unreviewed"],
      ["working", "working"],
      ["busy-changed", "working"],
    ])
  })

  test("a retrying turn counts as working; an idle one does not", () => {
    const store = dir({
      session: [session("retry", { updated: NOW - 2 * RECENT_MS }), session("idle", { updated: NOW - 2 * RECENT_MS })],
      status: { retry: { type: "retry", attempt: 1, message: "x", next: NOW }, idle: { type: "idle" } },
    })
    const items = pickUpSessions({ directories: [store], unseen: none, now: NOW })
    expect(items.map((item) => item.session.id)).toEqual(["retry"])
  })

  test("child and archived sessions never show on their own, and the list is capped", () => {
    const store = dir({
      session: [
        session("a", { updated: NOW - 1 }),
        session("b", { updated: NOW - 2 }),
        session("c", { updated: NOW - 3 }),
        session("sub", { parentID: "a", updated: NOW }),
        session("gone", { archived: NOW, updated: NOW }),
      ],
    })
    const items = pickUpSessions({ directories: [store], unseen: none, now: NOW, limit: 2 })
    expect(items.map((item) => item.session.id)).toEqual(["a", "b"])
  })

  test("nothing to show gives an empty list", () => {
    expect(pickUpSessions({ directories: [dir({ session: [] })], unseen: none, now: NOW })).toEqual([])
  })
})

describe("waitingRoots (the dot on a sidebar row)", () => {
  test("a pending request marks its root session, a subagent's too", () => {
    const sessions = [session("top"), session("child", { parentID: "top" }), session("other"), session("quiet")]
    const roots = waitingRoots(
      dir({
        session: sessions,
        permission: { child: [permission("child")] },
        question: { other: [question("other")] },
      }),
    )
    expect([...roots].sort()).toEqual(["other", "top"])
  })

  test("empty request lists mark nothing", () => {
    expect(waitingRoots(dir({ session: [session("a")], permission: { a: [] }, question: { a: undefined } })).size).toBe(
      0,
    )
  })
})

describe("sessions another process runs", () => {
  const entry = (over: Partial<LiveEntry>): LiveEntry => ({
    sessionID: "t",
    directory: "/repo",
    status: "busy",
    permission: 0,
    question: 0,
    pid: 42,
    client: "terminal",
    ...over,
  })

  test("a waiting terminal session joins Needs you with its client; working-only ones do not", () => {
    const own = waitingSessions([
      dir({ session: [session("mine", { updated: NOW })], question: { mine: [question("mine")] } }),
    ])
    const info: Record<string, Session> = {
      t1: session("t1", { updated: NOW - HOUR }),
      t2: session("t2", { updated: NOW - 2 * HOUR }),
      busy: session("busy"),
    }
    const items = withElsewhere(
      own,
      [
        entry({ sessionID: "t1", permission: 1 }),
        entry({ sessionID: "t2", question: 1, permission: 2 }),
        entry({ sessionID: "busy" }),
      ],
      (id) => info[id],
    )
    expect(items.map((x) => [x.session.id, x.kind, x.client])).toEqual([
      ["mine", "question", undefined],
      ["t2", "question", "terminal"],
      ["t1", "permission", "terminal"],
    ])
  })

  test("not loaded yet, subagent, archived and already listed sessions are left out", () => {
    const info: Record<string, Session> = {
      child: session("child", { parentID: "x" }),
      old: session("old", { archived: NOW }),
      mine: session("mine"),
    }
    const own = waitingSessions([dir({ session: [info.mine], permission: { mine: [permission("mine")] } })])
    const items = withElsewhere(
      own,
      ["unknown", "child", "old", "mine"].map((id) => entry({ sessionID: id, question: 1 })),
      (id) => info[id],
    )
    expect(items.map((x) => [x.session.id, x.client])).toEqual([["mine", undefined]])
  })

  test("the event is read defensively", () => {
    expect(parseLive(undefined)).toEqual([])
    expect(parseLive({ sessions: "no" })).toEqual([])
    expect(
      parseLive({
        sessions: [
          { sessionID: "a", directory: "/r", status: "retry", permission: 2, question: -1, pid: 7, client: "server" },
          { sessionID: "", directory: "/r" },
          { sessionID: "b" },
          null,
          { sessionID: "c", directory: "/r", status: "weird", permission: 1.5 },
        ],
      }),
    ).toEqual([
      { sessionID: "a", directory: "/r", status: "retry", permission: 2, question: 0, pid: 7, client: "server" },
      { sessionID: "c", directory: "/r", status: "idle", permission: 0, question: 0, pid: 0, client: "terminal" },
    ])
  })
})
