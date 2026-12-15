import { describe, expect, test } from "bun:test"
import type { Part } from "@opencode-ai/sdk/v2"
import { receiptLine, runReceipt, visibleReceipt } from "../../src/util/receipt"

const call = (tool: string, input: Record<string, unknown>, state: Record<string, unknown> = {}) =>
  ({ id: "p", type: "tool", tool, state: { status: "completed", input, metadata: {}, ...state } }) as unknown as Part
const bash = (command: string, exit = 0, output = "") => call("bash", { command }, { metadata: { exit, output } })
const rejected = (command: string) =>
  call("bash", { command }, { status: "error", error: "The user rejected permission to use this tool" })
const edit = (filePath: string, additions: number, deletions: number) =>
  call("edit", { filePath }, { metadata: { filediff: { additions, deletions } } })
const text = (lines: ReturnType<typeof runReceipt>) => lines.map((line) => `${line.label}: ${line.text}`)

describe("run receipt", () => {
  test("says what changed, what ran and what could not run", () => {
    const parts = [
      call("read", { filePath: "/w/calc.py" }),
      edit("/w/calc.py", 2, 0),
      bash("python3 -m pytest -q", 1, "/usr/bin/python3: No module named pytest"),
      bash("python3 test_calc.py", 0, "2 passed"),
    ]
    expect(text(runReceipt(parts))).toEqual([
      "Changed: calc.py (+2 -0)",
      "Ran: python3 test_calc.py",
      "Could not run: python3 -m pytest -q (not found)",
    ])
  })

  test("edits to one file add up, and new, rewritten and deleted files say so", () => {
    const parts = [
      edit("/w/calc.py", 2, 0),
      edit("/w/calc.py", 1, 3),
      call("write", { filePath: "/w/notes.md" }, { metadata: { exists: false } }),
      call("write", { filePath: "/w/README.md" }, { metadata: { exists: true } }),
      call(
        "apply_patch",
        {},
        {
          metadata: {
            files: [
              { filePath: "/w/old.py", type: "delete", additions: 0, deletions: 9 },
              { filePath: "/w/src/index.ts", type: "update", additions: 4, deletions: 1 },
              { filePath: "/w/test/index.ts", type: "update", additions: 1, deletions: 1 },
            ],
          },
        },
      ),
    ]
    expect(text(runReceipt(parts))).toEqual([
      "Changed: calc.py (+3 -3), notes.md (new file), README.md (rewritten), old.py (deleted) and 2 more",
    ])
    expect(text(runReceipt(parts.slice(4)))).toEqual([
      "Changed: old.py (deleted), src/index.ts (+4 -1), test/index.ts (+1 -1)",
    ])
  })

  test("a command that ran and failed is not the same as one that is missing", () => {
    const parts = [
      bash("pytest -q", 1, "1 failed, 1 passed in 0.02s"),
      bash("ruff check .", 127, "bash: ruff: command not found"),
      rejected("rm -rf build"),
      call("bash", { command: "sleep 600" }, { status: "error", error: "Tool execution aborted" }),
    ]
    expect(text(runReceipt(parts))).toEqual([
      "Ran: pytest -q (failed)",
      "Could not run: ruff check . (not found) · rm -rf build (not allowed) · sleep 600 (did not finish)",
    ])
  })

  test("installs are named, and nothing is said about them unless one was tried or asked for", () => {
    expect(text(runReceipt([bash("make")]))).toEqual(["Ran: make"])
    expect(text(runReceipt([bash("make")], "install pytest and run the tests"))).toEqual([
      "Ran: make",
      "Installed: nothing",
    ])
    expect(text(runReceipt([bash("python3 -m pip install pytest -q 2>&1 | tail -2")]))).toEqual([
      "Ran: python3 -m pip install pytest -q 2>&1 | tail -2",
      "Installed: unconfirmed",
    ])
    expect(text(runReceipt([bash("npm install")]))).toEqual(["Ran: npm install", "Installed: unconfirmed"])
    expect(text(runReceipt([rejected("pip install pytest")]))).toEqual([
      "Could not run: pip install pytest (not allowed)",
      "Installed: nothing",
    ])
    expect(text(runReceipt([bash("npm init -y"), bash("git add .")]))).toEqual(["Ran: npm init -y · git add ."])
  })

  test("an outer shell exit does not prove what packages changed", () => {
    for (const command of [
      "true || npm install sample-package",
      "npm install --dry-run sample-package",
      "npm install bad | cat",
    ]) {
      expect(text(runReceipt([bash(command)]))).toEqual(["Ran: " + command, "Installed: unconfirmed"])
    }
    expect(text(runReceipt([bash("npm install a && npm test", 1, "added 1 package\\n1 failed")]))).toEqual([
      "Ran: npm install a && npm test (failed)",
      "Installed: unconfirmed",
    ])
  })

  test("a failed assertion and unknown exit are visible even for read-only commands", () => {
    expect(text(runReceipt([bash("test -f build/output.txt", 1)]))).toEqual(["Ran: test -f build/output.txt (failed)"])
    expect(text(runReceipt([call("bash", { command: "pytest -q" })]))).toEqual(["Ran: pytest -q (exit unknown)"])
  })

  test("commands that only look around are left out of Ran", () => {
    const parts = [
      bash("ls -la /w"),
      bash("cat README.md | head -20"),
      bash("grep -rn mean .", 1, ""),
      bash("git status && git diff"),
      bash("sed -n '1,20p' calc.py"),
      bash("find . -name '*.py' 2>/dev/null"),
      edit("/w/calc.py", 2, 0),
      bash("python3 test_calc.py", 0, "2 passed"),
    ]
    expect(text(runReceipt(parts))).toEqual(["Changed: calc.py (+2 -0)", "Ran: python3 test_calc.py"])
    // a turn that only looked has nothing to list
    expect(runReceipt([bash("ls"), bash("pwd")])).toEqual([])
    // a look that writes a file, changes something or is chained with a real command is listed
    expect(text(runReceipt([bash("ls > files.txt")]))).toEqual(["Ran: ls > files.txt"])
    expect(text(runReceipt([bash("cd src && make")]))).toEqual(["Ran: cd src && make"])
    expect(text(runReceipt([bash("sed -i s/a/b/ calc.py")]))).toEqual(["Ran: sed -i s/a/b/ calc.py"])
    expect(text(runReceipt([bash("find . -name '*.pyc' -delete")]))).toEqual(["Ran: find . -name '*.pyc' -delete"])
    expect(text(runReceipt([bash("git checkout main")]))).toEqual(["Ran: git checkout main"])
    expect(text(runReceipt([bash("echo $(make)")]))).toEqual(["Ran: echo $(make)"])
    // a program that is missing or a command that was refused is still named
    expect(text(runReceipt([bash("rg mean", 127, "bash: rg: command not found")]))).toEqual([
      "Could not run: rg mean (not found)",
    ])
    expect(text(runReceipt([rejected("cat .env")]))).toEqual(["Could not run: cat .env (not allowed)"])
  })

  test("a turn without tool calls, or with calls still running, has no receipt", () => {
    expect(runReceipt([{ id: "t", type: "text", text: "Hello." } as unknown as Part], "install it")).toEqual([])
    expect(runReceipt([call("bash", { command: "pytest" }, { status: "running" })])).toEqual([])
    // Reading alone leaves nothing to report.
    expect(runReceipt([call("read", { filePath: "/w/calc.py" })])).toEqual([])
  })

  test("visibleReceipt suppresses redundant Changed/Ran lines when inline tool rows are shown", () => {
    const parts = [
      edit("/w/calc.py", 2, 0),
      bash("python3 test_calc.py", 0, "2 passed"),
      bash("python3 -m pytest -q", 1, "/usr/bin/python3: No module named pytest"),
    ]
    const all = runReceipt(parts)
    expect(text(visibleReceipt(all, true))).toEqual(["Could not run: python3 -m pytest -q (not found)"])
    expect(text(visibleReceipt(all, false))).toEqual([
      "Changed: calc.py (+2 -0)",
      "Ran: python3 test_calc.py",
      "Could not run: python3 -m pytest -q (not found)",
    ])
    expect(visibleReceipt(runReceipt([edit("/w/a.ts", 1, 0), bash("bun test")]), true)).toEqual([])
  })
})

describe("closing receipt line (15 Dec design)", () => {
  const none = { read: 0, searched: 0, edited: 0, ran: 0, fetched: 0, webSearched: 0 }

  test("time and the desktop's counts, in plain words", () => {
    expect(receiptLine(12_000, { ...none, read: 1, edited: 1, ran: 1 })).toBe("worked 12s · read 1 · edited 1 · ran 1")
    expect(receiptLine(125_000, { ...none, read: 3, searched: 2, fetched: 1, webSearched: 2 })).toBe(
      "worked 2m 05s · read 3 · searched 2 · fetched 1 · searched the web 2",
    )
  })

  test("a turn without tools gets no receipt", () => {
    expect(receiptLine(40_000, none)).toBeUndefined()
  })
})
