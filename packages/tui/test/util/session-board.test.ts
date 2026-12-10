import { describe, expect, test } from "bun:test"
import {
  BOARD_GROUP,
  boardFooter,
  DONE_WINDOW_MS,
  describePermission,
  describeQuestion,
  pruneSeen,
  SCHEDULED_RUN_MS,
  scheduleLabel,
  sessionBoard,
  sessionsNeedingYou,
  type BoardInput,
  type BoardSession,
} from "../../src/util/session-board"

const NOW = new Date(2026, 11, 5, 20, 0, 0).getTime()
const MIN = 60_000

function s(id: string, minutesAgo: number, parentID?: string): BoardSession {
  return { id, title: id, parentID, time: { updated: NOW - minutesAgo * MIN } }
}

function board(over: Partial<BoardInput> & { sessions: BoardSession[] }) {
  const input: BoardInput = {
    order: over.sessions.filter((x) => !x.parentID).map((x) => x.id),
    status: {},
    permission: {},
    question: {},
    pinned: [],
    seen: {},
    now: NOW,
    ...over,
  }
  return sessionBoard(input).map((r) => [r.id, r.group, r.ask, r.waiting].filter((x) => x !== undefined))
}

describe("session board", () => {
  test("waiting, running and finished sessions come before the day groups, each newest first", () => {
    const sessions = [s("a", 1), s("b", 2), s("c", 3), s("d", 4), s("e", 5), s("f", 6)]
    expect(
      board({
        sessions,
        status: { b: { type: "busy" }, e: { type: "retry" } },
        permission: { d: [{ permission: "bash", patterns: ["git push origin main"] }] },
        question: { f: [{ questions: [{ question: "Which database?", header: "DB" }] }] },
        seen: { c: NOW - 10 * MIN, a: NOW - 1 * MIN },
      }),
    ).toEqual([
      ["d", BOARD_GROUP.needs, "Run git push origin main", 1],
      ["f", BOARD_GROUP.needs, "Answer: Which database?", 1],
      ["b", BOARD_GROUP.working],
      ["e", BOARD_GROUP.working],
      ["c", BOARD_GROUP.done],
      ["a", BOARD_GROUP.today],
    ])
  })

  test("a subagent's request and work count for its top-level session, and subagents get no row", () => {
    const sessions = [s("top", 5), s("child", 1, "top"), s("grandchild", 0, "child"), s("other", 2)]
    expect(
      board({
        sessions,
        permission: { grandchild: [{ permission: "edit", metadata: { filepath: "/repo/src/app/main.ts" } }] },
        question: { child: [{ questions: [{ question: "Keep the old API?" }] }] },
        status: { child: { type: "busy" } },
      }),
    ).toEqual([
      ["top", BOARD_GROUP.needs, "Edit app/main.ts", 2],
      ["other", BOARD_GROUP.today],
    ])
    expect(board({ sessions, status: { grandchild: { type: "busy" } } })[0]).toEqual(["top", BOARD_GROUP.working])
  })

  test("a session never opened here is not called done, and done expires after the window", () => {
    const sessions = [s("never", 1), s("old", DONE_WINDOW_MS / MIN + 5), s("fresh", 30)]
    const seen = { old: NOW - DONE_WINDOW_MS - 60 * MIN, fresh: NOW - 60 * MIN }
    const rows = board({ sessions, seen })
    expect(rows.find((r) => r[0] === "never")?.[1]).not.toBe(BOARD_GROUP.done)
    expect(rows.find((r) => r[0] === "fresh")?.[1]).toBe(BOARD_GROUP.done)
    expect(rows.find((r) => r[0] === "old")?.[1]).not.toBe(BOARD_GROUP.done)
  })

  test("a session seen at its latest update is not done", () => {
    const sessions = [s("a", 3)]
    expect(board({ sessions, seen: { a: NOW - 3 * MIN } })).toEqual([["a", BOARD_GROUP.today]])
  })

  test("pinned sessions keep pin order, and a pinned session that is working shows under Working", () => {
    const sessions = [s("a", 1), s("b", 2), s("c", 3), s("d", 4)]
    expect(board({ sessions, pinned: ["c", "a", "b"], status: { b: { type: "busy" } } })).toEqual([
      ["b", BOARD_GROUP.working],
      ["c", BOARD_GROUP.pinned],
      ["a", BOARD_GROUP.pinned],
      ["d", BOARD_GROUP.today],
    ])
  })

  test("older sessions are grouped by their day, in the given order", () => {
    const yesterday = 24 * 60 + 5
    const sessions = [s("today", 10), s("y1", yesterday), s("y2", yesterday + 30)]
    const rows = board({ sessions, order: ["y2", "today", "y1", "missing", "today"] })
    const label = new Date(NOW - yesterday * MIN).toDateString()
    expect(rows).toEqual([
      ["y2", label],
      ["today", BOARD_GROUP.today],
      ["y1", label],
    ])
  })

  test("only sessions in the given order are shown, so a search shows only its matches", () => {
    const sessions = [s("match", 1), s("busy", 2)]
    expect(board({ sessions, order: ["match"], status: { busy: { type: "busy" } } })).toEqual([
      ["match", BOARD_GROUP.today],
    ])
  })

  test("a broken or looping parent chain does not hang or drop the session", () => {
    const sessions = [s("loop-a", 1, "loop-b"), s("loop-b", 2, "loop-a"), s("orphan-child", 3, "gone"), s("top", 4)]
    expect(board({ sessions, permission: { "orphan-child": [{ permission: "bash", patterns: ["ls"] }] } })).toEqual([
      ["top", BOARD_GROUP.today],
    ])
  })
})

