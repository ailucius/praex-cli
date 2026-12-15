import { describe, expect, mock, test } from "bun:test"
import type { AssistantMessage, Part, UserMessage } from "@opencode-ai/sdk/v2"

// The real message-part module pulls in client-only Solid components; the grouping it
// provides is not what these tests are about.
mock.module("@opencode-ai/ui/message-part", () => ({
  renderable: (part: Part) =>
    part.type === "tool" || ((part.type === "text" || part.type === "reasoning") && !!part.text?.trim()),
  groupParts: (refs: { messageID: string; part: Part }[]) =>
    refs.map((ref) => ({ type: "part", key: ref.part.id, ref: { messageID: ref.messageID, partID: ref.part.id } })),
}))
const { Timeline, TimelineRow, turnOwners, activeTurnID } = await import("./message-timeline.data")

const user = { id: "msg_user", sessionID: "ses_1", role: "user", time: { created: 1 } } as unknown as UserMessage

function assistant(id: string, summary: boolean) {
  return {
    id,
    sessionID: "ses_1",
    role: "assistant",
    parentID: user.id,
    summary,
    mode: summary ? "compaction" : "build",
    finish: "stop",
    time: { created: 2, completed: 3 },
  } as unknown as AssistantMessage
}

const template = "## Goal\n(none)\n\n## Constraints & Preferences\n(none)\n\n## Next Steps\n(none)"

function rows(parts: Record<string, Part[]>, assistants: AssistantMessage[]) {
  return Timeline.constructMessageRows(user, (id) => parts[id] ?? [], assistants, 1, "idle", false)
}

describe("Timeline.constructMessageRows compaction", () => {
  test("shows the divider and hides the summary template", () => {
    const result = rows(
      {
        [user.id]: [{ id: "prt_c", type: "compaction", auto: true } as unknown as Part],
        msg_summary: [{ id: "prt_t", type: "text", text: template } as unknown as Part],
      },
      [assistant("msg_summary", true)],
    )
    const tags = result.map((row) => row._tag)
    expect(tags).toContain("TurnDivider")
    expect(tags).not.toContain("AssistantPart")
  })

  test("still renders ordinary assistant replies", () => {
    const result = rows({ msg_reply: [{ id: "prt_r", type: "text", text: "hello" } as unknown as Part] }, [
      assistant("msg_reply", false),
    ])
    expect(result.map((row) => row._tag)).toContain("AssistantPart")
  })
})

describe("Timeline.constructMessageRows thinking", () => {
  const streaming = { ...assistant("msg_live", false), time: { created: 2 } } as unknown as AssistantMessage
  const busy = (parts: Record<string, Part[]>) =>
    Timeline.constructMessageRows(user, (id) => parts[id] ?? [], [streaming], 1, "busy", true).map((row) => row._tag)

  test("shows one Thinking status before anything streams", () => {
    expect(busy({}).filter((tag) => tag === "Thinking")).toHaveLength(1)
  })

  test("hands over to the reasoning row once thinking streams, never both", () => {
    const tags = busy({
      msg_live: [
        { id: "prt_think", type: "reasoning", text: "Weighing options", time: { start: 2 } } as unknown as Part,
      ],
    })
    expect(tags).toContain("AssistantPart")
    expect(tags).not.toContain("Thinking")
  })
})

describe("Timeline.constructMessageRows stopped replies", () => {
  const reply = { msg_reply: [{ id: "prt_r", type: "text", text: "The story begins and then" } as unknown as Part] }
  const dividers = (message: AssistantMessage) =>
    rows(reply, [message]).flatMap((row) => (row._tag === "TurnDivider" ? [row.label] : []))

  test("10-22: a reply cut at the output limit says so", () => {
    expect(dividers({ ...assistant("msg_reply", false), finish: "length" } as AssistantMessage)).toEqual(["cutoff"])
  })

  test("an interrupted reply shows Interrupted, not a cut-off", () => {
    const aborted = {
      ...assistant("msg_reply", false),
      finish: undefined,
      error: { name: "MessageAbortedError", data: { message: "Aborted" } },
    } as unknown as AssistantMessage
    expect(dividers(aborted)).toEqual(["interrupted"])
  })

  test("a finished reply has no divider", () => {
    expect(dividers(assistant("msg_reply", false))).toEqual([])
  })
})

