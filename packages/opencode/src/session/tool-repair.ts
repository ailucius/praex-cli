// Repairs a tool call that the model got almost right.
//
// Small models often reach for the tool names and argument names of other agents (`read_file` with `path`,
// `run_command` with `cmd`, `str_replace` with `old_str`). Before this, such a call became an `invalid` row and
// the model was left to guess. Here the call is routed to the tool that was meant, with its arguments renamed,
// when and only when the result has every argument that tool requires. Anything else is left to the caller.

type Json = Record<string, unknown>

// what each of our tools must have, and the other names models use for each argument
const TOOLS: Record<string, { required: string[]; args: Record<string, string[]> }> = {
  read: {
    required: ["filePath"],
    args: {
      filePath: ["path", "file_path", "filepath", "file", "filename", "file_name", "target_file", "absolute_path", "uri"],
    },
  },
  write: {
    required: ["filePath", "content"],
    args: {
      filePath: ["path", "file_path", "filepath", "file", "filename", "file_name", "target_file", "absolute_path"],
      content: ["contents", "text", "data", "file_text", "body", "file_content", "code"],
    },
  },
  edit: {
    required: ["filePath", "oldString", "newString"],
    args: {
      filePath: ["path", "file_path", "filepath", "file", "filename", "file_name", "target_file", "absolute_path"],
      oldString: ["old_string", "old_str", "old", "old_text", "search", "find", "original", "old_content"],
      newString: ["new_string", "new_str", "new", "new_text", "replace", "replacement", "updated", "new_content"],
      replaceAll: ["replace_all"],
    },
  },
  bash: {
    required: ["command", "description"],
    args: {
      command: ["cmd", "command_line", "commandLine", "script", "shell_command", "code", "input"],
      workdir: ["cwd", "working_directory", "working_dir", "directory", "dir"],
      timeout: ["timeout_ms"],
    },
  },
  glob: {
    required: ["pattern"],
    args: {
      pattern: ["glob", "file_pattern", "glob_pattern", "query", "name"],
      path: ["dir", "directory", "folder", "target_directory", "relative_workspace_path", "dir_path"],
    },
  },
  grep: {
    required: ["pattern"],
    args: {
      pattern: ["query", "regex", "regexp", "search", "text", "search_term"],
      path: ["dir", "directory", "folder", "target_directory"],
      include: ["glob", "file_pattern", "include_pattern", "file_glob"],
    },
  },
}

// other agents' names for our tools
const ALIASES: Record<string, string[]> = {
  read: [
    "read_file", "readfile", "file_read", "view", "view_file", "open", "open_file", "cat", "get_file",
    "get_file_contents", "read_text_file", "file_view", "read_file_content",
  ],
  write: ["write_file", "writefile", "file_write", "create_file", "createfile", "save_file", "write_to_file", "new_file"],
  edit: [
    "edit_file", "editfile", "file_edit", "str_replace", "str_replace_editor", "str_replace_based_edit_tool",
    "replace_in_file", "search_replace", "replace", "apply_edit", "update_file", "modify_file",
  ],
  bash: [
    "run_command", "run_shell_command", "shell", "execute_command", "exec", "execute", "run", "terminal",
    "run_terminal_cmd", "run_terminal_command", "command", "sh", "bash_command", "execute_bash", "run_bash",
    "shell_command", "run_in_terminal",
  ],
  glob: [
    "list_dir", "list_directory", "ls", "list_files", "listdir", "find_files", "file_search", "glob_search",
    "find_file", "list",
  ],
  grep: [
    "search", "search_files", "grep_search", "search_file_content", "ripgrep", "rg", "find_in_files",
    "codebase_search", "search_code", "text_search",
  ],
}

const LISTING = new Set(["list_dir", "list_directory", "ls", "list_files", "listdir", "list"])

const squash = (name: string) => name.replace(/_/g, "")

// each alias under its own spelling and without underscores (`read_file` and `readfile`)
const BY_ALIAS = new Map<string, string>(
  Object.entries(ALIASES).flatMap(([tool, names]) =>
    names.flatMap((name) => [[name, tool], [squash(name), tool]] as [string, string][]),
  ),
)

