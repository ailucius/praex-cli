import { describe, expect, test } from "bun:test"
import { ToolRepair } from "../../src/session/tool-repair"

const tools = ["bash", "edit", "glob", "grep", "read", "write", "todowrite", "invalid"]
const fix = (name: string, input: unknown) => {
  const out = ToolRepair.repair(name, typeof input === "string" ? input : JSON.stringify(input), tools)
  return out && { toolName: out.toolName, input: JSON.parse(out.input) }
}

describe("tool-repair: names other agents use", () => {
  test("read_file with path becomes read with filePath", () => {
    expect(fix("read_file", { path: "/w/calc.py" })).toEqual({ toolName: "read", input: { filePath: "/w/calc.py" } })
  })

  test("the name is matched whatever its case, prefix or separators", () => {
    for (const name of ["Read_File", "readFile", "functions.read_file", "default_api:read_file", "read-file"])
      expect(fix(name, { file_path: "a.py" })?.toolName).toBe("read")
  })

  test("write_file and create_file become write", () => {
    expect(fix("write_file", { path: "a.py", contents: "x = 1\n" })).toEqual({
      toolName: "write",
      input: { filePath: "a.py", content: "x = 1\n" },
    })
    expect(fix("create_file", { file_path: "a.py", file_text: "" })?.input).toEqual({ filePath: "a.py", content: "" })
  })

  test("str_replace with old_str and new_str becomes edit", () => {
    expect(fix("str_replace", { path: "a.py", old_str: "a / b", new_str: "a // b" })).toEqual({
      toolName: "edit",
      input: { filePath: "a.py", oldString: "a / b", newString: "a // b" },
    })
  })

  test("run_command becomes bash and gets the description bash requires", () => {
    const out = fix("run_command", { cmd: "python3 test_calc.py" })
    expect(out?.toolName).toBe("bash")
    expect(out?.input).toEqual({ command: "python3 test_calc.py", description: "Runs python3 test_calc.py" })
  })

  test("a command given as a list is joined", () => {
    expect(fix("shell", { command: ["ls", "-la"] })?.input).toMatchObject({ command: "ls -la" })
  })

  test("list_dir becomes glob over the folder", () => {
    expect(fix("list_dir", { path: "/w" })).toEqual({ toolName: "glob", input: { pattern: "*", path: "/w" } })
    expect(fix("ls", {})?.input).toEqual({ pattern: "*" })
  })

  test("search_files with query becomes grep", () => {
    expect(fix("search_files", { query: "def mean", directory: "/w" })).toEqual({
      toolName: "grep",
      input: { pattern: "def mean", path: "/w" },
    })
  })
})

describe("tool-repair: right tool, other agents' argument names", () => {
  test("read with path", () => {
    expect(fix("read", { path: "a.py" })).toEqual({ toolName: "read", input: { filePath: "a.py" } })
  })

  test("edit with old_string and new_string", () => {
    expect(fix("edit", { file_path: "a.py", old_string: "x", new_string: "y", replace_all: true })?.input).toEqual({
      filePath: "a.py",
      oldString: "x",
      newString: "y",
      replaceAll: true,
    })
  })

  test("an argument that is already right is never overwritten", () => {
    expect(fix("read", { filePath: "right.py", path: "wrong.py", offset: 3 })).toBeUndefined()
  })
})

describe("tool-repair: when it must not guess", () => {
  test("a required argument is missing", () => {
    expect(fix("write_file", { path: "a.py" })).toBeUndefined()
    expect(fix("str_replace", { path: "a.py", old_str: "x" })).toBeUndefined()
    expect(fix("run_command", {})).toBeUndefined()
  })

  test("an unknown name, arguments that are not an object, or broken JSON", () => {
    expect(fix("teleport", { to: "moon" })).toBeUndefined()
    expect(ToolRepair.repair("read_file", "[1, 2]", tools)).toBeUndefined()
    expect(ToolRepair.repair("read_file", '{"path": ', tools)).toBeUndefined()
  })

  test("the tool that was meant is not offered in this request", () => {
    expect(ToolRepair.repair("read_file", '{"path":"a.py"}', ["bash", "invalid"])).toBeUndefined()
  })

  test("a call that is already valid is left alone", () => {
    expect(fix("read", { filePath: "a.py" })).toBeUndefined()
  })

  test("a tool this file does not describe: only the name is repaired", () => {
    expect(fix("TodoWrite", { todos: [] })).toEqual({ toolName: "todowrite", input: { todos: [] } })
    expect(fix("todowrite", { todos: [] })).toBeUndefined()
  })
})

describe("tool-repair: the sentence the model gets when nothing could be repaired", () => {
  test("names the tool that was meant and what it needs", () => {
    const text = ToolRepair.explain("write_file", tools)
    expect(text).toContain('There is no tool named "write_file".')
    expect(text).toContain('Use the tool named "write" with these arguments: filePath, content.')
    expect(text).toContain("The tools are: bash, edit, glob, grep, read, write, todowrite.")
  })

  test("an unknown name gets the list only", () => {
    expect(ToolRepair.explain("teleport", tools)).toBe(
      'There is no tool named "teleport". The tools are: bash, edit, glob, grep, read, write, todowrite.',
    )
  })
})

describe("tool-repair: a validator message that echoes the whole call", () => {
  // The shape the SDK gives when a streamed call is cut at the output limit: the full text of the call, then the
  // parser's own error.
  const cut = (chars: number) =>
    `Invalid input for tool write: JSON parsing failed: Text: {"content": "${"Line: the quick brown fox\\n".repeat(Math.ceil(chars / 27)).slice(0, chars)}.\nError message: JSON Parse error: Unterminated string`

  test("a short message is passed on unchanged", () => {
    const short = cut(300)
    expect(ToolRepair.brief(short)).toBe(short)
    expect(ToolRepair.brief("Invalid input for tool read: filePath is missing")).toBe(
      "Invalid input for tool read: filePath is missing",
    )
  })

  test("a long message keeps its start and its end and says how much was left out", () => {
    const long = cut(60_000)
    const out = ToolRepair.brief(long)
    expect(out.length).toBeLessThan(2_200)
    expect(out.startsWith('Invalid input for tool write: JSON parsing failed: Text: {"content": "Line: the quick')).toBe(true)
    expect(out.endsWith("Error message: JSON Parse error: Unterminated string")).toBe(true)
    const left = Number(out.match(/\[(\d+) characters left out\]/)?.[1])
    expect(left).toBeGreaterThan(57_000)
    // nothing is lost silently: what is kept plus what is counted as left out is the whole message
    expect(out.replace(/\n\.\.\. \[\d+ characters left out\] \.\.\.\n/, "").length + left).toBe(long.length)
  })

  test("a message exactly at the limit is not touched, one over is shortened", () => {
    expect(ToolRepair.brief("x".repeat(2_000))).toBe("x".repeat(2_000))
    expect(ToolRepair.brief("x".repeat(2_001))).not.toBe("x".repeat(2_001))
    expect(ToolRepair.brief("x".repeat(2_001)).length).toBeLessThan(2_001 + 40)
  })
})