describe("what a waiting session asks", () => {
  test("permissions read as short actions", () => {
    expect(describePermission({ permission: "bash", patterns: ["npm test"] })).toBe("Run npm test")
    expect(describePermission({ permission: "bash", metadata: { command: "rm -rf build" }, patterns: [] })).toBe(
      "Run rm -rf build",
    )
    expect(describePermission({ permission: "edit", patterns: ["src/a.ts"] })).toBe("Edit src/a.ts")
    expect(describePermission({ permission: "edit" })).toBe("Edit a file")
    expect(describePermission({ permission: "webfetch", metadata: { url: "https://praex.ai" } })).toBe(
      "Fetch https://praex.ai",
    )
    expect(describePermission({ permission: "external_directory", patterns: ["/etc/nginx/*"] })).toBe(
      "Open /etc/nginx",
    )
    expect(describePermission({ permission: "doom_loop" })).toBe("Continue after repeated failures")
    expect(describePermission({ permission: "mcp_tool", patterns: ["github.create_issue"] })).toBe(
      "mcp_tool github.create_issue",
    )
  })

  test("long commands are cut to one short line", () => {
    const out = describePermission({ permission: "bash", patterns: ["echo " + "x".repeat(200) + "\n  && ls"] })
    expect(out.length).toBe(60)
    expect(out.endsWith("…")).toBe(true)
    expect(out).not.toContain("\n")
  })

  test("questions show the first question", () => {
    expect(describeQuestion({ questions: [{ question: "Use Postgres or SQLite?", header: "DB" }] })).toBe(
      "Answer: Use Postgres or SQLite?",
    )
    expect(describeQuestion({ questions: [] })).toBe("Answer a question")
  })
})

describe("hint under the prompt", () => {
  test("counts other top-level sessions that wait, not the one on screen or its subagents", () => {
    const sessions = [s("here", 1), s("here-child", 1, "here"), s("a", 2), s("b", 3), s("b-child", 3, "b")]
    const permission = {
      "here-child": [{ permission: "bash", patterns: ["ls"] }],
      a: [{ permission: "edit", patterns: ["x.ts"] }],
      "b-child": [{ permission: "bash", patterns: ["pwd"] }],
    }
    const question = { b: [{ questions: [{ question: "?" }] }] }
    const input = { sessions, permission, question, status: {} }
    expect(sessionsNeedingYou(input, "here").toSorted()).toEqual(["a", "b"])
    expect(sessionsNeedingYou(input, "here-child").toSorted()).toEqual(["a", "b"])
    expect(sessionsNeedingYou(input).toSorted()).toEqual(["a", "b", "here"])
  })
})

