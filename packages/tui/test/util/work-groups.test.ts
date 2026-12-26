import { describe, expect, test } from "bun:test"
import type { Message, Part } from "@opencode-ai/sdk/v2"
import {
  activityHint,
  groupActivity,
  THOUGHT_MIN_MS,
} from "../../src/util/work-groups"

const user = (id: string) => ({ id, role: "user", sessionID: "s", time: { created: 1 } }) as unknown as Message
const step = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    role: "assistant",
    sessionID: "s",
    finish: "tool-calls",
    time: { created: 1, completed: 2 },
    ...extra,
  }) as unknown as Message

let serial = 0
const call = (tool: string, input: Record<string, unknown>, state: Record<string, unknown> = {}) =>
  ({
    id: `p${++serial}`,
    type: "tool",
    tool,
    state: { status: "completed", input, metadata: {}, ...state },
  }) as unknown as Part
const read = (filePath: string, state?: Record<string, unknown>) => call("read", { filePath }, state)
const edit = (filePath: string, state?: Record<string, unknown>) => call("edit", { filePath }, state)
const bash = (command: string, exit = 0, output = "") => call("bash", { command }, { metadata: { exit, output } })
const text = (value: string) => ({ id: `p${++serial}`, type: "text", text: value }) as unknown as Part
const thought = (ms: number, value = "**Plan**\n\nLook at the test.", done = true) =>
  ({
    id: `p${++serial}`,
    type: "reasoning",
    text: value,
    time: { start: 1000, end: done ? 1000 + ms : undefined },
  }) as unknown as Part

// One assistant step per list of parts, after one message from the user.
function session(...steps: Part[][]) {
  const messages = [user("m0"), ...steps.map((_, index) => step(`m${index + 1}`))]
  const parts = Object.fromEntries(steps.map((list, index) => [`m${index + 1}`, list]))
  return groupActivity(messages, { m0: [text("fix the test")], ...parts })
}

const groups = (activity: ReturnType<typeof groupActivity>) => [...new Set(activity.groups.values())]
const lines = (activity: ReturnType<typeof groupActivity>) => groups(activity).map((group) => group.line)

describe("grouped activity lines", () => {
  // 26 Dec: pressing esc during a search showed "Failed: Tool execution aborted" in red.
  test("a call the user stopped reads as stopped, not as a failure", () => {
    const activity = session([
      call("glob", { pattern: "*" }),
      call(
        "glob",
        { pattern: "**/SCOPE.md" },
        { status: "error", error: "Tool execution aborted", metadata: { interrupted: true } },
      ),
    ])
    expect(lines(activity)).toEqual(['searched "*", "**/SCOPE.md": stopped'])
    expect(groups(activity)[0]!.failures).toEqual([])
  })

  test("finished calls that follow each other fold by kind, across steps", () => {
    const first = read("/w/calc.py")
    const second = read("/w/test_calc.py")
    const activity = session(
      [first, second],
      [edit("/w/calc.py")],
      [bash("pytest", 1, "/usr/bin/python3: No module named pytest")],
      [bash("python3 test_calc.py")],
    )
    expect(lines(activity)).toEqual([
      "read calc.py, test_calc.py",
      "edited calc.py",
      "ran pytest: failed · python3 test_calc.py",
    ])
    const group = activity.groups.get(second.id)!
    expect(group.id).toBe(first.id)
    expect(group.members).toEqual([first.id, second.id])
    expect(activity.groups.get(first.id)).toBe(group)
  })

  test("a file read three times is one file", () => {
    const activity = session(
      [read("/w/calc.py")],
      [call("read", { filePath: "/w/calc.py", offset: 0, limit: 2000 })],
      [read("/w/calc.py")],
    )
    expect(lines(activity)).toEqual(["read calc.py"])
  })

  test("searches read as their own verb, after the files read", () => {
    expect(lines(session([call("grep", { pattern: "def mean" }), call("glob", { pattern: "*.py" })]))).toEqual([
      'searched "def mean", "*.py"',
    ])
    expect(lines(session([call("grep", { pattern: "mean" }), read("/w/calc.py")]))).toEqual([
      'read calc.py · searched "mean"',
    ])
    const [group] = groups(session([call("grep", { pattern: "mean" }), read("/w/calc.py")]))
    expect(group!.phrases).toEqual([
      { verb: "read", items: [{ label: "calc.py", failed: false }], more: 0, separator: ", " },
      { verb: "searched", items: [{ label: '"mean"', failed: false }], more: 0, separator: ", " },
    ])
  })

  test("fetches and web searches read in plain words", () => {
    expect(lines(session([call("webfetch", { url: "https://docs.python.org/3/library/math.html" })]))).toEqual([
      "fetched docs.python.org",
    ])
    expect(lines(session([call("websearch", { query: "python subtract" })]))).toEqual([
      'searched the web for "python subtract"',
    ])
  })

  test("a call that is still running stays out of the line and joins it when it ends", () => {
    const done = read("/w/a.py")
    const running = read("/w/b.py", { status: "running" })
    const later = read("/w/c.py")
    const activity = session([done, running, later])
    expect(lines(activity)).toEqual(["read a.py, c.py"])
    expect(activity.groups.has(running.id)).toBe(false)
    // A running call of another kind ends the line above it.
    const split = session([read("/w/a.py"), bash("pytest", 0), call("bash", { command: "ls" }, { status: "running" })])
    expect(lines(split)).toEqual(["read a.py", "ran pytest"])
  })

  test("a failed call is named in the line and keeps its failure line", () => {
    const activity = session([
      read("/w/calc.py"),
      read("/w/missing.py", { status: "error", error: "File not found: /w/missing.py\n\nDid you mean /w/calc.py?" }),
    ])
    const [group] = groups(activity)
    expect(group!.line).toBe("read calc.py, missing.py: failed")
    expect(group!.items).toEqual([
      { label: "calc.py", failed: false },
      { label: "missing.py", failed: true },
    ])
    expect(group!.failures).toEqual(["Failed: File not found: /w/missing.py"])
  })

  test("a command that exits with an error is failed, with the last line it printed", () => {
    const output = "collected 0 items\n/usr/bin/python3: No module named pytest\n"
    const [group] = groups(session([bash("python3 -m pytest -q", 1, output)]))
    expect(group!.line).toBe("ran python3 -m pytest -q: failed")
    expect(group!.failures).toEqual(["Failed: /usr/bin/python3: No module named pytest"])
    const [silent] = groups(session([bash("false", 1)]))
    expect(silent!.failures).toEqual(["Failed: exit code 1"])
  })

  test("a call the user turned down keeps its own row", () => {
    const denied = call(
      "bash",
      { command: "pip install pytest" },
      { status: "error", error: "The user rejected permission to use this tool" },
    )
    const activity = session([bash("pytest", 1), denied, bash("ls")])
    expect(activity.groups.has(denied.id)).toBe(false)
    expect(lines(activity)).toEqual(["ran pytest: failed", "ran ls"])
  })

  test("text from the model, a message from the user and other tools end the line", () => {
    expect(lines(session([read("/w/a.py")], [text("Now the tests."), read("/w/b.py")]))).toEqual([
      "read a.py",
      "read b.py",
    ])
    const task = call("task", { description: "look around" })
    const activity = session([read("/w/a.py"), task, read("/w/b.py")])
    expect(activity.groups.has(task.id)).toBe(false)
    expect(lines(activity)).toHaveLength(2)

    const a = read("/w/a.py")
    const b = read("/w/b.py")
    const split = groupActivity([user("m0"), step("m1"), user("m2"), step("m3")], {
      m1: [a],
      m2: [text("hey")],
      m3: [b],
    })
    expect(split.groups.get(a.id)!.members).toEqual([a.id])
    expect(split.last).toBe(b.id)
  })

  test("a long line names four and counts the rest, and always names the failed ones", () => {
    const files = ["a", "b", "c", "d", "e", "f"].map((name) => read(`/w/${name}.py`))
    expect(lines(session(files))).toEqual(["read a.py, b.py, c.py, d.py and 2 more"])
    const failed = read("/w/z.py", { status: "error", error: "File not found: /w/z.py" })
    expect(lines(session([...files, failed]))).toEqual(["read a.py, b.py, c.py, z.py: failed and 3 more"])
  })

  test("two files with the same name are told apart by their folder", () => {
    expect(lines(session([read("/w/src/index.ts"), read("/w/test/index.ts")]))).toEqual([
      "read src/index.ts, test/index.ts",
    ])
  })

  test("the last group is the one that carries the key hint", () => {
    const last = bash("pytest")
    expect(session([read("/w/a.py")], [last]).last).toBe(last.id)
    expect(session([text("Hello.")]).last).toBeUndefined()
  })
})