describe("Timeline.constructMessageRows run view", () => {
  const read = {
    id: "prt_read",
    type: "tool",
    tool: "read",
    state: {
      status: "completed",
      input: { filePath: "/w/calc.py" },
      output: "",
      metadata: {},
      time: { start: 2, end: 3 },
    },
  } as unknown as Part
  const edit = {
    id: "prt_edit",
    type: "tool",
    tool: "edit",
    state: {
      status: "completed",
      input: { filePath: "/w/calc.py" },
      output: "",
      metadata: { filediff: { additions: 2, deletions: 0 } },
      time: { start: 3, end: 4 },
    },
  } as unknown as Part
  const bash = {
    id: "prt_bash",
    type: "tool",
    tool: "bash",
    state: {
      status: "completed",
      input: { command: "python3 test_calc.py" },
      output: "ok",
      metadata: { exit: 0 },
      time: { start: 4, end: 5 },
    },
  } as unknown as Part
  const quick = { id: "prt_quick", type: "reasoning", text: "hmm", time: { start: 2, end: 900 } } as unknown as Part
  const long = { id: "prt_long", type: "reasoning", text: "a plan", time: { start: 2, end: 5000 } } as unknown as Part
  const note = { id: "prt_note", type: "text", text: "Let me look at calc.py." } as unknown as Part
  const answer = { id: "prt_answer", type: "text", text: "Fixed add() in calc.py." } as unknown as Part
  const reply = {
    ...assistant("msg_work", false),
    time: { created: 2, completed: 38_001 },
  } as unknown as AssistantMessage
  const changed = {
    ...user,
    summary: {
      diffs: [
        { file: "calc.py", additions: 2, deletions: 0 },
        { file: "__pycache__/calc.cpython-312.pyc", additions: 0, deletions: 0 },
      ],
    },
  } as unknown as UserMessage
  const parts = { msg_work: [quick, note, read, long, edit, bash, answer] }
  const build = (
    view: { workOpen?: boolean; diffsOpen?: boolean } = {},
    status: "idle" | "busy" = "idle",
    active = false,
    message: UserMessage = changed,
  ) =>
    Timeline.constructMessageRows(
      message,
      (id) => parts[id as keyof typeof parts] ?? [],
      [reply],
      1,
      status,
      active,
      view,
    )
  const partIDs = (rows: ReturnType<typeof build>) =>
    rows.flatMap((row) => (row._tag === "AssistantPart" && row.group.type === "part" ? [row.group.ref.partID] : []))

  test("a finished turn folds its steps into one line over the answer", () => {
    const rows = build()
    const work = rows.find((row) => row._tag === "WorkSummary")
    expect(work).toMatchObject({ durationMs: 38_000, read: 1, edited: 1, ran: 1, searched: 0 })
    expect(partIDs(rows)).toEqual(["prt_answer"])
    const tags = rows.map((row) => row._tag)
    expect(tags.indexOf("WorkSummary")).toBeLessThan(tags.indexOf("AssistantPart"))
  })

  test("opening the line brings the rows back in order, thinking under two seconds left out", () => {
    expect(partIDs(build({ workOpen: true }))).toEqual([
      "prt_note",
      "prt_read",
      "prt_long",
      "prt_edit",
      "prt_bash",
      "prt_answer",
    ])
  })

  test("a running turn keeps its live rows and has no receipt", () => {
    const rows = build({}, "busy", true)
    const tags = rows.map((row) => row._tag)
    expect(tags).not.toContain("WorkSummary")
    expect(tags).not.toContain("RunReceipt")
    expect(partIDs(rows)).toEqual(["prt_note", "prt_read", "prt_long", "prt_edit", "prt_bash", "prt_answer"])
  })

  test("the receipt sits under the answer; the changed-files card opens from its Changed line", () => {
    const rows = build()
    const receipt = rows.find((row) => row._tag === "RunReceipt")
    expect(receipt).toMatchObject({
      diffs: true,
      lines: [
        { label: "Changed", text: "calc.py (+2 -0)" },
        { label: "Ran", text: "python3 test_calc.py" },
      ],
    })
    const tags = rows.map((row) => row._tag)
    expect(tags.indexOf("RunReceipt")).toBeGreaterThan(tags.lastIndexOf("AssistantPart"))
    expect(tags).not.toContain("DiffSummary")
    const reviewed = build({ diffsOpen: true }).map((row) => row._tag)
    expect(reviewed.indexOf("DiffSummary")).toBe(reviewed.indexOf("RunReceipt") + 1)
  })

  test("without a Changed line the changed-files card shows as before", () => {
    const only = { msg_work: [bash, answer] }
    const rows = Timeline.constructMessageRows(
      changed,
      (id) => only[id as keyof typeof only] ?? [],
      [reply],
      1,
      "idle",
      false,
    )
    const tags = rows.map((row) => row._tag)
    expect(tags).toContain("RunReceipt")
    expect(tags).toContain("DiffSummary")
  })

  test("a turn without tools is not folded and has no receipt", () => {
    const plain = { msg_work: [long, answer] }
    const tags = Timeline.constructMessageRows(
      user,
      (id) => plain[id as keyof typeof plain] ?? [],
      [reply],
      1,
      "idle",
      false,
    ).map((row) => row._tag)
    expect(tags).not.toContain("WorkSummary")
    expect(tags).not.toContain("RunReceipt")
  })
})