// `functions.Read-File` -> `read_file`
export function normalize(name: string) {
  return name
    .trim()
    .replace(/^(functions|function|tools|tool|default_api)[.:/]/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
}

function parse(input: unknown): Json | undefined {
  if (input && typeof input === "object" && !Array.isArray(input)) return { ...(input as Json) }
  if (typeof input !== "string") return undefined
  const text = input.trim()
  if (!text) return {}
  try {
    const value = JSON.parse(text)
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

function rename(tool: string, input: Json) {
  const spec = TOOLS[tool]
  const out: Json = { ...input }
  for (const [name, others] of Object.entries(spec.args)) {
    if (out[name] !== undefined) continue
    const from = others.find((other) => out[other] !== undefined)
    if (!from) continue
    out[name] = out[from]
    delete out[from]
  }
  return out
}

function words(command: string) {
  const text = command.replace(/\s+/g, " ").trim()
  return text.length > 60 ? text.slice(0, 57) + "..." : text
}

export type Repaired = { toolName: string; input: string }

/**
 * Returns the call as it was meant, or undefined when it cannot be repaired with confidence.
 *
 * @param toolName the name the model used
 * @param input the model's arguments, as a JSON string or an object
 * @param available the names of the tools offered to the model in this request
 */
export function repair(toolName: string, input: unknown, available: Iterable<string>): Repaired | undefined {
  const offered = new Set(available)
  const name = normalize(toolName)
  // the tool itself under another spelling (`TodoWrite`, `todo-write`), else another agent's name for one of ours
  const same = offered.has(toolName) ? toolName : [...offered].find((item) => squash(normalize(item)) === squash(name))
  const tool = same ?? BY_ALIAS.get(name) ?? BY_ALIAS.get(squash(name))
  if (!tool || !offered.has(tool)) return undefined
  const spec = TOOLS[tool]
  const args = parse(input)
  if (!args) return undefined
  // a tool we do not describe here: only the name was off (case, prefix, dashes)
  if (!spec) return tool === toolName ? undefined : { toolName: tool, input: JSON.stringify(args) }
  const out = rename(tool, args)
  if (tool === "bash") {
    if (Array.isArray(out.command)) out.command = out.command.map(String).join(" ")
    if (typeof out.command === "string" && typeof out.description !== "string") out.description = `Runs ${words(out.command)}`
  }
  if (tool === "glob" && LISTING.has(name) && out.pattern === undefined) out.pattern = "*"
  if (spec.required.some((key) => out[key] === undefined || out[key] === null)) return undefined
  const next = JSON.stringify(out)
  if (tool === toolName && next === JSON.stringify(args)) return undefined
  return { toolName: tool, input: next }
}

/** A plain sentence for the model when its call could not be repaired. */
export function explain(toolName: string, available: Iterable<string>) {
  const offered = [...available].filter((name) => name !== "invalid")
  const meant = BY_ALIAS.get(normalize(toolName)) ?? BY_ALIAS.get(squash(normalize(toolName)))
  const hint =
    meant && offered.includes(meant)
      ? ` Use the tool named "${meant}" with these arguments: ${TOOLS[meant].required.join(", ")}.`
      : ""
  return `There is no tool named "${toolName}".${hint} The tools are: ${offered.join(", ")}.`
}

// A validator's message can echo the whole call: a call cut at the output limit comes back as its full text followed
// by the parser's error, and that text would then travel in the transcript twice (as the call and as its result).
// Keep the start, and the end, where the reason is, and say how much was left out.
const BRIEF_LIMIT = 2_000
const BRIEF_START = 1_200
const BRIEF_END = 600

export function brief(message: string) {
  if (message.length <= BRIEF_LIMIT) return message
  const left = message.length - BRIEF_START - BRIEF_END
  return `${message.slice(0, BRIEF_START)}\n... [${left} characters left out] ...\n${message.slice(-BRIEF_END)}`
}

// Text that is the beginning of a JSON value and stops before the value is complete: inside a string, or with an
// object or a list still open. Text that goes wrong before its end (a closer that does not match) is not cut short.
export function cutShort(text: string) {
  const open: string[] = []
  let inString = false
  let escaped = false
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{") open.push("}")
    else if (ch === "[") open.push("]")
    else if ((ch === "}" || ch === "]") && open.pop() !== ch) return false
  }
  return inString || open.length > 0
}

// What the model is told when a call's arguments are refused. A call that was cut short (a streamed call that stops at
// the output limit) gets a plain sentence and the place where it stopped, so the model sends it again in smaller
// parts instead of reading a parser's message. Anything else keeps the validator's own message, kept short.
const REASON_TAIL = 200

export function reason(toolName: string, input: unknown, message: string) {
  if (typeof input !== "string" || !cutShort(input)) return brief(message)
  return (
    `The call to ${toolName} ended before its arguments were complete, most likely because the reply reached its ` +
    `output limit. Nothing was run. Send the call again; if its content is long, split it into smaller calls. ` +
    `The arguments stopped after: ${input.slice(-REASON_TAIL)}`
  )
}

export * as ToolRepair from "./tool-repair"