describe("merged thinking rows", () => {
  test("thoughts of one stretch of work are one row with the summed time", () => {
    const first = thought(1200)
    const second = thought(900)
    const third = thought(2400)
    const activity = session([first, read("/w/a.py")], [second, edit("/w/a.py")], [third, bash("pytest")])
    const row = activity.thoughts.get(first.id)!
    expect(row.id).toBe(first.id)
    expect(row.ms).toBe(4500)
    expect(row.parts.map((part) => part.id)).toEqual([first.id, second.id, third.id])
    expect(activity.thoughts.get(third.id)).toBe(row)
    // Thinking between two calls does not split their line.
    expect(lines(session([thought(500), read("/w/a.py")], [thought(500), read("/w/b.py")]))).toEqual([
      "read a.py, b.py",
    ])
  })

  test("text from the model starts a new stretch", () => {
    const before = thought(3000)
    const after = thought(1000)
    const activity = session([before, read("/w/a.py")], [text("Found it."), after, edit("/w/a.py")])
    expect(activity.thoughts.get(before.id)!.ms).toBe(3000)
    expect(activity.thoughts.get(after.id)!.ms).toBe(1000)
    expect(activity.thoughts.get(after.id)!.ms).toBeLessThan(THOUGHT_MIN_MS)
  })

  test("a thought still being written, or an empty one, is not merged", () => {
    const done = thought(2500)
    const writing = thought(0, "**Next**", false)
    const empty = thought(800, "[REDACTED]")
    const activity = session([done, read("/w/a.py")], [empty, writing])
    expect(activity.thoughts.get(done.id)!.ms).toBe(2500)
    expect(activity.thoughts.has(writing.id)).toBe(false)
    expect(activity.thoughts.has(empty.id)).toBe(false)
  })
})

// 18 Dec: "ran printf ... · python3 -c ... · ctrl+o to expand" ran two cells too long and wrapped, leaving
// "to expand" alone on the next line.
describe("the key hint on an activity line never makes it wrap", () => {
  test("the hint stays when the line and the hint fit", () => {
    expect(activityHint("read calc.py", " · ctrl+o to expand", 80)).toBe(" · ctrl+o to expand")
  })
  test("the hint goes when it would push the line past its room", () => {
    expect(activityHint("x".repeat(70), " · ctrl+o to expand", 80)).toBe("")
    expect(activityHint("x".repeat(61), " · ctrl+o to expand", 80)).toBe(" · ctrl+o to expand")
    expect(activityHint("x".repeat(62), " · ctrl+o to expand", 80)).toBe("")
  })
  test("no hint in, no hint out", () => {
    expect(activityHint("read calc.py", "", 80)).toBe("")
  })
})