describe("turn owners and the active turn (5 Dec review)", () => {
  const text = (synthetic: boolean) => [{ id: "p", type: "text", text: "x", synthetic } as unknown as Part]
  const msgs = [
    { id: "msg_a", role: "user" },
    { id: "msg_b", role: "assistant", parentID: "msg_a" },
    { id: "msg_n", role: "user" },
    { id: "msg_c", role: "assistant", parentID: "msg_n" },
  ] as const
  const parts: Record<string, Part[]> = { msg_a: text(false), msg_n: text(true) }
  const owners = turnOwners(msgs, (id) => parts[id] ?? [])

  test("a hidden nudge belongs to the person's turn before it", () => {
    expect(owners.get("msg_n")).toBe("msg_a")
    expect(owners.has("msg_a")).toBe(false)
  })

  test("a nudge with no real turn before it opens its own turn", () => {
    expect(turnOwners([{ id: "msg_n", role: "user" }], () => text(true)).size).toBe(0)
  })

  test("the reply to a nudge keeps the person's turn active", () => {
    expect(activeTurnID({ messages: msgs, pendingParent: msgs[2], busy: true, owners })).toBe("msg_a")
  })

  test("while busy with nothing pending, the last user message's owner is active", () => {
    expect(activeTurnID({ messages: msgs, busy: true, owners })).toBe("msg_a")
  })

  test("idle with nothing pending: no active turn", () => {
    expect(activeTurnID({ messages: msgs, busy: false, owners })).toBeUndefined()
  })
})

// 5 Dec (review): a row that changes is re-created in the list, and a re-created button loses keyboard focus.
// Opening the steps or the changed files must not change the summary or receipt rows themselves.
describe("summary and receipt rows keep their identity", () => {
  const lines = () => [{ label: "Changed" as const, text: "calc.py (+2 -0)" }]
  test("receipt rows with the same lines are equal", () => {
    const a = new TimelineRow.RunReceipt({ userMessageID: "msg_u", lines: lines(), diffs: true })
    const b = new TimelineRow.RunReceipt({ userMessageID: "msg_u", lines: lines(), diffs: true })
    expect(TimelineRow.equals(a, b)).toBe(true)
    const c = new TimelineRow.RunReceipt({
      userMessageID: "msg_u",
      lines: [{ label: "Ran", text: "make" }],
      diffs: true,
    })
    expect(TimelineRow.equals(a, c)).toBe(false)
  })

  test("opening the steps leaves the summary row as it was", () => {
    const parts = {
      msg_a1: [
        {
          id: "prt_t",
          type: "tool",
          tool: "read",
          state: { status: "completed", input: { filePath: "/w/a.py" }, time: { start: 0, end: 1 } },
        },
        { id: "prt_x", type: "text", text: "Done." },
      ] as unknown as Part[],
    }
    const a1 = { ...assistant("msg_a1", false) }
    const build = (workOpen: boolean) =>
      Timeline.constructMessageRows(user, (id) => parts[id as keyof typeof parts] ?? [], [a1], 1, "idle", false, {
        workOpen,
      })
    const summary = (rows: ReturnType<typeof build>) => rows.find((row) => row._tag === "WorkSummary")
    const closed = summary(build(false))
    const open = summary(build(true))
    expect(closed).toBeDefined()
    expect(TimelineRow.equals(closed!, open!)).toBe(true)
  })
})

// 15 Dec: "Cannot read properties of undefined (reading '_tag')" in TimelineRow.key took the whole conversation view
// down. While a conversation opens, one turn's rows can read as undefined for a moment; flatMap kept that as a hole.
describe("joining the turns' rows", () => {
  const a = new TimelineRow.UserMessage({ userMessageID: "msg_a", anchor: true, previousUserMessage: false })
  const b = new TimelineRow.UserMessage({ userMessageID: "msg_b", anchor: true, previousUserMessage: true })

  test("a turn without rows yet is skipped, and every row left has a key", () => {
    const rows = Timeline.joinRows([[a], undefined, [b]])
    expect(rows).toEqual([a, b])
    expect(rows.map(TimelineRow.key)).toEqual([TimelineRow.key(a), TimelineRow.key(b)])
  })

  test("a missing row inside a turn is skipped too", () => {
    expect(Timeline.joinRows([[a, undefined as never, b]])).toEqual([a, b])
  })

  test("reusing rows tolerates holes in the previous list", () => {
    const previous = [a, undefined as never]
    expect(Timeline.reuseRows(previous, [a, b])).toEqual([a, b])
  })

  test("an unchanged row keeps its old object, so the view does not redraw it", () => {
    const again = new TimelineRow.UserMessage({ userMessageID: "msg_a", anchor: true, previousUserMessage: false })
    const out = Timeline.reuseRows([a], [again, b])
    expect(out[0]).toBe(a)
    expect(out[1]).toBe(b)
  })
})