describe("seen map on disk", () => {
  test("keeps valid entries, newest first, up to the limit, from every project", () => {
    const seen = { a: 5, b: 9, other_project: 10, c: 7, bad: Number.NaN }
    expect(pruneSeen(seen, 3)).toEqual({ other_project: 10, b: 9, c: 7 })
    expect(Object.keys(pruneSeen(seen))).toHaveLength(4)
  })
})

describe("scheduled sessions", () => {
  // a finished run: run.ts stamps metadata.ended when it is over
  const sched = (id: string, minutesAgo: number): BoardSession => ({
    ...s(id, minutesAgo),
    metadata: { source: "schedule:nightly", ended: NOW - minutesAgo * MIN },
  })
  // a run still going in its own process: no ended yet
  const running = (id: string, minutesAgo: number): BoardSession => ({
    ...s(id, minutesAgo),
    metadata: { source: "schedule:nightly" },
  })

  test("a scheduled run still in progress is Working, not Done, seen or not", () => {
    expect(board({ sessions: [running("a", 5)] })).toEqual([["a", BOARD_GROUP.working]])
    expect(board({ sessions: [running("a", 5)], seen: { a: NOW - 10 * MIN } })).toEqual([["a", BOARD_GROUP.working]])
    expect(board({ sessions: [running("a", 5)], seen: { a: NOW - MIN } })).toEqual([["a", BOARD_GROUP.working]])
  })

  test("with no ended mark past the run's time limit it is over (stopped, or an older version): Done", () => {
    expect(SCHEDULED_RUN_MS).toBe(70 * MIN)
    expect(board({ sessions: [running("a", 71)] })).toEqual([["a", BOARD_GROUP.done]])
  })

  test("a scheduled run with no live status, updated 1 h ago and never seen, is Done", () => {
    const rows = sessionBoard({
      sessions: [sched("a", 60)],
      order: ["a"],
      status: {},
      permission: {},
      question: {},
      pinned: [],
      seen: {},
      now: NOW,
    })
    expect(rows).toEqual([{ id: "a", group: BOARD_GROUP.done, state: "done" }])
  })

  test("seen after its update, or updated 13 h ago, it falls to its day group", () => {
    expect(board({ sessions: [sched("a", 60)], seen: { a: NOW - 30 * MIN } })).toEqual([["a", BOARD_GROUP.today]])
    expect(board({ sessions: [sched("a", 13 * 60)] })).toEqual([["a", BOARD_GROUP.today]])
  })

  test("a plain session from another process with the same times stays in its day group", () => {
    expect(board({ sessions: [s("a", 60)] })).toEqual([["a", BOARD_GROUP.today]])
  })

  test("a scheduled subagent session does not count as Done", () => {
    const sub: BoardSession = { ...s("sub", 10, "top"), metadata: { source: "schedule:nightly" } }
    expect(board({ sessions: [s("top", 60), sub] })).toEqual([["top", BOARD_GROUP.today]])
  })

  test("scheduleLabel", () => {
    expect(scheduleLabel({ metadata: { source: "schedule:nightly" } })).toBe("scheduled \u00b7 nightly")
    expect(scheduleLabel({ metadata: { source: "other:nightly" } })).toBeUndefined()
    expect(scheduleLabel({ metadata: { source: 5 } })).toBeUndefined()
    expect(scheduleLabel({ metadata: { source: "schedule:" } })).toBeUndefined()
    expect(scheduleLabel({})).toBeUndefined()
  })
})

describe("board footer", () => {
  test("clips a long schedule label and a long folder name to 20 characters", () => {
    const long = { metadata: { source: "schedule:" + "a".repeat(32) } }
    expect(boardFooter(long, "x").length).toBe(20)
    expect(boardFooter({}, "b".repeat(40)).length).toBe(20)
  })
  test("short label wins over the folder; no label shows the folder as before", () => {
    expect(boardFooter({ metadata: { source: "schedule:nightly" } }, "repo")).toBe("scheduled \u00b7 nightly")
    expect(boardFooter({}, "repo")).toBe("repo")
    expect(boardFooter({}, "")).toBe("")
  })
})
