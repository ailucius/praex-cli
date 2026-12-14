import fs from "fs"
import os from "os"
import path from "path"
import { Effect } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import { autoExecFileGuard } from "@opencode-ai/core/permission/auto-exec-file"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { InstanceRef } from "@/effect/instance-ref"

// Destructive-action guard. Auto mode allows every tool call, but a short list of actions that
// are destructive or hard to undo still stops for approval. The TUI turns it on by adding a
// rule for the "destructive" permission to the session ({ permission: "destructive",
// pattern: "*", action: "ask" }); a config can set it too, or allow/deny specific commands.
// Without such a rule nothing changes, so headless runs and other clients behave as before.
//
// The checks are deliberately narrow and high confidence: an ordinary command that happens to
// look unusual must keep running in auto mode. A change to a file that runs code by itself (a git
// hook, a shell start file, an agent's settings: see CODE_FILES) asks even inside the project.

export const ID = "destructive"

export type GuardContext = {
  // Directory the command runs in.
  cwd: string
  // Folders that count as the project (the instance directory and its worktree).
  roots: readonly string[]
  home: string
  // set after "cd $DIR" or "cd -": relative paths can then not be resolved
  unknownCwd?: boolean
  // 10-28: the system temp folders. Writing or deleting files INSIDE them is scratch work and does not stop auto mode
  // (founder: auto mode asked for /tmp/praex/validate_config.mjs); the folders themselves stay guarded.
  scratch?: readonly string[]
  // 4 Dec: a Python virtual environment is active (the CLI was started in one, or the command activates one):
  // `pip install` then lands in it and is ordinary work
  venv?: boolean
  // Praex's own user config folders (the global config folder and the one OPENCODE_CONFIG_DIR names) and the config file
  // OPENCODE_CONFIG names (see userConfigPaths). They load plugins, tools, agents and commands for every project
  // without a trust prompt, so a write inside one, or to the file, asks, inside the project or not.
  config?: readonly string[]
  // The folder the plan agent writes its plan to in a project without git (<data>/plans, see session.ts plan()). A
  // plan there, <plans>/<name>.md and nothing deeper, is ordinary work although it is outside the project.
  plans?: string
  // Links made earlier in the same input ("ln -s ~ h && rm -rf h/"): where each link is, as landing gives the place,
  // and the path it points to. checkShellCommand adds them as it goes, as it follows a cd.
  links?: ReadonlyMap<string, string>
  // roots, home, scratch, config and plans by their real paths, worked out once per check on first use (see
  // realContext)
  real?: () => Folders
  // Internal: set by checkShellCommand, for the rest of an input and the inputs nested in it, after a command that sets
  // HOME or runs what may (see setsHome). "$HOME" is then not read as the home folder. Callers leave it unset.
  homeSet?: boolean
  // Internal: made by checkShellCommand for one top-level input and shared with the inputs nested in it; readHome
  // marks it when it reads a word as the home folder. Callers leave it unset.
  homeRead?: { hit: boolean }
  // 10 Dec: judge only whether the input reaches outside the machine (see outward), not whether it is destructive.
  // Set by outward; the parsing, wrappers and nested inputs are the same.
  outward?: boolean
}

type Folders = Pick<GuardContext, "roots" | "home" | "scratch" | "config" | "plans">

export function scratchDirs(home = os.homedir()): string[] {
  const dirs = process.platform === "win32" ? [os.tmpdir()] : [os.tmpdir(), "/tmp", "/var/tmp"]
  // a TMPDIR set to the file system root, the home folder or a folder above it is not scratch space
  return [...new Set(dirs.map((dir) => path.resolve(dir)))].filter((dir) => dir !== path.parse(dir).root && !inside(home, dir))
}

// Strictly inside a temp folder (the folder itself does not count).
const inScratch = (target: string, ctx: GuardContext) =>
  (ctx.scratch ?? []).some((dir) => target !== dir && inside(target, dir))

// A plan in the plan folder of a project without git: a .md file directly inside it.
const isPlan = (target: string, ctx: GuardContext) =>
  ctx.plans !== undefined && path.extname(target) === ".md" && path.relative(ctx.plans, path.dirname(target)) === ""

// Inside one of Praex's own user config folders, or the folder or config file itself. Case is ignored, as in the list
// below.
const inConfig = (target: string, ctx: GuardContext) =>
  (ctx.config ?? []).some((dir) => inside(target.toLowerCase(), dir.toLowerCase()))

// subs: the source of each command substitution ($(...), `...`, <(...)) inside the word, checked as commands. split:
// the word has an expansion outside double quotes, whose value bash splits at spaces and globs.
type Word = { text: string; dynamic: boolean; subs?: string[]; split?: boolean }
// writes: the targets of the command's output redirects (">", ">>", ">|", "&>"); reads: of its input redirects
// ("<", "<<", "<<<"). Neither is a word of the command. heredocs: the bodies of its heredocs, the text it reads as
// input; `closed` is false when the delimiter line never came and the body ran to the end of the input. strings: the
// words of its here-strings ("<<< word"), also in reads.
type Command = Word[] & {
  writes?: Word[]
  reads?: Word[]
  heredocs?: { text: string; closed: boolean }[]
  strings?: Word[]
}
// a heredoc's delimiter word, whether "<<-" takes tabs off its lines, and whether the word was quoted (then the shell
// does not expand the body)
type Delimiter = { delimiter: string; strip: boolean; quoted: boolean }
// group: the pipelines of the group or subshell whose output the first command reads ("{ a; b; } | bash"), or "unknown"
// when the group's start was not found
type Pipeline = Command[] & { group?: Pipeline[] | "unknown" }

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"])
// Commands that run what they read as commands: a heredoc fed to one, directly or through a later command of the
// pipeline, is a script. xargs builds commands from what it reads ("xargs -I{} bash -c {}").
const RUNNERS = new Set([...SHELLS, "eval", "source", ".", "xargs"])
// shell options that take the next word as their value, besides -o, +o, -O and +O ("bash --rcfile file")
const SHELL_VALUES = new Set(["--rcfile", "--init-file"])
// a script file that is standard input ("bash /dev/stdin")
const STDIN = new Set(["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"])
const PIPED = "Runs another command's output as a shell script"
// interpreters that take a script as an argument: python -c, node -e, perl -ne, ruby -e
const INTERPRETERS = /^(python(\d+(\.\d+)?)?|node|bun|ruby|perl)$/
const DOWNLOADERS = new Set(["curl", "wget"])
const TARS = new Set(["tar", "gtar", "bsdtar"])
const WRAPPERS = new Set(["env", "nice", "nohup", "time", "command", "builtin", "exec", "stdbuf", "ionice", "timeout"])
// wrapper options that take the next word as their value ("env -u NAME", "nice -n 10", "timeout -s KILL")
const WRAPPER_VALUES: Record<string, string[]> = {
  env: ["-u", "-C", "--unset", "--chdir"],
  nice: ["-n", "--adjustment"],
  ionice: ["-c", "-n", "-p", "-t", "--class", "--classdata"],
  stdbuf: ["-i", "-o", "-e"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  // the time program's format and output file ("time -f %e cmd")
  time: ["-f", "-o", "--format", "--output"],
}
const ROOT_RUNNERS: Record<string, string> = {
  su: "Runs a command as another user (su)",
  runuser: "Runs a command as another user (runuser)",
  pkexec: "Runs a command as root (pkexec)",
}
// git options that take the next word as their value
const GIT_VALUES = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"])
// find tests that narrow what -delete or -exec rm touches
const FIND_FILTER =
  /^-(i?name|i?path|i?wholename|i?regex|type|xtype|newer\w*|[acm]time|[acm]min|size|empty|user|group|perm|maxdepth|mindepth|prune|links|inum|samefile)$/
const MAX_DEPTH = 6
const TOO_DEEP = "Runs commands nested too deeply to check"
const DISK = /^(mkfs(\..+)?|mke2fs|mkswap|wipefs|fdisk|sfdisk|cfdisk|parted|sgdisk)$/

// Files that run code by themselves, later and without anyone asking: a git hook at the next commit, a shell start
// file in every new terminal, package manager settings on the next install, editor or container settings when the
// folder opens, an agent's own settings at its next start. A change to one asks even inside the project, so a
// poisoned page or file cannot plant code that then runs outside the permission prompts. A path matches by its
// segments wherever it is (a subfolder, a nested repository), ignoring case: a folder name anywhere in the path, a
// file name, or the last segments of the path (a file inside the named folders).
const AGENT_SETTINGS = "Changes an agent's own settings, which can run commands or loosen permissions"
const CODE_FILES: { reason: string; folders?: string[]; names?: string[]; pairs?: string[] }[] = [
  {
    reason: "Changes git's own files, which can run commands",
    folders: [".git"],
    names: [".gitconfig"],
    // the user's git config in its other place, as powerful as ~/.gitconfig
    pairs: [".config/git/config"],
  },
  {
    reason: "Changes git hooks, which run on commit or push",
    folders: [".husky", ".githooks"],
    names: [".pre-commit-config.yaml", "lefthook.yml", ".lefthook.yml", "lefthook-local.yml", ".lefthook-local.yml"],
  },
  {
    reason: "Changes a shell start file, which runs in every new terminal",
    names: [
      ".bashrc",
      ".bash_profile",
      ".bash_login",
      ".bash_logout",
      ".profile",
      ".zshrc",
      ".zshenv",
      ".zprofile",
      ".zlogin",
      ".zlogout",
      ".kshrc",
      ".envrc",
    ],
    pairs: ["fish/config.fish"],
  },
  {
    reason: "Changes package manager settings, which can run code on install",
    names: [".npmrc", ".yarnrc", ".yarnrc.yml", ".pypirc", ".pnpmfile.cjs", "bunfig.toml"],
    pairs: [".cargo/config.toml"],
  },
  {
    reason: "Changes editor or container settings, which can run commands",
    folders: [".devcontainer"],
    names: ["devcontainer.json"],
    pairs: [".vscode/tasks.json", ".vscode/settings.json"],
  },
  {
    reason: AGENT_SETTINGS,
    folders: [".praex", ".opencode"],
    names: ["praex.json", "praex.jsonc", "opencode.json", "opencode.jsonc", ".mcp.json"],
    pairs: [
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".cursor/mcp.json",
      ".codex/config.toml",
      ".gemini/settings.json",
    ],
  },
]

// Splits a POSIX shell command into pipelines of simple commands. Quotes and escapes are
// honoured; command substitutions stay inside their word and mark it dynamic, as does any
// unquoted or double-quoted "$" (its value is unknown here and may be empty). The target of a
// redirect is not a word of its command: it goes to the command's writes or reads. A heredoc's
// body is text, not commands of the script: it goes to the command's heredocs, and with an
// unquoted delimiter the substitutions in it (which the shell runs) go to the delimiter word.
// Where a heredoc starts and ends follows bash (see delimiter and readBody); "<<" inside "${...}",
// arithmetic or quotes starts none.
// The pipelines of a command line. `deep` marks a line with spans nested deeper than MAX_NESTING, which is not
// followed: nothing of it is returned, and the guard asks for all of it.
export function parseShell(input: string): Pipeline[] & { deep?: true } {
  try {
    return parse(input)
  } catch (error) {
    if (error instanceof TooDeep) return Object.assign([], { deep: true as const })
    throw error
  }
}

function parse(input: string): Pipeline[] {
  const pipelines: Pipeline[] = []
  let pipeline: Pipeline = []
  let command: Command = []
  let word: Word | undefined
  // the next word is the target of a redirect, or a here-string
  let redirect: "write" | "read" | "string" | undefined
  // a group ("{ ...; }" or "( ... )") just closed, and the last command in it
  let group = false
  let last: Command | undefined
  // the groups open here: where each starts in `pipelines`, and its opening character; and the pipelines of the group
  // that closed last, or "unknown" when no opening of its kind was open ("a)" in a case)
  const groups: { start: number; open: string }[] = []
  let closed: Pipeline[] | "unknown" = "unknown"
  // heredocs started on the current line: their bodies follow the line, in order
  const pending: (Delimiter & { command: Command; word: Word })[] = []
  // a "|" came last: a line that ends here goes on with the next one ("cat <<EOF |", body, then "bash")
  let piped = false
  const push = () => {
    if (word) {
      if (redirect === "write") (command.writes ??= []).push(word)
      else if (redirect) {
        ;(command.reads ??= []).push(word)
        if (redirect === "string") (command.strings ??= []).push(word)
      } else command.push(word)
      redirect = undefined
    }
    word = undefined
  }
  const endCommand = () => {
    push()
    redirect = undefined
    if (command.length) {
      pipeline.push(command)
      last = command
    } else if (command.writes || command.reads) {
      // "{ a; b; } > file" redirects the group: its targets go to the group's last command. A redirect on its
      // own ("> file") is a command of its own.
      if (group && last) {
        last.writes = [...(last.writes ?? []), ...(command.writes ?? [])]
        last.reads = [...(last.reads ?? []), ...(command.reads ?? [])]
        last.strings = [...(last.strings ?? []), ...(command.strings ?? [])]
        for (const doc of pending) if (doc.command === command) doc.command = last
      } else pipeline.push(command)
    }
    command = []
    group = false
  }
  // Reads the bodies of the heredocs started on the line that just ended, in order, from `start` (where the next
  // line begins). A body runs up to its delimiter line, or to the end of the input when that line never comes, as in
  // bash. Returns where the script goes on.
  const bodies = (start: number) => {
    let at = start
    for (const doc of pending.splice(0)) {
      const body = readBody(input, at, doc)
      at = body.end
      ;(doc.command.heredocs ??= []).push({ text: body.text, closed: body.closed })
      if (!doc.quoted) {
        const subs = substitutions(body.text)
        if (subs.length) (doc.word.subs ??= []).push(...subs)
      }
    }
    return at
  }
  const endPipeline = () => {
    endCommand()
    if (pipeline.length) pipelines.push(pipeline)
    pipeline = []
    piped = false
  }
  const current = () => {
    piped = false
    return (word ??= { text: "", dynamic: false })
  }

  // Copies a "$(...)", "<(...)", "((...))", "$[...]" or backtick span into the current word; input[start] is its "(",
  // "[" or backtick. Its end is found as bash finds it, past quotes, comments and heredoc bodies (see closing).
  const nested = (start: number) => {
    const i = input[start] === "`" ? backtickEnd(input, start) : closing(input, start)
    const w = current()
    w.text += input.slice(start, i + 1)
    w.dynamic = true
    ;(w.subs ??= []).push(input.slice(start + 1, i))
    return i
  }

  // Copies a "${...}" span into the current word as one unit: "<<" in it ("${x//<</y}") is text and starts no
  // heredoc. A substitution in it still runs, and is checked.
  const parameter = (start: number) => {
    const end = closing(input, start + 1)
    const w = current()
    w.text += input.slice(start, end + 1)
    w.dynamic = true
    const subs = substitutions(input.slice(start + 2, end))
    if (subs.length) (w.subs ??= []).push(...subs)
    return end
  }

  for (let i = 0; i < input.length; i++) {
    const char = input[i]!
    const next = input[i + 1]
    if (char === "\\") {
      if (next === "\n") {
        i++
        continue
      }
      current().text += next ?? ""
      i++
      continue
    }
    if (char === "'") {
      const end = input.indexOf("'", i + 1)
      const stop = end === -1 ? input.length : end
      current().text += input.slice(i + 1, stop)
      i = stop
      continue
    }
    if (char === '"') {
      const w = current()
      let j = i + 1
      for (; j < input.length && input[j] !== '"'; j++) {
        // bash removes a backslash here only before $, `, ", \ and a newline (which goes too); elsewhere it stays
        if (input[j] === "\\" && j + 1 < input.length) {
          const escaped = input[j + 1]!
          if (escaped !== "\n") w.text += /[$`"\\]/.test(escaped) ? escaped : "\\" + escaped
          j++
          continue
        }
        if (input[j] === "$" && input[j + 1] === "{") {
          j = parameter(j)
          continue
        }
        if (input[j] === "$" && input[j + 1] === "(") {
          w.text += "$"
          j = nested(j + 1)
          continue
        }
        if (input[j] === "`") {
          j = nested(j)
          continue
        }
        if (input[j] === "$") w.dynamic = true
        w.text += input[j]
      }
      i = j
      continue
    }
    if (char === "$" && next === "(") {
      current().text += "$"
      i = nested(i + 1)
      current().split = true
      continue
    }
    // "$[ ... ]" is the old arithmetic form, where "<<" is a shift and starts no heredoc
    if (char === "$" && next === "[") {
      current().text += "$"
      i = nested(i + 1)
      continue
    }
    if (char === "$" && next === "{") {
      i = parameter(i)
      current().split = true
      continue
    }
    // "$'...'": a backslash can escape its closing quote ("$'it\'s'")
    if (char === "$" && next === "'") {
      const end = quoteEnd(input, i + 1, true)
      const w = current()
      w.text += "$" + input.slice(i + 2, end)
      w.dynamic = true
      i = end
      continue
    }
    if ((char === "<" || char === ">") && next === "(") {
      current().text += char
      i = nested(i + 1)
      continue
    }
    if (char === "`") {
      i = nested(i)
      current().split = true
      continue
    }
    if (char === "$") {
      current().dynamic = true
      current().split = true
      current().text += char
      continue
    }
    if (char === "#" && !word) {
      const end = input.indexOf("\n", i)
      i = end === -1 ? input.length : end - 1
      continue
    }
    if (char === "|") {
      if (next === "|") {
        endPipeline()
        i++
        continue
      }
      // "{ ...; } | bash": the group's output goes to the next command
      const fromGroup = group && !command.length
      endCommand()
      if (fromGroup) pipeline.group = closed
      if (next === "&") i++
      piped = true
      continue
    }
    if (char === "&") {
      if (next === "&") i++
      else if (next === ">") {
        // "&>file", "&>>file": output and errors both go to the file
        push()
        let j = i + 1
        while (input[j] === ">") j++
        redirect = "write"
        i = j - 1
        continue
      }
      endPipeline()
      continue
    }
    if (char === ";" || char === "\n" || char === "(" || char === ")" || char === "{" || char === "}") {
      // "{" and "}" group commands only as separate words ("{ a; }"); "{a,b}" is brace expansion
      if ((char === "{" || char === "}") && (word || (next !== undefined && !/[\s;&|()]/.test(next)))) {
        current().text += char
        continue
      }
      // "(( ... ))" is arithmetic, where "<<" is a shift and starts no heredoc: it stays one word, and a
      // substitution in it is still checked
      if (char === "(" && next === "(" && !word) {
        i = nested(i)
        continue
      }
      // a line that ends in "|" goes on with the next line that is not a heredoc body
      if (char === "\n" && piped) {
        if (pending.length) i = bodies(i + 1) - 1
        continue
      }
      endPipeline()
      if (char === "(" || char === "{") groups.push({ start: pipelines.length, open: char })
      if (char === ")" || char === "}") {
        group = true
        const opened = groups.at(-1)?.open === (char === ")" ? "(" : "{") ? groups.pop() : undefined
        closed = opened ? pipelines.slice(opened.start) : "unknown"
      }
      // the bodies of the heredocs started on this line come next
      if (char === "\n" && pending.length) i = bodies(i + 1) - 1
      continue
    }
    if (char === ">" || char === "<") {
      // Redirections: the operator is skipped and the next word is its target, not an argument (a file
      // descriptor number right before it, as in "2>&1", goes too).
      if (word && !word.dynamic && /^\d+$/.test(word.text)) word = undefined
      push()
      // "<<" and "<<-" start a heredoc: the next word is its delimiter, and its body follows this line ("<<<" is a
      // here-string, read below as before)
      if (char === "<" && next === "<" && input[i + 2] !== "<") {
        const strip = input[i + 2] === "-"
        const read = delimiter(input, i + (strip ? 3 : 2))
        if (read.text) {
          const target: Word = { text: read.text, dynamic: false }
          ;(command.reads ??= []).push(target)
          pending.push({ delimiter: read.text, strip, quoted: read.quoted, command, word: target })
        }
        piped = false
        i = read.end - 1
        continue
      }
      let j = i + 1
      while (input[j] === ">" || input[j] === "&" || input[j] === "<") j++
      if (char === ">" && j === i + 1 && input[j] === "|") j++
      // ">&2", "2>&1", "<&-": duplicating or closing a descriptor names no file
      const descriptor = input[j - 1] === "&" ? input.slice(j).match(/^[0-9-]+(?=$|[\s;&|()<>])/)?.[0] : undefined
      if (descriptor) j += descriptor.length
      else redirect = char === ">" ? "write" : input.slice(i, j) === "<<<" ? "string" : "read"
      i = j - 1
      continue
    }
    if (char === " " || char === "\t") {
      push()
      continue
    }
    current().text += char
  }
  endPipeline()
  return pipelines
}

// Where a span that opens at `start` closes: input[start] is the "(" of "$(", "<(", ">(" or "((", the "[" of "$[",
// or the "{" of "${". Returns the index of the closing character, or input.length when it never closes. As in bash,
// quotes, comments and heredoc bodies hide what is in them, and "<<" starts a heredoc only among commands: in
// arithmetic ("((", "$((", "$[") it is a shift, in "${...}" it is text. `level` counts the spans around this one.
function closing(input: string, start: number, level = 0): number {
  const open = input[start]
  if (open === "{") return scan(input, start + 1, "}", "parameter", level)
  if (open === "[") return scan(input, start + 1, "]", "arithmetic", level)
  return scan(input, start + 1, ")", input[start + 1] === "(" ? "arithmetic" : "command", level)
}

// spans nested deeper than this are not followed: the parse stops there and the whole command asks (see parseShell)
const MAX_NESTING = 500
class TooDeep extends Error {}

function scan(
  input: string,
  from: number,
  close: string,
  mode: "command" | "arithmetic" | "parameter",
  level: number,
): number {
  if (level > MAX_NESTING) throw new TooDeep()
  const inner = level + 1
  // heredocs started on the current line: their bodies follow it
  const pending: Delimiter[] = []
  for (let i = from; i < input.length; i++) {
    const char = input[i]!
    const next = input[i + 1]
    if (char === "\\") {
      i++
      continue
    }
    if (char === close) return i
    if (char === "'") i = quoteEnd(input, i, false)
    else if (char === "$" && next === "'") i = quoteEnd(input, i + 1, true)
    else if (char === '"') i = doubleQuoteEnd(input, i, inner)
    else if (char === "`") i = backtickEnd(input, i)
    else if (char === "$" && (next === "(" || next === "[" || next === "{")) i = closing(input, i + 1, inner)
    else if (mode === "parameter") continue
    else if (char === "(") i = mode === "arithmetic" ? scan(input, i + 1, ")", mode, inner) : closing(input, i, inner)
    else if (mode === "arithmetic") {
      if (char === "[") i = scan(input, i + 1, "]", mode, inner)
    }
    // among commands: a comment runs to the end of its line, and a heredoc's body follows its line
    else if (char === "#" && (i === from || /[\s;&|(]/.test(input[i - 1]!))) {
      const end = input.indexOf("\n", i)
      i = (end === -1 ? input.length : end) - 1
    } else if (char === "<" && next === "<") {
      if (input[i + 2] === "<") i += 2
      else {
        const strip = input[i + 2] === "-"
        const word = delimiter(input, i + (strip ? 3 : 2), inner)
        if (word.text) pending.push({ delimiter: word.text, strip, quoted: word.quoted })
        i = word.end - 1
      }
    } else if (char === "\n" && pending.length) {
      let at = i + 1
      for (const doc of pending.splice(0)) at = readBody(input, at, doc).end
      i = at - 1
    }
  }
  return input.length
}

// The closing quote of '...' opening at `start`, or of $'...' (start at its quote), where a backslash can escape it.
function quoteEnd(input: string, start: number, escapes: boolean): number {
  let i = start + 1
  while (i < input.length && input[i] !== "'") i += escapes && input[i] === "\\" ? 2 : 1
  return Math.min(i, input.length)
}

// The closing quote of "..." opening at `start`; the "$(...)", "${...}" and backticks inside it are followed.
function doubleQuoteEnd(input: string, start: number, level = 0): number {
  let i = start + 1
  for (; i < input.length && input[i] !== '"'; i++) {
    if (input[i] === "\\") i++
    else if (input[i] === "$" && (input[i + 1] === "(" || input[i + 1] === "[" || input[i + 1] === "{"))
      i = closing(input, i + 1, level + 1)
    else if (input[i] === "`") i = backtickEnd(input, i)
  }
  return Math.min(i, input.length)
}

// The closing backtick of `...` opening at `start` (quotes inside do not count, as in bash).
function backtickEnd(input: string, start: number): number {
  let i = start + 1
  while (i < input.length && input[i] !== "`") i += input[i] === "\\" ? 2 : 1
  return Math.min(i, input.length)
}

// The delimiter word of a heredoc, from `at` (right after "<<" or "<<-"). As in bash nothing in it is expanded or
// run: quotes and backslashes are removed and make the word quoted (the body is then not expanded either), in double
// quotes a backslash goes only before $ ` " \ or a line end, "$'...'" has its escapes replaced and "$"..."" is a plain
// double quote. `end` is where the word stops.
function delimiter(input: string, at: number, level = 0): { text: string; quoted: boolean; end: number } {
  let i = at
  while (input[i] === " " || input[i] === "\t") i++
  let text = ""
  let quoted = false
  for (; i < input.length && !/[ \t\n;&|()<>]/.test(input[i]!); i++) {
    const char = input[i]!
    const next = input[i + 1]
    if (char === "\\") {
      // a backslash at the end of a line goes on with the next line
      if (next !== "\n") {
        text += next ?? ""
        quoted = true
      }
      i++
    } else if (char === "'" || (char === "$" && next === "'")) {
      const open = char === "$" ? i + 1 : i
      const end = quoteEnd(input, open, char === "$")
      text += char === "$" ? ansi(input.slice(open + 1, end)) : input.slice(open + 1, end)
      quoted = true
      i = end
    } else if (char === '"' || (char === "$" && next === '"')) {
      let j = (char === "$" ? i + 1 : i) + 1
      for (; j < input.length && input[j] !== '"'; j++) {
        if (input[j] === "\\" && '$`"\\\n'.includes(input[j + 1] ?? "x")) {
          j++
          if (input[j] !== "\n") text += input[j]
          continue
        }
        text += input[j]
      }
      quoted = true
      i = j
    } else if (char === "$" && (next === "(" || next === "[" || next === "{")) {
      const end = closing(input, i + 1, level)
      text += input.slice(i, end + 1)
      i = end
    } else if (char === "`") {
      const end = backtickEnd(input, i)
      text += input.slice(i, end + 1)
      i = end
    } else text += char
  }
  return { text, quoted, end: Math.min(i, input.length) }
}

const ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
}

// The text of a $'...' string: bash replaces its backslash escapes (an unknown one keeps its backslash), and the string
// ends at the first NUL they make ("$'EO\0zz'F" is EOF).
function ansi(raw: string): string {
  const text = raw.replace(
    /\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c[\s\S]|[\s\S])/g,
    (all, code: string) => {
      if (/^[xuU]./.test(code)) {
        const point = parseInt(code.slice(1), 16)
        return point <= 0x10ffff ? String.fromCodePoint(point) : all
      }
      if (/^[0-7]/.test(code)) return String.fromCharCode(parseInt(code, 8) & 0xff)
      if (code.length === 2 && code[0] === "c") return String.fromCharCode(code.charCodeAt(1) & 0x1f)
      return ESCAPES[code] ?? all
    },
  )
  return text.split("\0")[0]!
}

// A heredoc body from `at` (the start of the line after the heredoc's line) up to its delimiter line, read as bash
// reads it: "<<-" takes the tabs off the front of each line, and with an unquoted delimiter a backslash at the end of
// a line joins the next one (so "EO\" + "F" ends the body, and "foo\" + "EOF" does not). Without a delimiter line the
// body runs to the end of the input and `closed` is false. `end` is where the script goes on.
function readBody(input: string, at: number, doc: Delimiter): { text: string; closed: boolean; end: number } {
  const lines: string[] = []
  while (at < input.length) {
    let line = ""
    for (;;) {
      const stop = input.indexOf("\n", at)
      const raw = input.slice(at, stop === -1 ? input.length : stop)
      at = stop === -1 ? input.length : stop + 1
      const text = doc.strip ? raw.replace(/^\t+/, "") : raw
      const slashes = text.length - text.replace(/\\+$/, "").length
      if (doc.quoted || stop === -1 || slashes % 2 === 0) {
        line += text
        break
      }
      line += text.slice(0, -1)
    }
    if (line === doc.delimiter) return { text: lines.join("\n"), closed: true, end: at }
    lines.push(line)
  }
  return { text: lines.join("\n"), closed: false, end: at }
}

// The command substitutions in a heredoc body ("$(...)", "`...`"), which the shell runs when the delimiter is not
// quoted. Quotes in a body are plain text; a backslash keeps the next character from starting one. Inside a
// substitution they are shell quotes again, so its end is found as bash finds it (see closing).
function substitutions(body: string): string[] {
  const subs: string[] = []
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\") {
      i++
      continue
    }
    if (body[i] === "`") {
      const j = backtickEnd(body, i)
      subs.push(body.slice(i + 1, j))
      i = j
      continue
    }
    if (body[i] === "$" && body[i + 1] === "(") {
      const j = closing(body, i + 1)
      subs.push(body.slice(i + 2, j))
      i = j
    }
  }
  return subs
}

// Reserved words that stand in front of a command ("then rm", "do rm", "! rm") or close a compound command; none of
// them is a command itself
const KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "while",
  "until",
  "do",
  "!",
  "{",
  "(",
  "fi",
  "done",
  "esac",
  "}",
  ")",
])

// Drops the reserved words in front of a command, and time with its options ("time -p", "time ! cmd"). A loop
// header ("for x in ...", "select x in ...") is not a command: its words are what the loop goes over, so nothing is
// left. A header without a word list ("for x", "select x", "for ((...))") can take its "do" on the same line, and
// what follows that "do" is the body's first command ("for x do rm ...; done"); after "in" a "do" is a list word.
function reserved(command: Command): Command {
  let words = command
  while (words.length) {
    const text = words[0]!.text
    if (text === "for" || text === "select") {
      if (words[2]?.text !== "do") return []
      words = words.slice(3)
    } else if (KEYWORDS.has(text)) words = words.slice(1)
    else if (text === "time") {
      words = words.slice(1)
      while (words.length && words[0]!.text.startsWith("-"))
        words = words.slice(WRAPPER_VALUES.time!.includes(words[0]!.text) ? 2 : 1)
    } else break
  }
  return words
}

// Drops leading reserved words, "VAR=value" assignments and wrappers like env/nohup/time, and reports sudo.
function unwrap(command: Command): { words: Command; sudo: boolean } {
  let words = reserved(command)
  let sudo = false
  while (words.length) {
    const text = words[0]!.text
    // "/usr/bin/sudo" is sudo
    const head = path.basename(text)
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) {
      words = words.slice(1)
      continue
    }
    if (head === "sudo" || head === "doas") {
      sudo = true
      words = words.slice(1)
      // sudo's own options ("-u root", "-E").
      while (words.length && words[0]!.text.startsWith("-")) {
        const option = words[0]!.text
        words = words.slice(option === "-u" || option === "-g" ? 2 : 1)
      }
      continue
    }
    if (WRAPPERS.has(head)) {
      const values = WRAPPER_VALUES[head] ?? []
      words = words.slice(1)
      while (words.length && (words[0]!.text.startsWith("-") || /^\d+(\.\d+)?[smhd]?$/.test(words[0]!.text)))
        words = words.slice(values.includes(words[0]!.text) ? 2 : 1)
      // "env NAME=value cmd"
      while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!.text)) words = words.slice(1)
      continue
    }
    break
  }
  return { words, sudo }
}

function name(word: Word | undefined) {
  if (!word) return ""
  return path.basename(word.text)
}

function expandHome(value: string, home: string) {
  if (value === "~") return home
  if (value.startsWith("~/")) return path.join(home, value.slice(2))
  // "~name" is another user's home folder, next to ours
  const other = value.match(/^~([A-Za-z0-9._-]+)(\/.*)?$/)
  if (other) return path.join(path.dirname(home), other[1]!, other[2] ?? "")
  return value
}

// A leading "$HOME" or "${HOME}" (unquoted or in double quotes, then a "/" or the end of the word) is the home folder,
// which a leading "~" is: the word is rewritten to the "~" form so every judgement of a path reads both the same.
// Single-quoted text is not dynamic and stays as it is, "$HOMEDIR" and "${HOME:-x}" are other expansions.
const HOME_WORD = /^\$(?:HOME|\{HOME\})(?=\/|$)/
// An assignment to HOME in a word ("HOME=x", "export HOME=x", "env HOME=x cmd", "((HOME=1))")
const HOME_ASSIGNED = /(^|[^A-Za-z0-9_])HOME\+?=/

// Whether a command may change HOME, or run what may ("eval", "source"): from it on, $HOME is not read as the home
// folder of the context, and the words keep their variable answer. Over-cautious by design.
function setsHome(command: Command): boolean {
  const all = [...command, ...(command.writes ?? []), ...(command.reads ?? []), ...(command.strings ?? [])]
  if (all.some((word) => HOME_ASSIGNED.test(word.text))) return true
  // "for HOME in ...", "select HOME in ...": the loop gives HOME its values
  for (let i = 0; i < command.length - 1; i++)
    if ((command[i]!.text === "for" || command[i]!.text === "select") && command[i + 1]!.text === "HOME") return true
  // forms the variable tracking (see assigned) counts: "HOME[0]=x", "printf -v", namerefs, "let", "export $X"
  const tracked = assigned([[command]])
  if (tracked === undefined || tracked.has("HOME")) return true
  // a child shell that starts without HOME: "env -i", "env -u HOME", "exec -c"
  const named = command.map((word) => path.basename(word.text))
  const rest = command.map((word) => word.text)
  if (named.includes("env") && rest.some((text) => /^(-[A-Za-z]*[iu]\w*|--ignore-environment|--unset.*|-)$/.test(text))) return true
  if (named.includes("exec") && rest.some((text) => /^-[A-Za-z]*c/.test(text))) return true
  const words = unwrap(command).words
  const head = name(words[0])
  if (head === "eval" || head === "source" || head === ".") return true
  return (
    (SETTERS.has(head) || head === "let" || head === "printf") &&
    words.slice(1).some((word) => /^HOME(\[.*\])?$/.test(word.text))
  )
}

// Input where text order is not execution order: a function, a trap or a loop can run a word after a later command
const REORDERED = /\(\s*\)\s*\{|(^|[\s;&|({])(function|trap|for|while|until|select)(\s|$)/

// Rewrites the words of one command (see HOME_WORD) in place, and marks `read` when it rewrites one
function readHome(command: Command, read: GuardContext["homeRead"]) {
  const all = [...command, ...(command.writes ?? []), ...(command.reads ?? []), ...(command.strings ?? [])]
  for (const word of all) {
    const match = word.dynamic ? word.text.match(HOME_WORD) : undefined
    if (!match) continue
    if (read) read.hit = true
    word.text = `~${word.text.slice(match[0].length)}`
    word.dynamic = word.text.includes("$") || !!word.subs?.length
    if (!word.dynamic) word.split = false
  }
}

// "{a,b}x" -> ["ax", "bx"], up to 32 results; words without a comma list stay as they are
function braces(text: string): string[] {
  const match = text.match(/^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/)
  if (!match) return [text]
  return match[2]!
    .split(",")
    .flatMap((part) => braces(match[1]! + part + match[3]!))
    .slice(0, 32)
}

function gitHistory(target: string) {
  // .git/index.lock and other lock files are what a stuck git asks you to remove
  return target.split(path.sep).includes(".git") && !target.endsWith(".lock")
}

function inside(target: string, root: string) {
  const relative = path.relative(root, target)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

// Links followed in one path at most, as the system follows them (Linux's limit); a path that needs more is a loop
const MAX_LINKS = 40

// Where an absolute path lands once the links on it are followed, place by place from the root: the links made earlier
// in the same input (see GuardContext.links) and the links on disk, so a path that exists becomes its real path and one
// that does not becomes the real path of its deepest place that exists with the rest on it. As the system reads a path,
// ".." is the parent of the place reached so far: after a link, of where the link points ("out/../x" with out ->
// /a/sub is /a/x), so the path comes with its ".." as written (see walked). `follow`: a link in the last place is
// followed too; otherwise the path names that link itself. Undefined when the links made in the input run in a loop.
// Disk access never throws: a place that does not resolve (missing, a dangling link, a loop on disk, a folder that
// cannot be read) stays as written, and so does the rest after it.
function landing(
  target: string,
  links: GuardContext["links"],
  follow = true,
  hops = 0,
  followDangling = false,
): string | undefined {
  const root = path.parse(target).root
  const parts = target
    .slice(root.length)
    .split(SEPARATOR)
    .filter((part) => part && part !== ".")
  let place = root
  let resolves = true
  for (const [i, part] of parts.entries()) {
    if (part === "..") {
      place = path.dirname(place)
      if (followDangling) resolves = true
      continue
    }
    const next = path.join(place, part)
    if (!follow && i === parts.length - 1) return next
    const made = links?.get(next)
    if (made !== undefined)
      return hops < MAX_LINKS
        ? landing([made, ...parts.slice(i + 1)].join("/"), links, follow, hops + 1, followDangling)
        : undefined
    place = next
    if (resolves)
      try {
        place = fs.realpathSync(next)
      } catch {
        if (followDangling) {
          try {
            if (fs.lstatSync(next).isSymbolicLink()) {
              if (hops >= MAX_LINKS) return undefined
              const raw = fs.readlinkSync(next)
              const resolvedTarget = path.isAbsolute(raw) ? raw : `${path.dirname(next)}${path.sep}${raw}`
              const rest = parts.slice(i + 1)
              const nextTarget =
                rest.length > 0 ? `${resolvedTarget}${path.sep}${rest.join(path.sep)}` : resolvedTarget
              return landing(nextTarget, links, follow, hops + 1, followDangling)
            }
          } catch {
            // Component does not exist on disk yet; keep remaining tail as written.
          }
        }
        resolves = false
      }
  }
  return place
}

export function resolveCanonicalPath(target: string): string {
  const abs = path.isAbsolute(target) ? target : path.resolve(target)
  return landing(abs, undefined, true, 0, true) ?? path.resolve(abs)
}

export function guardAutoExecPaths(paths: readonly string[]): string | undefined {
  const expanded: string[] = []
  const seen = new Set<string>()
  for (const filePath of paths) {
    const lexical = path.resolve(filePath)
    if (!seen.has(lexical)) {
      seen.add(lexical)
      expanded.push(lexical)
    }
    const canonical = resolveCanonicalPath(filePath)
    if (!seen.has(canonical)) {
      seen.add(canonical)
      expanded.push(canonical)
    }
  }
  return autoExecFileGuard(expanded)
}

// The absolute path a word names, with its ".." kept as written for landing (path.resolve would take them away). A "~"
// in front is the home folder.
function walked(text: string, ctx: GuardContext) {
  const expanded = expandHome(text, ctx.home)
  return path.isAbsolute(expanded) ? expanded : `${ctx.cwd}/${expanded}`
}

// Where a path lands when a link on it leads elsewhere than `written`, the same path tidied: undefined when it does
// not. `walk` is the path with its ".." as written (see walked, targetPath).
function elsewhere(written: string, walk: string, follow: boolean, ctx: GuardContext): string | undefined {
  const place = landing(walk, ctx.links, follow)
  return place === written ? undefined : place
}

// A folder on disk, where the path lands; false when it cannot be read
function isFolder(place: string) {
  try {
    return fs.lstatSync(place).isDirectory()
  } catch {
    return false
  }
}

// The context with its folders by their real paths (see landing), to judge a place a link leads to as a path is judged
// where it is written: a project reached through a linked folder (/tmp on macOS, /home on some systems) is still the
// project. A folder that does not resolve stays as written. The cwd is left as it is: a path is resolved whole, the
// cwd in front of it included.
function realContext(ctx: GuardContext): GuardContext {
  return { ...ctx, ...(ctx.real ? ctx.real() : folders(ctx)) }
}

function folders(ctx: GuardContext): Folders {
  const real = (folder: string) => landing(folder, undefined) ?? folder
  return {
    roots: ctx.roots.map(real),
    home: real(ctx.home),
    scratch: ctx.scratch?.map(real),
    config: ctx.config?.map(real),
    plans: ctx.plans === undefined ? undefined : real(ctx.plans),
  }
}

// A reason found only where a link leads names the word that goes through it
function through(reason: string, word: string) {
  return `${reason} (through the link ${word})`
}

// A path's segments in lower case, split on either separator.
function segments(file: string) {
  return file
    .toLowerCase()
    .split(/[\\/]/)
    .filter((part) => part && part !== ".")
}

// Why a write to this resolved path needs a look because the file runs code by itself (see CODE_FILES), or because it
// lands in one of Praex's own config folders. Inside the project the path is matched from the outermost project
// folder (the worktree) down, so a project that itself sits in such a folder does not ask for every edit, while a
// session started inside a folder that loads (cwd .praex/command) still sees that folder. `located` is false when the
// path was relative to a folder that is not known (after "cd $DIR").
function runsCode(target: string, ctx: GuardContext, located = true): string | undefined {
  if (inConfig(target, ctx)) return AGENT_SETTINGS
  const roots = ctx.roots.filter((root) => inside(target, root))
  const outer = roots.length ? roots.reduce((a, b) => (inside(a, b) ? b : a)) : undefined
  const parts = segments(outer ? path.relative(outer, target) : target)
  const file = parts.at(-1) ?? ""
  // The plan agent writes its plan to <worktree>/.praex/plans/<name>.md by itself (session.ts plan(); older plans sit
  // in .opencode/plans), and nothing loads that folder. Only that exact place is left alone: the same names deeper
  // down can sit in a folder that loads, as in .praex/command/.praex/plans/x.md, which is a command.
  if (located && outer) {
    const folder = parts[0] === ".praex" || parts[0] === ".opencode"
    if (parts.length === 3 && folder && parts[1] === "plans" && parts[2]!.endsWith(".md")) return
  }
  return CODE_FILES.find(
    (entry) =>
      entry.folders?.some((folder) => parts.includes(folder)) ||
      entry.names?.includes(file) ||
      entry.pairs?.some((pair) => parts.slice(-pair.split("/").length).join("/") === pair),
  )?.reason
}

// A shell write to a file that runs code by itself, or into one of Praex's own config folders. A target built from a
// variable is left alone (the guard stays narrow), and so is scratch work in a temp folder outside the project. A write
// goes where the links on its path point, and it is judged there as well (see riskyPath). `opens`: the writer opens the
// file a link in the last place names ("echo x > link"); one that puts a new file in the link's place instead (mv)
// leaves the link's target alone, while a link to a folder is entered by every writer, as the folder itself would be.
function checkCodeWrites(targets: readonly Word[], ctx: GuardContext, opens = true): string | undefined {
  for (const word of targets) {
    if (word.dynamic) continue
    for (const text of braces(word.text)) {
      const target = path.resolve(ctx.cwd, expandHome(text, ctx.home))
      const located = !ctx.unknownCwd || path.isAbsolute(text) || text.startsWith("~")
      const judge = (file: string, context: GuardContext) =>
        !inConfig(file, context) && !context.roots.some((root) => inside(file, root)) && inScratch(file, context)
          ? undefined
          : runsCode(file, context, located)
      const reason = judge(target, ctx)
      if (reason) return `${reason} (${text})`
      // a path relative to a folder that is not known has no place to follow links from
      if (!located) continue
      const walk = walked(text, ctx)
      const follow = opens || isFolder(landing(walk, ctx.links) ?? "")
      const place = elsewhere(target, walk, follow, ctx)
      const landed = place && judge(place, realContext(ctx))
      if (landed) return through(landed, text)
    }
  }
  return
}

// Whether a command opens the files writtenFiles names, so it writes through a link in their last place as a redirect
// does: tee, cp and the downloads do (tar and unzip write names not known here, which no link can be); mv, install and
// ln put a new file in the link's place, and so do sed -i and perl -i unless given --follow-symlinks.
function opensFiles(words: Command): boolean {
  const head = name(words[0])
  if (head === "sed" || head === "perl") return flags(words.slice(1)).long.has("--follow-symlinks")
  return !["mv", "install", "ln"].includes(head)
}

const INSTALL_VALUES = ["-m", "-o", "-g", "--mode", "--owner", "--group"]

// The files a command plainly writes: tee's files, the destination of cp, mv, ln and install, the files of sed -i
// and perl -i, what curl and wget save (see downloaded) and the folders tar and unzip extract into (see extracted).
// Other commands write nothing here.
function writtenFiles(words: Command): Word[] {
  const head = name(words[0])
  const args = words.slice(1)
  if (head === "tee") return operands(args)
  if (DOWNLOADERS.has(head)) return downloaded(head, args)
  if (TARS.has(head) || head === "unzip") return extracted(head, args)
  if (head === "cp" || head === "mv" || head === "ln" || head === "install") {
    let folder: Word | undefined
    const list: Word[] = []
    let done = false
    for (let i = 0; i < args.length; i++) {
      const word = args[i]!
      const text = word.text
      if (done || !text.startsWith("-") || text.length === 1) {
        list.push(word)
        continue
      }
      if (text === "--") done = true
      // "-t DIR", "-rt DIR", "--target-directory DIR", "--target-directory=DIR": the folder everything goes into
      else if (text === "--target-directory" || /^-[a-zA-Z]*t$/.test(text)) folder = args[++i]
      else if (text.startsWith("--target-directory="))
        folder = { ...word, text: text.slice("--target-directory=".length) }
      // options that take the next word: the backup suffix, and install's mode, owner and group
      else if (["-S", "--suffix"].includes(text) || (head === "install" && INSTALL_VALUES.includes(text))) i++
    }
    const destination = folder ?? list.at(-1)
    if (!destination) return []
    const sources = folder ? list : list.slice(0, -1)
    // a destination that is surely a folder ("dir/", -t, several sources) receives each source under its own name
    const into =
      !destination.dynamic && (folder || destination.text.endsWith("/") || sources.length > 1)
        ? sources
            .filter((source) => !source.dynamic)
            .map((source) => ({ text: path.join(destination.text, path.basename(source.text)), dynamic: false }))
        : []
    return [destination, ...into]
  }
  if (head === "sed" || head === "perl") {
    let inPlace = false
    // the script came with -e (or -f for sed), so the first operand is a file too
    let script = false
    const files: Word[] = []
    let first = true
    let done = false
    for (let i = 0; i < args.length; i++) {
      const text = args[i]!.text
      if (done || !text.startsWith("-") || text.length === 1) {
        if (first && !script) first = false
        else files.push(args[i]!)
        continue
      }
      if (text === "--") done = true
      else if (head === "sed" && (text === "--in-place" || text.startsWith("--in-place="))) inPlace = true
      else if (head === "sed" && ["--expression", "--file", "--line-length"].includes(text)) {
        script ||= text !== "--line-length"
        i++
      } else if (head === "sed" && /^--(expression|file)=/.test(text)) script = true
      else if (!text.startsWith("--")) {
        // a cluster of short options. "i" takes the rest as its backup suffix; "e" (and sed's "f", perl's "E")
        // takes the rest or the next word as the script; perl's -M, -m, -I, -x, -d, -D, -F, -C take the rest.
        for (let k = 1; k < text.length; k++) {
          const option = text[k]!
          if (option === "i") {
            inPlace = true
            // BSD sed: "-i ''" or "-i .bak", the suffix as its own word before the script
            const suffix = args[i + 1]?.text
            const bsd = head === "sed" && first && !script && k === text.length - 1
            if (bsd && suffix !== undefined && /^(\.[^/]*)?$/.test(suffix)) i++
            break
          }
          if (option === "e" || (head === "sed" ? option === "f" : option === "E")) {
            script = true
            if (k === text.length - 1) i++
            break
          }
          if (head === "sed" && option === "l") {
            if (k === text.length - 1) i++
            break
          }
          if (head === "perl" && "MmIxdDFC".includes(option)) break
        }
      }
    }
    return inPlace ? files : []
  }
  return []
}

// A command's options that take a value: short letters, and long options that take the next word ("--name value").
type Takes = { short: string; long: readonly string[] }
// Enough of the options of curl, wget, tar and unzip that take a value that their values are not read as URLs,
// destinations or options. An option missing here reads as one without a value.
const TAKES: Record<string, Takes> = {
  curl: {
    short: "AbcCdDeEFHKmoPQrtTuUwxXyYz",
    long: (
      "--header --data --data-raw --data-binary --data-urlencode --json --form --form-string --request --user " +
      "--user-agent --referer --cookie --cookie-jar --config --max-time --connect-timeout --retry --retry-delay " +
      "--retry-max-time --proxy --proxy-user --cert --key --cacert --write-out --range --upload-file --continue-at " +
      "--dump-header --limit-rate --max-redirs --max-filesize --resolve --connect-to --interface --oauth2-bearer " +
      "--trace --trace-ascii --stderr --unix-socket --url --url-query --output --output-dir"
    ).split(" "),
  },
  wget: {
    short: "aABDeiIlnoOPQRtTUwX",
    long: (
      "--output-document --directory-prefix --output-file --append-output --input-file --base --execute --tries " +
      "--timeout --wait --level --accept --reject --domains --quota --user-agent --header --user --password " +
      "--http-user --http-password --post-data --post-file --body-data --body-file --method --referer " +
      "--load-cookies --save-cookies --ca-certificate --certificate --private-key --limit-rate --connect-timeout " +
      "--read-timeout --cut-dirs --config --max-redirect"
    ).split(" "),
  },
  tar: {
    short: "bCfFgHIKLNTVX",
    long: (
      "--file --directory --exclude --exclude-from --files-from --transform --xform --strip-components --owner " +
      "--group --mode --mtime --newer --use-compress-program --to-command --label --format --listed-incremental " +
      "--blocking-factor"
    ).split(" "),
  },
  unzip: { short: "dP", long: [] },
}

// Reads options as getopt does, anywhere among the words. A short letter that takes a value takes the rest of its
// cluster, or the next word when it ends the cluster ("-oFILE", "-o FILE", "-sSLo FILE"); a long option takes what
// follows its "=", or the next word when it takes a value ("--output FILE"). `each` gets every option with its value;
// the operands are returned. After "--" every word is an operand.
function getopt(args: readonly Word[], takes: Takes, each: (option: string, value?: Word) => void): Word[] {
  const rest: Word[] = []
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!
    const text = word.text
    if (text === "--") {
      rest.push(...args.slice(i + 1))
      break
    }
    if (!text.startsWith("-") || text === "-") rest.push(word)
    else if (text.startsWith("--")) {
      const equals = text.indexOf("=")
      if (equals !== -1) each(text.slice(0, equals), { ...word, text: text.slice(equals + 1) })
      else each(text, takes.long.includes(text) ? args[++i] : undefined)
    } else
      for (let k = 1; k < text.length; k++) {
        const option = `-${text[k]}`
        if (!takes.short.includes(text[k]!)) {
          each(option)
          continue
        }
        each(option, k + 1 < text.length ? { ...word, text: text.slice(k + 1) } : args[++i])
        break
      }
  }
  return rest
}

// The name a file gets inside a destination folder when nothing here tells it: what tar and unzip extract, what a URL
// built from a variable or the server (curl -J) names. "*" is no name in CODE_FILES, so such a write asks for the
// folder it lands in (a .git, a config folder) and never for a file name it may not have.
const UNNAMED: Word = { text: "*", dynamic: false }

// A file in a folder, or in the cwd when there is none. It is not known when either is built from a variable.
function within(folder: Word | undefined, file: Word): Word {
  return folder ? { text: path.join(folder.text, file.text), dynamic: folder.dynamic || file.dynamic } : file
}

// The file name a URL gives a download: the last segment of its path, without query or fragment (curl drops them; wget
// keeps the query in the name, so dropping it can only ask more), with its %XX escapes decoded, as GNU Wget 1 saves it
// (curl and Wget2 keep them, and a name with escapes matches nothing in CODE_FILES). Undefined when it is not known: a
// URL built from a variable, one without a path, a path that ends in "/" or in "." or "..".
function urlName(url: Word): string | undefined {
  if (url.dynamic) return
  const rest = url.text.split(/[?#]/)[0]!.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
  const slash = rest.lastIndexOf("/")
  if (slash === -1) return
  const raw = rest.slice(slash + 1)
  let name = raw
  try {
    name = decodeURIComponent(raw)
  } catch {}
  // an escaped "/" stays escaped in the saved name
  if (/[\\/]/.test(name)) name = raw
  return ["", ".", ".."].includes(name) ? undefined : name
}

// The other files curl and wget write, each where its option names it (curl's --output-dir is for -o and -O only):
// curl's headers, cookies, traces and error output, wget's log and cookies
const SIDE_OUTPUTS: Record<string, string[]> = {
  curl: ["-D", "--dump-header", "-c", "--cookie-jar", "--trace", "--trace-ascii", "--stderr"],
  wget: ["-o", "--output-file", "-a", "--append-output", "--save-cookies"],
}

// The files curl and wget save. curl saves only with -o FILE, or with -O under the names of its URLs, and both go into
// its --output-dir when one is given. wget saves the file each URL names into its -P folder (the cwd by default),
// unless -O names one file for all of them. "-" is the standard output. Under URL names, an UNNAMED file stands for
// the names not known here (a URL built from a variable, a name the server picks): in the folder given, or in the cwd
// when a URL's name is not known. The files of SIDE_OUTPUTS come too.
function downloaded(head: string, args: Command): Word[] {
  const curl = head === "curl"
  const [fileOptions, folderOptions] = curl
    ? [["-o", "--output"], ["--output-dir"]]
    : [
        ["-O", "--output-document"],
        ["-P", "--directory-prefix"],
      ]
  const files: Word[] = []
  const side: Word[] = []
  let folder: Word | undefined
  // files are saved under the names of the URLs: by wget unless -O names one file, by curl with -O
  let named = !curl
  // URLs given by option (curl --url URL)
  const given: Word[] = []
  const urls = getopt(args, TAKES[head]!, (option, value) => {
    const written = value && value.text !== "-" ? [value] : []
    if (fileOptions.includes(option)) {
      if (!curl) named = false
      files.push(...written)
    } else if (SIDE_OUTPUTS[head]!.includes(option)) side.push(...written)
    else if (folderOptions.includes(option)) folder = value
    else if (curl && ["-O", "--remote-name", "--remote-name-all"].includes(option)) named = true
    else if (curl && option === "--url" && value) given.push(value)
  })
  const known = [...given, ...urls].map(urlName)
  const names = named
    ? [
        ...known.flatMap((text) => (text === undefined ? [] : [{ text, dynamic: false }])),
        ...(folder || known.includes(undefined) ? [UNNAMED] : []),
      ]
    : []
  // wget's -O file is not put in its -P folder
  return [
    ...(curl ? files.map((file) => within(folder, file)) : files),
    ...names.map((file) => within(folder, file)),
    ...side,
  ]
}

// The folders tar (gtar, bsdtar) and unzip extract into, each judged as a write of an UNNAMED file directly inside it:
// tar's -C folders in extract mode (-x, --extract, --get; the other modes write nothing there), unzip's -d folder, and
// the cwd when there is none.
function extracted(head: string, args: Command): Word[] {
  const tar = TARS.has(head)
  const folders: Word[] = []
  let extract = !tar
  const each = (option: string, value?: Word) => {
    if ((tar ? option === "-C" || option === "--directory" : option === "-d") && value) folders.push(value)
    else if (tar && ["-x", "--extract", "--get"].includes(option)) extract = true
  }
  let rest = args
  // tar's old style ("tar xzf a.tgz"): a first word without a dash is a bundle of letters, and each letter that takes a
  // value takes the next word
  if (tar && args[0] && !args[0].text.startsWith("-")) {
    let next = 1
    for (const letter of args[0].text) each(`-${letter}`, TAKES.tar!.short.includes(letter) ? args[next++] : undefined)
    rest = args.slice(next)
  }
  getopt(rest, TAKES[tar ? "tar" : "unzip"]!, each)
  if (!extract) return []
  return folders.length ? folders.map((folder) => within(folder, UNNAMED)) : [UNNAMED]
}

const SEPARATOR = path.sep === "\\" ? /[\\/]/ : "/"
// a bracket expression: "[a-z]", "[!.]", "[]x]", "[[:alpha:]]"
const BRACKET = String.raw`\[[!^]?\]?(?:\[:[^\]:]+:\]|[^\]])*\]`
// a segment of wildcards only ("*", "**", "?*", "[!.]*", "[a-z]*"): every name of the folder, or about every name
const WILD = new RegExp(String.raw`^(?:[*?]|${BRACKET})+$`)
// a "." and wildcards only (".*", ".??*", ".[!.]*"): the hidden names, which hold .git and settings. ".*" also matches
// "." and ".." in POSIX shells and in bash before 5.2. ".git*" or ".env.*" names entries like any other glob.
const HIDDEN = new RegExp(String.raw`^\.(?:[*?]|${BRACKET})+$`)

// The path a delete, move or change target names, its globs read the way the shell matches them. A segment with a
// glob names one entry of its folder: "*/node_modules" is <entry>/node_modules, "~/*.log" a file in the home folder.
// The segment stays in the path as that entry's name. A last segment of wildcards (WILD) or hidden names (HIDDEN)
// names all of its folder instead, and so does each segment of wildcards in front of it ("*/*" takes the cwd's
// folders whole): the target is then the folder in front of them, with `contents` set ("build/*" is about build/, "*"
// about the cwd, "src/*/*" about src/). Before more path, "**" can stand for no folder at all (zsh, bash with
// globstar) and is left out, and a hidden-names segment counts as "..". Undefined when the path starts in a folder
// that is not known here: a relative path after "cd $DIR", and "~+" and "~-" (the shell's current and previous
// folders) wherever they stand. `walk` is the same path (or folder) with each ".." as written, to follow links on (see
// landing): after a link ".." is the parent of where the link points, which no tidying here can know.
function targetPath(raw: string, ctx: GuardContext): { path: string; contents: boolean; walk: string } | undefined {
  if (/^~([+-]\d*|\d+)(\/|$)/.test(raw)) return
  if (ctx.unknownCwd && !path.isAbsolute(raw) && !raw.startsWith("~")) return
  const text = expandHome(raw, ctx.home)
  // the first segment of an absolute path is its root ("" or a drive), which stays
  const rooted = path.isAbsolute(text)
  // The segments, tidied first, so no spelling hides the last one: after the first, an empty or "." segment names
  // the folder it is in ("*//*", "*/./*" are "*/*"), and "entry/.." the folder the entry is in ("*/*/../*" is "*/*").
  // "**" can be no folder and a hidden-names segment can be "..", so a ".." after them stays ("src/**/..").
  const parts: string[] = []
  // the same segments with every ".." kept, for `walk`
  const steps: string[] = []
  for (const [i, part] of text.split(SEPARATOR).entries()) {
    if (i > 0 && (part === "" || part === ".")) continue
    steps.push(part)
    const top = parts.at(-1)
    const entry =
      top !== undefined &&
      !["", ".", ".."].includes(top) &&
      !/^\*\*+$/.test(top) &&
      !HIDDEN.test(top) &&
      !(rooted && parts.length === 1)
    if (part === ".." && entry) parts.pop()
    else parts.push(part)
  }
  // how many segments name the folder in front of a last run of wildcards or hidden names
  const front = (list: string[]) => {
    let end = list.length
    if (end > 0 && HIDDEN.test(list[end - 1]!)) end--
    while (end > 0 && WILD.test(list[end - 1]!)) end--
    return end
  }
  // "**" left out, a hidden-names segment as "..", joined as a path
  const join = (list: string[]) => {
    const named = list.flatMap((part) => (/^\*\*+$/.test(part) ? [] : HIDDEN.test(part) ? [".."] : [part]))
    return rooted ? `${named[0]}/${named.slice(1).join("/")}` : named.join("/")
  }
  const end = front(parts)
  const contents = end < parts.length
  // a name in place of the folder's contents, so the folder is its dirname ("/*" is about "/")
  const target = path.resolve(ctx.cwd, join(contents ? [...parts.slice(0, end), "x"] : parts))
  const walk = join(steps.slice(0, front(steps)))
  return {
    path: contents ? path.dirname(target) : target,
    contents,
    walk: rooted ? walk : `${ctx.cwd}/${walk}`,
  }
}

// The names a glob segment is also judged as when it can match them: .git, and ".." (bash before 5.2, macOS /bin/bash
// 3.2 and sh match ".." with ".*." or ".*.*")
const PROTECTED = [".git", ".."]

// POSIX character classes in a bracket expression, as RegExp class contents
const CLASSES: Record<string, string> = {
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  blank: " \\t",
  cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@\\[-`{-~",
  space: "\\t-\\r ",
  upper: "A-Z",
  word: "\\w",
  xdigit: "0-9A-Fa-f",
}

// A glob segment as an anchored RegExp, matched the way the shell matches a name: "*" is any run of characters, "?"
// one, a bracket expression a class ("!" or "^" first negates it), an unclosed "[" a literal. Undefined for a segment
// with no glob, and for a class the shell matches nothing with ("[z-a]").
function globPattern(segment: string): RegExp | undefined {
  let source = ""
  let glob = false
  for (let i = 0; i < segment.length; ) {
    const char = segment[i]!
    const bracket = char === "[" ? segment.slice(i).match(new RegExp(`^${BRACKET}`))?.[0] : undefined
    if (char === "*" || char === "?") source += char === "*" ? "[^/]*" : "[^/]"
    else if (bracket) {
      const body = bracket.slice(1, -1)
      const negated = /^[!^]/.test(body)
      const members = (negated ? body.slice(1) : body).replace(/\[:([^\]:]+):\]|[\\\]\[^]/g, (match, name?: string) =>
        name === undefined ? `\\${match}` : ((Object.hasOwn(CLASSES, name) ? CLASSES[name] : undefined) ?? ""),
      )
      source += `[${negated ? "^" : ""}${members}]`
    } else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    glob ||= char === "*" || char === "?" || bracket !== undefined
    i += bracket?.length ?? 1
  }
  if (!glob) return
  try {
    return new RegExp(`^${source}$`)
  } catch {
    return
  }
}

// The word, then the spellings of what it can also name; the check that judges them takes the first reason. A segment
// whose only glob is a run of "*" at its end also matches its fixed part alone: "src*" matches src. A glob segment
// that can match a PROTECTED name is that name too: ".[g]it", ".gi?" and ".git*" can be .git, ".*./" can be "../". A
// leading "." is matched only by a "." written first, so only a segment that starts with one can match them ("*it"
// and "[.]git" cannot). A first segment that starts with "~" stays whole: with a glob in it, it is not a home folder.
function prefixed(text: string): string[] {
  const parts = text.split(SEPARATOR)
  const cut = parts.map((part, i) => (i === 0 && part.startsWith("~") ? part : part.replace(/^([^*?[]+)\*+$/, "$1")))
  const named = PROTECTED.map((name) =>
    parts.map((part) => (part.startsWith(".") && globPattern(part)?.test(name) ? name : part)),
  )
  const spellings = [cut, ...named].filter((list) => list.some((part, i) => part !== parts[i]))
  return [text, ...new Set(spellings.map((list) => list.join("/")))]
}

const HISTORY = "Deletes a git repository's history (.git)"

// Why deleting (or recursively changing) this path needs a look, if it does. A word that took a glob's match unquoted
// (see bind) is not known either: a match with a space in its name splits, and a part like ".." can name any folder.
// `tail` ends the reason, ahead of the link a reason found through a link names (see riskyPath).
function riskyTarget(word: Word, ctx: GuardContext, verb: "delete" | "change", tail = ""): string | undefined {
  if (word.dynamic || word.split)
    return `${verb === "delete" ? "Deletes" : "Changes"} a path built from a variable that may be empty${tail}`
  for (const text of braces(word.text).flatMap(prefixed)) {
    const reason = riskyPath(text, ctx, verb, tail)
    if (reason) return reason
  }
  return
}

// Whether a delete or change of this word goes where a link in its last place points: a change does, as the system
// follows it (chmod -R), and so does a delete of the link's entries ("link/", "link/*"), while a delete of "link"
// removes the link itself.
function follows(raw: string, contents: boolean, verb: "delete" | "change") {
  return verb === "change" || contents || ["", "."].includes(raw.split(SEPARATOR).at(-1)!)
}

// The path is judged where it is written, then, when a link on it leads elsewhere, where it lands, against the
// context's folders by their real paths (see landing, realContext). The first reason wins, and one found only where
// the path lands names the link: "Deletes files outside the project folder (through the link out/)".
function riskyPath(raw: string, ctx: GuardContext, verb: "delete" | "change", tail = ""): string | undefined {
  const named = targetPath(raw, ctx)
  if (!named)
    return `${verb === "delete" ? "Deletes" : "Changes"} a relative path after a cd to a folder that is not known here${tail}`
  const what = verb === "delete" ? "Deletes" : "Changes permissions of"
  // `git`: the path the .git test reads, which as written is the whole word, globs and all
  const judge = (target: string, context: GuardContext, git = target) => {
    if (verb === "delete" && gitHistory(git)) return HISTORY
    if (target === path.parse(target).root) return `${what} the root of the file system`
    if (inside(context.home, target)) return `${what} your home folder or a folder above it`
    if (context.roots.some((root) => inside(root, target))) return `${what} the project folder or a folder above it`
    if (target.split(path.sep).filter(Boolean).length <= 1) return `${what} a top-level system folder`
    if (inScratch(target, context)) return
    if (!context.roots.some((root) => inside(target, root))) return `${what} files outside the project folder`
    return
  }
  const reason = judge(named.path, ctx, path.resolve(ctx.cwd, expandHome(raw, ctx.home)))
  if (reason) return reason + tail
  const place = elsewhere(named.path, named.walk, follows(raw, named.contents, verb), ctx)
  const landed = place && judge(place, realContext(ctx))
  return landed ? through(landed + tail, raw) : undefined
}

function flags(words: Command) {
  const short = new Set<string>()
  const long = new Set<string>()
  for (const word of words) {
    const text = word.text
    if (text === "--") break
    if (text.startsWith("--")) long.add(text.split("=")[0]!)
    else if (text.startsWith("-") && text.length > 1) for (const char of text.slice(1)) short.add(char)
  }
  return { short, long }
}

function operands(words: Command) {
  const out: Word[] = []
  let done = false
  for (const word of words) {
    if (!done && word.text === "--") {
      done = true
      continue
    }
    if (!done && word.text.startsWith("-") && word.text.length > 1) continue
    out.push(word)
  }
  return out
}

function checkRm(args: Command, ctx: GuardContext) {
  const { short, long } = flags(args)
  const recursive = short.has("r") || short.has("R") || long.has("--recursive")
  const force = short.has("f") || long.has("--force")
  // `contents`: the path is the folder the files are in (see targetPath)
  const judge = (target: string, contents: boolean, context: GuardContext) => {
    // scratch work inside a temp folder, as for rm -r (see riskyPath); the folder's own entries still ask
    if (inScratch(target, context)) return
    // the folder the deleted files are in
    const folder = contents ? target : path.dirname(target)
    if (!context.roots.some((root) => inside(folder, root))) return "Deletes files outside the project folder"
    return
  }
  for (const target of operands(args)) {
    if (recursive) {
      const reason = riskyTarget(target, ctx, "delete")
      if (reason) return reason
      continue
    }
    // Without -r rm deletes files only, never a folder: it needs a look for files outside the project,
    // in .git, or (with -f) a path built from a variable. A link on the path is followed as for rm -r.
    if (target.dynamic) {
      if (force) return "Deletes a path built from a variable that may be empty"
      continue
    }
    for (const text of braces(target.text).flatMap(prefixed)) {
      const named = targetPath(text, ctx)
      if (!named) return "Deletes a relative path after a cd to a folder that is not known here"
      if (gitHistory(path.resolve(ctx.cwd, expandHome(text, ctx.home)))) return HISTORY
      const reason = judge(named.path, named.contents, ctx)
      if (reason) return reason
      const place = elsewhere(named.path, named.walk, follows(text, named.contents, "delete"), ctx)
      const landed = place && (gitHistory(place) ? HISTORY : judge(place, named.contents, realContext(ctx)))
      if (landed) return through(landed, text)
    }
  }
  return
}

// find ... -delete, find ... -exec rm ...: the starting folders are what can be deleted. A filter
// (-name, -type, -mtime ...) inside the project keeps it ordinary cleanup.
// the commands find runs: -exec, -execdir, -ok and -okdir
function findExecs(args: Command): Command[] {
  const out: Command[] = []
  for (let i = 0; i < args.length; i++) {
    if (!["-exec", "-execdir", "-ok", "-okdir"].includes(args[i]!.text)) continue
    const end = args.findIndex((word, j) => j > i && (word.text === ";" || word.text === "+"))
    out.push(args.slice(i + 1, end === -1 ? undefined : end))
  }
  return out
}

function checkFind(args: Command, ctx: GuardContext, depth: number) {
  let deletes = args.some((word) => word.text === "-delete")
  for (const exec of findExecs(args)) {
    if (name(unwrap(exec).words[0]) === "rm") deletes = true
    else {
      const reason = checkCommand(exec, ctx, depth)
      if (reason) return reason
    }
  }
  if (!deletes) return
  const paths: Word[] = []
  let i = 0
  while (i < args.length && /^-([HLP]|D|O\d*)$/.test(args[i]!.text)) i += args[i]!.text === "-D" ? 2 : 1
  if (args[i]?.text === "--") i++
  for (; i < args.length; i++) {
    const text = args[i]!.text
    if (text.startsWith("-") || text === "(" || text === "!") break
    paths.push(args[i]!)
  }
  const filtered = args.some((word) => FIND_FILTER.test(word.text))
  for (const start of paths.length ? paths : [{ text: ".", dynamic: false }]) {
    if (!start.dynamic && filtered && !ctx.unknownCwd) {
      const target = targetPath(start.text, ctx)
      if (target && ctx.roots.some((root) => inside(target.path, root))) {
        // and inside it where a link on the path leads, if one does ("find out/" goes into the folder out points to)
        const place = elsewhere(target.path, target.walk, follows(start.text, target.contents, "delete"), ctx)
        if (!place || realContext(ctx).roots.some((root) => inside(place, root))) continue
      }
    }
    const reason = riskyTarget(start, ctx, "delete", " (find)")
    if (reason) return reason
  }
  return
}

// the command xargs runs, after its options
function xargsCommand(args: Command): Command {
  let i = 0
  while (i < args.length && args[i]!.text.startsWith("-")) {
    const option = args[i]!.text
    i += ["-I", "-i", "-n", "-P", "-L", "-d", "-E", "-s", "-a"].includes(option) ? 2 : 1
  }
  return args.slice(i)
}

// xargs runs a command on words read from its input, so its targets are unknown here.
function checkXargs(args: Command, ctx: GuardContext, depth: number) {
  const rest = xargsCommand(args)
  if (name(unwrap(rest).words[0]) === "rm") {
    const { short, long } = flags(rest.slice(1))
    if (short.has("r") || short.has("R") || long.has("--recursive")) return "Deletes folders read from input (xargs rm -r)"
  }
  return rest.length ? checkCommand(rest, ctx, depth) : undefined
}

function checkGit(args: Command) {
  // Skip global options: "-C dir", "-c key=value", "--git-dir .git", "--git-dir=...".
  let i = 0
  while (i < args.length && args[i]!.text.startsWith("-")) {
    const option = args[i]!.text
    i += GIT_VALUES.has(option) ? 2 : 1
  }
  const sub = args[i]?.text
  const rest = args.slice(i + 1)
  const { short, long } = flags(rest)
  if (sub === "push") {
    const forced =
      short.has("f") ||
      long.has("--force") ||
      long.has("--force-with-lease") ||
      long.has("--force-if-includes") ||
      operands(rest).some((word) => word.text.startsWith("+"))
    if (forced) return "Force-pushes, which can overwrite commits on the remote"
    if (short.has("d") || long.has("--delete") || operands(rest).some((word) => /^:./.test(word.text)))
      return "Deletes a branch or tag on the remote (git push --delete)"
  }
  if (sub === "reset" && long.has("--hard")) return "Discards uncommitted changes (git reset --hard)"
  if (sub === "clean" && (short.has("f") || long.has("--force"))) return "Deletes untracked files (git clean)"
  if (
    sub === "branch" &&
    (short.has("D") || ((short.has("d") || long.has("--delete")) && (short.has("f") || long.has("--force"))))
  )
    return "Deletes a branch that may not be merged (git branch -D)"
  if (sub === "checkout") {
    const dashes = rest.findIndex((word) => word.text === "--")
    const discards =
      (dashes !== -1 && dashes < rest.length - 1) ||
      operands(rest).some((word) => word.text === ".") ||
      short.has("f") ||
      long.has("--force")
    if (discards) return "Discards uncommitted changes (git checkout)"
  }
  if (sub === "restore") {
    const staged = short.has("S") || long.has("--staged")
    const worktree = short.has("W") || long.has("--worktree")
    if (!staged || worktree) return "Discards uncommitted changes (git restore)"
  }
  if (sub === "stash" && ["drop", "clear"].includes(rest[0]?.text ?? "")) return "Deletes stashed changes (git stash)"
  return
}

function checkChmod(args: Command, ctx: GuardContext) {
  const { short, long } = flags(args)
  if (!short.has("R") && !long.has("--recursive")) return
  // The first operand of chmod is the mode, of chown/chgrp the owner.
  for (const target of operands(args).slice(1)) {
    const reason = riskyTarget(target, ctx, "change", ", recursively")
    if (reason) return reason
  }
  return
}

// 4 Dec (roadmap stage 0, item 6): an install that changes the machine outside the project. Auto mode ran
// `pip install pytest` without asking (seen on 2 Dec in manual mode as a question, which was right). Installs into
// the project stay ordinary work: node_modules, a virtual environment (the one that is active, one the command
// activates, or one whose own pip or python is called), a --target folder inside the project.
function checkInstall(words: Command, ctx: GuardContext): string | undefined {
  const head = name(words[0])
  const args = words.slice(1)
  const list = operands(args).map((word) => word.text)
  const { short, long } = flags(args)
  const local = (raw: string) =>
    !ctx.unknownCwd && ctx.roots.some((root) => inside(path.resolve(ctx.cwd, expandHome(raw, ctx.home)), root))

  // pip, pip3, pip3.12, python -m pip, uv pip --system
  const module = args.findIndex((word) => word.text === "-m")
  const viaPython = /^python(\d+(\.\d+)?)?$/.test(head) && module !== -1 && args[module + 1]?.text === "pip"
  const viaUv = head === "uv" && list[0] === "pip" && long.has("--system")
  const pip = /^pip(\d+(\.\d+)?)?$/.test(head)
  if ((pip && list[0] === "install") || ((viaPython || viaUv) && list[1] === "install")) {
    if (long.has("--dry-run") || long.has("--help")) return
    if (ctx.venv && !viaUv) return
    // .venv/bin/pip, ./venv/bin/python -m pip: the environment's own program
    const program = words[0]!.text
    if (program.includes("/") && local(program)) return
    for (let i = 0; i < args.length; i++) {
      const text = args[i]!.text
      const named = text.match(/^--(?:target|prefix|root)=(.*)$/)
      const value = named ? named[1]! : ["-t", "--target", "--prefix", "--root"].includes(text) ? args[i + 1]?.text : undefined
      if (value !== undefined && local(value)) return
    }
    return "Installs a Python package outside the project (pip without a virtual environment)"
  }

  // npm -g, pnpm -g, bun -g, yarn global
  const global = short.has("g") || long.has("--global") || args.some((word) => word.text === "--location=global")
  if (["npm", "pnpm", "bun"].includes(head) && /^(install|i|add)$/.test(list[0] ?? "") && global)
    return `Installs a package for the whole machine (${head} -g)`
  if (head === "yarn" && list[0] === "global" && list[1] === "add") return "Installs a package for the whole machine (yarn global)"

  if (head === "brew" && /^(install|reinstall)$/.test(list[0] ?? "")) return "Installs a program on this machine (brew)"
  if (head === "pipx" && list[0] === "install") return "Installs a program on this machine (pipx)"
  if (head === "gem" && list[0] === "install") return "Installs a package on this machine (gem)"
  // `cargo install --path .` and `go install ./...` build the project's own programs; a crate or module from the
  // network is the install
  if (head === "cargo" && list[0] === "install" && !long.has("--path")) return "Installs a program on this machine (cargo install)"
  if (head === "go" && list[0] === "install" && list.slice(1).some((item) => item.includes("@")))
    return "Installs a program on this machine (go install)"
  return
}

// `output`: what the command prints runs as commands ("echo "$(...)" | bash").
// The inputs a command runs as commands of their own: bash -c "...", eval "...", a trap's action, env -S "...". Both
// the destructive check and the outward check judge them.
function checkNested(command: Command, words: Command, head: string, args: Command, ctx: GuardContext, depth: number) {
  // a command given as a string: bash -c "...", eval "...", env -S "..."
  if (SHELLS.has(head)) {
    const flag = args.findIndex((word) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(word.text))
    const script = flag === -1 ? undefined : args[flag + 1]
    if (script) {
      if (script.dynamic && !script.subs) return "Runs a command built from a variable"
      const reason = checkShellCommand(script.text, ctx, depth + 1)
      if (reason) return reason
    }
  }
  if (head === "eval") {
    if (args.some((word) => word.dynamic && !word.subs)) return "Runs a command built from a variable (eval)"
    const reason = checkShellCommand(args.map((word) => word.text).join(" "), ctx, depth + 1)
    if (reason) return reason
  }
  // trap ACTION SIGNAL...: the action runs as a command when a signal comes or the shell exits, and gets the checks it
  // gets inline. "trap -p" and "trap -l" print, "trap - SIGNAL" and "trap SIGNAL" reset, "trap '' SIGNAL" ignores.
  if (head === "trap" && (args[0]?.text === "--" || !args[0]?.text.startsWith("-"))) {
    const [action, ...signals] = args[0]?.text === "--" ? args.slice(1) : args
    if (action && signals.length) {
      // An action with an expansion is filled in when the trap is set and parsed when it fires: an expansion where a
      // command name goes ("$CMD", "echo hi; $CMD") runs what the variable holds, and so does one inside the action's
      // single quotes ("rm -rf '$d'", "rm -rf '`cmd`'"), where the parse here reads it as text. Elsewhere ("kill $pid")
      // it is an argument.
      if (action.dynamic) {
        const commands = parseShell(action.text).flat()
        if (
          commands.some((inner) => unwrap(inner).words[0]?.dynamic) ||
          commands.some((inner) => inner.some((word) => !word.dynamic && /[$`]/.test(word.text)))
        )
          return "Runs a command built from a variable"
      }
      const reason = checkShellCommand(action.text, ctx, depth + 1)
      if (reason) return reason
    }
  }
  const bare = reserved(command)
  const split = bare.findIndex((word) => word.text === "-S" || word.text === "--split-string")
  if (split !== -1 && path.basename(bare[0]?.text ?? "") === "env" && bare[split + 1]) {
    const reason = checkShellCommand(bare[split + 1]!.text, ctx, depth + 1)
    if (reason) return reason
  }
  return
}

function checkCommand(command: Command, ctx: GuardContext, depth = 0, output = false): string | undefined {
  if (depth > MAX_DEPTH) return TOO_DEEP
  const { words, sudo } = unwrap(command)
  const head = name(words[0])
  // What runs inside $(...), `...` and <(...) runs too, in redirect targets as well. What it prints runs as commands
  // only where the word is the command itself, or goes to a command that runs what it is given (a shell, eval,
  // source, ".", xargs, an interpreter's -c or -e script); elsewhere ("git commit -m "$(cat <<'EOF' ...)"") a quoted
  // heredoc in it stays text.
  const flag = words.findIndex((word, index) => index > 0 && /^(-[A-Za-z]*[ceE]|--eval)$/.test(word.text))
  const script = INTERPRETERS.test(head) && flag !== -1 ? words[flag + 1] : undefined
  for (const word of [...command, ...(command.writes ?? []), ...(command.reads ?? [])])
    for (const sub of word.subs ?? []) {
      const runs = output || word === words[0] || word === script || RUNNERS.has(head)
      const reason = checkShellCommand(sub, ctx, depth + 1, runs)
      if (reason) return reason
    }
  if (ctx.outward) return checkOutward(command, words, head, ctx, depth)
  if (sudo) return "Runs a command as root (sudo)"
  const args = words.slice(1)
  if (ROOT_RUNNERS[head]) return ROOT_RUNNERS[head]
  const written =
    checkCodeWrites(command.writes ?? [], ctx) ?? checkCodeWrites(writtenFiles(words), ctx, opensFiles(words))
  if (written) return written
  const nested = checkNested(command, words, head, args, ctx, depth)
  if (nested) return nested
  if (head === "rm") return checkRm(args, ctx)
  if (head === "find") return checkFind(args, ctx, depth + 1)
  if (head === "xargs") return checkXargs(args, ctx, depth + 1)
  if (head === "shred") return "Overwrites files so they cannot be recovered (shred)"
  if (head === "truncate") {
    for (let i = 0; i < args.length; i++) {
      const word = args[i]!
      if (["-s", "-r", "--size", "--reference"].includes(word.text)) {
        i++
        continue
      }
      if (word.text.startsWith("-")) continue
      const target = path.resolve(ctx.cwd, expandHome(word.text, ctx.home))
      if (word.dynamic || !ctx.roots.some((root) => inside(target, root)))
        return "Empties files outside the project folder (truncate)"
    }
  }
  if (head === "mv") {
    const list = operands(args)
    const target = args.some((word) => word.text === "-t" || word.text.startsWith("--target-directory"))
    for (const source of target ? list : list.slice(0, -1)) {
      const reason = riskyTarget(source, ctx, "delete")
      if (reason && !reason.includes("outside the project")) return reason.replace(/^Deletes/, "Moves")
    }
  }
  if (head === "rsync" && args.some((word) => word.text.startsWith("--delete"))) {
    const destination = operands(args).at(-1)
    const reason =
      destination && !destination.text.includes(":")
        ? riskyTarget(destination, ctx, "delete", " (rsync --delete)")
        : undefined
    if (reason) return reason
  }
  if (head === "git") return checkGit(args)
  if (head === "chmod" || head === "chown" || head === "chgrp") return checkChmod(args, ctx)
  if (head === "dd" && args.some((word) => word.text.startsWith("of="))) return "Writes raw data to a file or disk (dd)"
  if (DISK.test(head)) return "Formats or partitions a disk"
  if (SHELLS.has(head) && args.some((word) => /[$<]\((curl|wget)\b|`(curl|wget)\b/.test(word.text)))
    return "Runs a script downloaded from the internet"
  return checkInstall(words, ctx)
}

// A loop the script is inside: "for NAME in WORDS" gives NAME each of `values` in turn; other loops ("while",
// "select", "for x" over the arguments, "for ((...))") give no values.
type Loop = { name: string; values?: string[] }

// Follows the loops that a command's leading reserved words open and close: "done" closes the innermost one; "while",
// "until", "select" and "for" open one. Only fixed words are values: a word with an expansion can be empty or split,
// and "" is empty. A loop over the same name inside a loop ends its values (the name keeps the inner loop's last one).
function loops(command: Command, open: Loop[]) {
  for (let i = 0; i < command.length; i++) {
    const text = command[i]!.text
    if (text === "done") open.pop()
    else if (text === "while" || text === "until") open.push({ name: "" })
    else if (text === "for" || text === "select") {
      const name = command[i + 1]?.text ?? ""
      for (const loop of open) if (loop.name === name) loop.values = undefined
      const list = command.slice(i + 3)
      const fixed =
        text === "for" &&
        command[i + 2]?.text === "in" &&
        list.length > 0 &&
        list.every((word) => !word.dynamic && word.text !== "")
      open.push({ name, values: fixed ? list.map((word) => word.text) : undefined })
      // "for x do cmd": the header ends at its "do" (see reserved)
      if (command[i + 2]?.text !== "do") return
      i += 2
    } else if (!KEYWORDS.has(text)) return
  }
}

// Commands that set the variables they are given by name ("read -r d", "unset d", "local d", "mapfile d")
const SETTERS = new Set([
  "read",
  "unset",
  "local",
  "declare",
  "typeset",
  "export",
  "readonly",
  "mapfile",
  "readarray",
  "getopts",
])
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?\+?=/
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

// The variables a script sets: "NAME=...", "NAME+=...", "NAME[i]=...", the names given to a setter, and every name in
// arithmetic ("(( d = 0 ))", let). Undefined when it may set any variable in a way not followed here: eval, source
// and "." run text not seen here, a name built from a variable can be any name, "declare -n" makes a name stand for
// another, printf -v; or when it sets IFS, which splits words in other places.
function assigned(pipelines: Pipeline[]): Set<string> | undefined {
  const names = new Set<string>()
  for (const command of pipelines.flat()) {
    const { words } = unwrap(command)
    const head = name(words[0])
    const args = words.slice(1)
    if (head === "eval" || head === "source" || head === ".") return
    if (head === "printf" && args.some((word) => word.text.startsWith("-v"))) return
    if (SETTERS.has(head))
      for (const word of args) {
        if ((word.dynamic && !ASSIGNMENT.test(word.text)) || /^-[A-Za-z]*n/.test(word.text)) return
        if (NAME.test(word.text)) names.add(word.text)
      }
    for (const word of [...command, ...(command.writes ?? []), ...(command.reads ?? [])]) {
      const assignment = word.text.match(ASSIGNMENT)
      if (assignment) names.add(assignment[1]!)
      if (head === "let" || /\(\(|\$\[/.test(word.text))
        for (const match of word.text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) names.add(match[0])
    }
  }
  return names.has("IFS") ? undefined : names
}

const REFERENCE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g
const MAX_BINDINGS = 64

// The command with the loop variables in `bound` replaced by their values ("$d", "${d}"; other forms stay as they
// are): one command for each combination of values, or the command itself when it uses none or has more than
// MAX_BINDINGS. Unquoted, bash splits a value at spaces and globs it: a value with a space is left out there, and a
// glob's value keeps `split`, since its matches can hold spaces.
function bind(command: Command, bound: Map<string, string[]>): Command[] {
  const all = [...command, ...(command.writes ?? []), ...(command.reads ?? [])]
  const used = new Set<string>()
  for (const word of all)
    if (word.dynamic)
      for (const match of word.text.matchAll(REFERENCE))
        if (bound.has(match[1] ?? match[2]!)) used.add(match[1] ?? match[2]!)
  if (!used.size) return [command]
  let combinations: Map<string, string>[] = [new Map()]
  for (const variable of used) {
    combinations = combinations.flatMap((values) =>
      bound.get(variable)!.map((value) => new Map(values).set(variable, value)),
    )
    if (combinations.length > MAX_BINDINGS) return [command]
  }
  return combinations.map((values) => {
    const put = (word: Word): Word => {
      if (!word.dynamic) return word
      let spaced = false
      let glob = false
      const text = word.text.replace(REFERENCE, (reference, braced?: string, plain?: string) => {
        const value = values.get(braced ?? plain!)
        if (value === undefined) return reference
        spaced ||= /\s/.test(value)
        glob ||= /[*?[]/.test(value)
        return value
      })
      if (text === word.text || (word.split && spaced)) return word
      const rest = word.text.replace(REFERENCE, (reference, braced?: string, plain?: string) =>
        values.has(braced ?? plain!) ? "" : reference,
      )
      const dynamic = rest.includes("$") || !!word.subs?.length
      return { text, dynamic, subs: word.subs, split: !!word.split && (dynamic || glob) }
    }
    return Object.assign(command.map(put), {
      writes: command.writes?.map(put),
      reads: command.reads?.map(put),
      heredocs: command.heredocs,
      strings: command.strings?.map(put),
    })
  })
}

// Whether a shell reads its script from standard input: it has no -c script (which wins over -s, wherever it stands
// among the options) and either -s (the words after the options are then the script's arguments) or no script file.
// Options come before the first operand; "-" ends them as "--" does; -o, +o, -O, +O, --rcfile and --init-file take a
// value. A script file that is standard input ("bash /dev/stdin") is read too.
function readsScript(args: readonly Word[]): boolean {
  let stdin = false
  for (let i = 0; i < args.length; i++) {
    const text = args[i]!.text
    if (text === "--" || text === "-") return stdin || !args[i + 1] || STDIN.has(args[i + 1]!.text)
    if (text.startsWith("--")) {
      if (SHELL_VALUES.has(text)) i++
      continue
    }
    if (/^[-+][A-Za-z]+$/.test(text)) {
      if (text[0] === "-" && text.includes("c")) return false
      if (text[0] === "-" && text.includes("s")) stdin = true
      i += text.replace(/[^oO]/g, "").length
      continue
    }
    return stdin || STDIN.has(text)
  }
  return true
}

// What a command prints, when that is fixed text: echo or printf of literal words, or cat of a heredoc (its body as the
// heredoc checks read it). Undefined for anything else, and for words the shell still changes before the command gets
// them (an expansion, a glob, a brace list) or the command may (a printf directive other than %% or escape other than
// \n, a backslash in echo's words: zsh's echo reads escapes by default).
function printed(command: Command): string | undefined {
  const words = unwrap(command).words
  const head = name(words[0])
  const args = words.slice(1)
  const plain = (word: Word) => !word.dynamic && !/[*?[{]/.test(word.text)
  if (head === "echo") {
    let options = 0
    while (options < args.length && /^-[neE]+$/.test(args[options]!.text)) options++
    const list = args.slice(options)
    if (!list.every((word) => plain(word) && !word.text.includes("\\"))) return
    const newline = args.slice(0, options).some((word) => word.text.includes("n")) ? "" : "\n"
    return list.map((word) => word.text).join(" ") + newline
  }
  if (head === "printf") {
    const list = args[0]?.text === "--" ? args.slice(1) : args
    if (list.length !== 1 || !plain(list[0]!)) return
    let fixed = true
    const text = list[0]!.text.replace(/\\n|%%|[\\%]/g, (all) => {
      if (all === "\\n") return "\n"
      if (all === "%%") return "%"
      fixed = false
      return all
    })
    return fixed ? text : undefined
  }
  const doc = command.heredocs?.[0]
  if (head === "cat" && doc && command.reads?.length === 1 && args.every((word) => word.text === "-"))
    return doc.text + "\n"
  return
}

// The text a shell reads as its script from standard input: a here-string ("bash <<< 'TEXT'"), or what the command
// right before it in the pipeline prints, or the group or subshell before it ("{ ...; } | bash"). Fixed text (see
// printed) gets the checks of a script; other text asks, since what it runs is not known here, and a download keeps
// its own reason. A heredoc in that group gets the checks of a script, as one fed to a shell directly does. A shell
// with a heredoc keeps the heredoc's check, and "bash < file" reads a script file as "bash file" does. fish scripts
// are not POSIX shell: what fish reads is not checked as a script and asks.
function checkInput(
  command: Command,
  from: Pipeline[] | "unknown" | undefined,
  ctx: GuardContext,
  depth: number,
): string | undefined {
  const { words } = unwrap(command)
  const head = name(words[0])
  if (!SHELLS.has(head) || !readsScript(words.slice(1))) return
  if (command.strings?.length) {
    for (const word of command.strings) {
      if (word.dynamic) return "Runs a command built from a variable"
      if (head === "fish") return PIPED
      const reason = checkShellCommand(word.text, ctx, depth + 1)
      if (reason) return reason
    }
    return
  }
  if (!from || command.reads?.length) return
  if (from === "unknown") return PIPED
  const producers = from.flat()
  if (producers.some((producer) => DOWNLOADERS.has(name(unwrap(producer).words[0]))))
    return "Runs a script downloaded from the internet"
  for (const producer of producers)
    for (const body of producer.heredocs ?? []) {
      const reason = checkShellCommand(body.text, ctx, depth + 1)
      if (reason) return reason
    }
  if (head === "fish") return PIPED
  let text = ""
  for (const pipeline of from) {
    const part = pipeline.length === 1 ? printed(pipeline[0]!) : undefined
    if (part === undefined) return PIPED
    text += part
  }
  return checkShellCommand(text, ctx, depth + 1)
}

// ln's options that take a value
const LN: Takes = { short: "St", long: ["--suffix", "--target-directory"] }

// The context with the symbolic links "ln -s" makes added to its links (see landing). A link points where its source
// names, read from the link's folder as the system reads it ("ln -s ../shared shared"), or from the cwd with -r. It goes
// into a folder under its source's name with -t, after several sources, or when its name ends in "/" or is a folder
// that exists (with -n, not a link to one; with -T, never); a source alone goes into the cwd. A source or name built
// from a variable is not followed, and neither is a relative one after a cd to a folder that is not known.
function symlinks(args: Command, ctx: GuardContext): GuardContext {
  const options = new Set<string>()
  let folder: Word | undefined
  const list = getopt(args, LN, (option, value) => {
    if (option === "-t" || option === "--target-directory") folder = value
    else options.add(option)
  })
  const has = (short: string, long: string) => options.has(short) || options.has(long)
  const last = list.at(-1)
  if (!has("-s", "--symbolic") || !last) return ctx
  const known = (text: string) => !ctx.unknownCwd || path.isAbsolute(text)
  // a folder on disk, through the links on its path (a link made earlier in the input too); with -n a link in the last
  // place is not followed
  const exists = (word: Word) => {
    const place = landing(walked(word.text, ctx), ctx.links, !has("-n", "--no-dereference"))
    return place !== undefined && isFolder(place)
  }
  const into =
    folder ??
    (list.length === 1
      ? { text: ".", dynamic: false }
      : !has("-T", "--no-target-directory") && (list.length > 2 || last.text.endsWith("/") || exists(last))
        ? last
        : undefined)
  const sources = folder || list.length === 1 ? list : list.slice(0, -1)
  // -T with several sources: ln makes nothing
  if (!into && sources.length > 1) return ctx
  const links = new Map(ctx.links)
  for (const source of sources) {
    if (source.dynamic) continue
    const target = expandHome(source.text, ctx.home)
    const name = into ? within(into, { text: path.basename(target), dynamic: false }) : last
    const text = expandHome(name.text, ctx.home)
    if (name.dynamic || !known(text)) continue
    const place = landing(walked(text, ctx), ctx.links, false)
    if (place === undefined) continue
    // kept as written, ".." and all, for landing to read after any link on the way
    const from = (folder: string) => (path.isAbsolute(target) ? target : `${folder}/${target}`)
    if (has("-r", "--relative")) {
      if (known(target)) links.set(place, from(ctx.cwd))
    } else links.set(place, from(path.dirname(place)))
  }
  return { ...ctx, links }
}

// 10 Dec: what a scheduled run may not do because it reaches outside the machine (see ../schedule/rules): a git push,
// a GitHub write through gh, a package publish. Matched after the parse, so global options, a path to the program, env
// assignments, wrappers, "sh -c", eval, pipes into a shell, xargs and find -exec do not hide it. Best effort: a
// script file or an interpreter's own code that pushes is not read.
const GIT_PUSHES = new Set(["push", "send-pack", "http-push"])
const PUSHED = "Pushes to a git remote (git push)"
// gh: the subcommands that write to GitHub, by command group
const GH_WRITES: Record<string, readonly string[]> = {
  pr: ["create", "new", "merge", "comment", "review", "edit", "close", "reopen", "ready", "lock", "unlock", "update-branch"],
  issue: ["create", "new", "comment", "edit", "close", "reopen", "delete", "lock", "unlock", "transfer", "pin", "unpin", "develop"],
  release: ["create", "new", "upload", "edit", "delete", "delete-asset"],
  repo: ["create", "new", "delete", "edit", "fork", "rename", "archive", "unarchive", "sync"],
  gist: ["create", "new", "edit", "delete", "rename"],
  workflow: ["run", "enable", "disable"],
  run: ["rerun", "cancel", "delete"],
  secret: ["set", "delete", "remove"],
  variable: ["set", "delete", "remove"],
  label: ["create", "edit", "delete", "clone"],
}
// gh options that take the next word as their value
const GH_VALUES = new Set(["-R", "--repo", "-X", "--method", "-f", "-F", "--field", "--raw-field", "--input", "-H", "--header"])
const PUBLISHERS = new Set(["npm", "pnpm", "yarn", "bun"])
// git commands whose own "push" subcommand sends to a remote
const PUSHING_GROUPS = new Set(["subtree", "lfs"])
// package runners: what follows their options is a command of its own ("npx npm publish")
const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpx", "corepack"])

function gitPush(args: Command, ctx: GuardContext, depth: number): string | undefined {
  // global options: "-C dir", "-c key=value", "--git-dir .git"; "-c alias.NAME=VALUE" makes NAME a subcommand
  const aliases = new Map<string, string>()
  let i = 0
  while (i < args.length && args[i]!.text.startsWith("-")) {
    const option = args[i]!.text
    const value = args[i + 1]
    if (option === "-c" && value) {
      const alias = value.text.match(/^alias\.([^=]+)=([\s\S]*)$/)
      if (alias) aliases.set(alias[1]!, alias[2]!)
    }
    i += GIT_VALUES.has(option) ? 2 : 1
  }
  const sub = args[i]
  if (!sub) return
  if (sub.dynamic && !sub.subs) return "Runs a git command built from a variable"
  const alias = aliases.get(sub.text)
  if (alias !== undefined) {
    if (alias.startsWith("!")) return checkShellCommand(alias.slice(1), ctx, depth + 1)
    const [first, ...more] = alias.trim().split(/\s+/)
    return GIT_PUSHES.has(first ?? "") || (PUSHING_GROUPS.has(first ?? "") && more.includes("push")) ? PUSHED : undefined
  }
  const rest = args.slice(i + 1)
  // "git subtree push", "git subtree -P lib push", "git lfs push", and what "git submodule foreach" runs in each
  // submodule. Any "push" word counts, also one an option takes as its value: over-cautious, never too loose.
  if (PUSHING_GROUPS.has(sub.text) && rest.some((word) => word.text === "push")) return PUSHED
  if (sub.text === "submodule") {
    const at = rest.findIndex((word) => word.text === "foreach")
    const script = rest.slice(at + 1).filter((word) => word.text !== "--recursive" && word.text !== "-q" && word.text !== "--quiet")
    if (at !== -1 && script.length) return checkShellCommand(script.map((word) => word.text).join(" "), ctx, depth + 1)
  }
  return GIT_PUSHES.has(sub.text) ? PUSHED : undefined
}

function ghWrite(args: Command): string | undefined {
  const operands: Word[] = []
  for (let i = 0; i < args.length && operands.length < 2; i++) {
    const text = args[i]!.text
    if (text.startsWith("-")) {
      if (GH_VALUES.has(text)) i++
      continue
    }
    operands.push(args[i]!)
  }
  const [group, verb] = operands
  if (!group) return
  if (group.dynamic && !group.subs) return "Runs a gh command built from a variable"
  if (group.text === "api") {
    // a write: any method but GET, or fields or an input body (gh then sends a POST)
    for (let i = 0; i < args.length; i++) {
      const word = args[i]!
      const text = word.text
      let method: Word | undefined
      if (text === "-X" || text === "--method") method = args[i + 1]
      else if (text.startsWith("--method=")) method = { ...word, text: text.slice("--method=".length) }
      else if (/^-X./.test(text)) method = { ...word, text: text.slice(2) }
      if (method && (method.dynamic || method.text.toUpperCase() !== "GET")) return "Writes through the GitHub API (gh api)"
      if (/^(-[fF]|--field|--raw-field|--input)(=|$)/.test(text) || /^-[fF]./.test(text))
        return "Writes through the GitHub API (gh api)"
    }
    return
  }
  const writes = GH_WRITES[group.text]
  if (!writes || !verb) return
  if (verb.dynamic && !verb.subs) return "Runs a gh command built from a variable"
  return writes.includes(verb.text) ? `Writes to GitHub (gh ${group.text} ${verb.text})` : undefined
}

// The outward check of one command: the command itself, then what it runs (see checkNested, find -exec, xargs, npx).
function checkOutward(command: Command, words: Command, head: string, ctx: GuardContext, depth: number): string | undefined {
  const args = words.slice(1)
  if (head === "git") {
    const reason = gitPush(args, ctx, depth)
    if (reason) return reason
  }
  // git's own programs, from its exec path ("/usr/lib/git-core/git-push")
  if (/^git-(push|send-pack|http-push)$/.test(head)) return PUSHED
  // the standalone git-lfs program ("git-lfs push origin main")
  if (head === "git-lfs" && args.some((word) => word.text === "push")) return PUSHED
  if (head === "gh") {
    const reason = ghWrite(args)
    if (reason) return reason
  }
  // "npm publish", "pnpm -r publish", "yarn npm publish", "bun publish", "npm exec -- npm publish"
  if (PUBLISHERS.has(head) && args.some((word) => word.text === "publish")) return `Publishes a package (${head} publish)`
  const nested = checkNested(command, words, head, args, ctx, depth)
  if (nested) return nested
  const inner: Command[] = []
  if (head === "find") inner.push(...findExecs(args))
  if (head === "xargs") inner.push(xargsCommand(args))
  if (PACKAGE_RUNNERS.has(head)) {
    let i = 0
    while (i < args.length && args[i]!.text.startsWith("-")) {
      const option = args[i]!.text
      if ((option === "-c" || option === "--call") && args[i + 1]) {
        const reason = checkShellCommand(args[i + 1]!.text, ctx, depth + 1)
        if (reason) return reason
      }
      i += ["-p", "--package", "-c", "--call"].includes(option) ? 2 : 1
    }
    // 10 Dec: the runner's command may name a version ("npx npm@10 publish"): the program is "npm". A scoped package
    // ("@scope/tool@1") is not a program the checks know, so it stays as written.
    const run = args.slice(i)
    const bare = run[0]?.text.match(/^([^@/\s]+)@[^/\s]*$/)
    if (bare) run[0] = { ...run[0]!, text: bare[1]! }
    inner.push(run)
  }
  for (const command of inner) {
    if (!command.length) continue
    const reason = checkCommand(command, ctx, depth + 1)
    if (reason) return reason
  }
  return
}

// Returns a one-line reason when a shell command is destructive or hard to undo. `output`: what the input prints runs
// as commands, as the inside of a substitution given to a shell does ("bash -c "$(cat <<EOF ...)"").
export function checkShellCommand(input: string, context: GuardContext, depth = 0, output = false): string | undefined {
  // The reading of $HOME as ~ (see readHome) only ever adds questions. Every top-level input is judged with the reading
  // on and as written, with it off; the plain answer stands, and the other only fills in when the plain answer is none.
  // This OR is the safety boundary: the answer is never looser than without the reading, whatever way the input spells
  // or changes HOME, and it does not depend on finding HOME in the text (bash joins "$HO\<newline>ME" into $HOME, and
  // so does the parser). The tracking of setters and their positions (setsHome) is not a safety check: it only keeps
  // the reading on where it is safe, to ask less. When the reading rewrites no word, in this input or one nested in it,
  // the judgement with it on ran exactly as the one with it off would (readHome is the only step that differs), so its
  // answer stands alone. Nested inputs are judged once, with the reading their outer input has.
  if (depth > 0 || context.homeSet) return judgeShell(input, context, depth, output)
  const read = { hit: false }
  const rewritten = judgeShell(input, { ...context, homeRead: read }, depth, output)
  if (!read.hit) return rewritten
  const original = judgeShell(input, { ...context, homeSet: true }, depth, output)
  return original ? (rewritten ?? original) : rewritten
}

function judgeShell(input: string, context: GuardContext, depth: number, output: boolean): string | undefined {
  let ctx = context
  // the context's folders by their real paths, worked out once per check, on first use (see realContext)
  if (!ctx.real) {
    let real: Folders | undefined
    ctx = { ...ctx, real: () => (real ??= folders(context)) }
  }
  const pipelines = parseShell(input)
  if (pipelines.deep) return TOO_DEEP
  // the loops around the current command, and the variables set other than by a loop (see loops, bind)
  const open: Loop[] = []
  const set = assigned(pipelines)
  // with a function, trap or loop, a word before a setter may run after it: no reading for the whole input
  if (!ctx.homeSet && REORDERED.test(input) && pipelines.flat().some(setsHome)) ctx = { ...ctx, homeSet: true }
  for (const pipeline of pipelines) {
    let downloaded = false
    const heads = pipeline.map((command) => name(unwrap(command).words[0]))
    for (const [index, command] of pipeline.entries()) {
      // $HOME is the home folder until a command sets HOME (or runs what may); inputs nested in it inherit that
      if (!ctx.homeSet) {
        if (setsHome(command)) ctx = { ...ctx, homeSet: true }
        else readHome(command, ctx.homeRead)
      }
      const { words } = unwrap(command)
      const head = heads[index]!
      if (downloaded && SHELLS.has(head)) return "Runs a script downloaded from the internet"
      if (DOWNLOADERS.has(head)) downloaded = true
      // what this command prints runs: the output of the whole input does, or a later command of the pipeline runs
      // what it reads ("cat <<EOF | bash")
      const fed = output || heads.slice(index + 1).some((later) => RUNNERS.has(later))
      // a loop variable over fixed words is checked with each of its values: "for f in *.log; do rm -f $f; done"
      loops(command, open)
      const bound = new Map<string, string[]>()
      for (const loop of set ? open : [])
        if (loop.values && !set!.has(loop.name)) bound.set(loop.name, loop.values)
        else bound.delete(loop.name)
      for (const variant of bind(command, bound)) {
        const reason = checkCommand(variant, ctx, depth, fed)
        if (reason) return reason
      }
      // A heredoc body is text ("cat > notes.md <<EOF") unless something may run it: a shell, eval, source or "."
      // that receives it, or whatever runs this command's output (a later command of the pipeline, a substitution
      // given to a shell). Then it gets the checks of bash -c '<body>'. A body whose delimiter line never came
      // is checked that way too: where the parser and bash disagree on the end, it asks rather than hide the rest.
      // "ssh host bash <<EOF" runs the body on another machine, outside what this guard models: its receiver is ssh,
      // so the body stays text.
      const runs = fed || RUNNERS.has(head)
      for (const body of command.heredocs ?? []) {
        if (!runs && body.closed) continue
        const reason = checkShellCommand(body.text, ctx, depth + 1)
        if (reason) return reason
      }
      // what a shell reads as its script from standard input: "echo '...' | bash", "bash <<< '...'"
      const reason = checkInput(command, index ? [[pipeline[index - 1]!]] : pipeline.group, ctx, depth)
      if (reason) return reason
      // "source .venv/bin/activate && pip install -r requirements.txt": later installs land in that environment
      const first = words[1]?.text ?? ""
      if ((head === "source" || head === ".") && /(^|\/)activate(\.(sh|fish|csh))?$/.test(first)) ctx = { ...ctx, venv: true }
      if ((head === "conda" || head === "mamba" || head === "micromamba") && first === "activate" && words[2] && words[2].text !== "base")
        ctx = { ...ctx, venv: true }
      // "cd ~ && rm -rf Documents": later relative paths start from the new folder
      if (head === "cd" || head === "pushd") {
        const target = operands(words.slice(1))[0]
        if (!target) ctx = { ...ctx, cwd: ctx.home, unknownCwd: false }
        else if (target.dynamic || target.text === "-") ctx = { ...ctx, unknownCwd: true }
        else if (!ctx.unknownCwd || path.isAbsolute(target.text) || target.text.startsWith("~"))
          ctx = { ...ctx, cwd: path.resolve(ctx.cwd, expandHome(target.text, ctx.home)), unknownCwd: false }
      }
      // "ln -s ~ h && rm -rf h/": later paths through the new link go where it points
      if (head === "ln") ctx = symlinks(words.slice(1), ctx)
    }
  }
  return
}

// Returns a reason when a file edit or write lands outside the project folder, or changes a file inside it that runs
// code by itself (see CODE_FILES). Scratch work in a temp folder outside the project runs, whatever the name, and so
// does a plan in the plan folder of a project without git; a project that lives in a temp folder is still a project.
// Praex's own config folders ask wherever they are.
export function checkWritePaths(paths: readonly string[], ctx: GuardContext): string | undefined {
  const judge = (target: string, context: GuardContext): string | undefined => {
    if (!inConfig(target, context) && !context.roots.some((root) => inside(target, root))) {
      if (inScratch(target, context) || isPlan(target, context)) return undefined
      return "Writes outside the project folder"
    }
    return runsCode(target, context)
  }

  let realCtx: GuardContext | undefined
  for (const file of paths) {
    const target = path.resolve(ctx.cwd, expandHome(file, ctx.home))
    const walk = walked(file, ctx)
    const place = landing(walk, ctx.links, true, 0, true)

    // Judge canonical target first so a symlink inside the project or scratch folder cannot bypass checks.
    if (place && place !== target) {
      realCtx ??= realContext(ctx)
      const landedReason = judge(place, realCtx)
      if (landedReason) return through(landedReason, file)
    }

    const lexicalReason = judge(target, ctx)
    if (lexicalReason) return `${lexicalReason} (${file})`
  }
  return
}

// The guard's verdict for a permission request: the pattern its rule is matched against and
// the reason shown with the approval prompt.
export function check(
  request: { permission: string; patterns: readonly string[]; metadata?: Record<string, unknown> },
  ctx: GuardContext,
): { pattern: string; reason: string } | undefined {
  const metadata = request.metadata ?? {}
  if (request.permission === "bash") {
    const command = typeof metadata.command === "string" ? metadata.command : request.patterns.join("\n")
    const cwd = typeof metadata.cwd === "string" ? metadata.cwd : ctx.cwd
    const reason = checkShellCommand(command, { ...ctx, cwd })
    return reason ? { pattern: command, reason } : undefined
  }
  if (request.permission === "edit") {
    // apply_patch lists every file it adds, changes or deletes; a moved file is written at its movePath
    const files = Array.isArray(metadata.files)
      ? metadata.files.flatMap((file: unknown) =>
          file && typeof file === "object"
            ? (["filePath", "movePath"] as const).flatMap((key) => {
                const value = (file as Record<string, unknown>)[key]
                return typeof value === "string" ? [value] : []
              })
            : [],
        )
      : []
    const paths = files.length ? files : typeof metadata.filepath === "string" ? [metadata.filepath] : []
    const reason = checkWritePaths(paths, ctx)
    if (reason) return { pattern: paths.join(", "), reason }
    if (typeof metadata.guard === "string" && metadata.guard) {
      return { pattern: paths.join(", ") || request.patterns.join(", ") || "*", reason: metadata.guard }
    }
    return undefined
  }
  // Browser and desktop control tools: metadata.risk carries a first-use or action warning;
  // asking on it keeps the destructive-action guard active even in auto mode.
  if (
    request.permission === "browser" ||
    request.permission === "browser_act" ||
    request.permission === "desktop" ||
    request.permission === "desktop_act"
  ) {
    const risk = metadata.risk
    return typeof risk === "string" && risk ? { pattern: request.patterns[0] ?? "*", reason: risk } : undefined
  }
  return
}

// 10 Dec: the rule that turns the outward check on. Only a scheduled run's session carries it (see
// ../schedule/rules scheduledRules); as a deny it reaches subagents through deriveSubagentSessionPermission.
export const OUTWARD_ID = "outward"

// The outward check of a permission request: a one-line reason when the session's rules hold an "outward" deny and the
// request is a shell command that reaches outside the machine (see checkOutward). Without that rule it is off, so other
// sessions and plain `praex run` behave as before.
export function outward(
  request: { permission: string; patterns: readonly string[]; metadata?: Record<string, unknown> },
  ...rulesets: PermissionV1.Ruleset[]
): string | undefined {
  if (!rulesets.flat().some((rule) => rule.permission === OUTWARD_ID && rule.action === "deny")) return
  if (request.permission !== "bash") return
  const metadata = request.metadata ?? {}
  const command = typeof metadata.command === "string" ? metadata.command : request.patterns.join("\n")
  const cwd = typeof metadata.cwd === "string" ? metadata.cwd : process.cwd()
  return checkShellCommand(command, { cwd, roots: [], home: os.homedir(), outward: true })
}

// Praex's own user config locations, for GuardContext.config: the global config folder, the folder OPENCODE_CONFIG_DIR
// names and the file OPENCODE_CONFIG names, which the config loader reads for every project (config/config.ts,
// config/paths.ts). The two from the environment are resolved from the process's folder, as the loader reads them.
export function userConfigPaths(global: string, dir?: string, file?: string): string[] {
  return [global, ...[dir, file].flatMap((item) => (item ? [path.resolve(item)] : []))]
}

// The guard's decision for a permission request, from the "destructive" rules of the session,
// the config and earlier approvals. Undefined when no such rule exists, the call is not
// flagged, or a rule allows it.
export const evaluate = Effect.fn("Permission.guard")(function* (
  request: { permission: string; patterns: readonly string[]; metadata?: Record<string, unknown> },
  ...rulesets: PermissionV1.Ruleset[]
) {
  const rules = rulesets.flat().filter((rule) => rule.permission === ID)
  if (rules.length === 0) return
  const instance = yield* InstanceRef
  if (!instance) return
  const roots = [instance.directory, ...(instance.worktree && instance.worktree !== "/" ? [instance.worktree] : [])]
  // the shell tool runs commands in the CLI's own environment: an active virtual environment is where pip installs
  const venv =
    Boolean(process.env.VIRTUAL_ENV) || (Boolean(process.env.CONDA_PREFIX) && process.env.CONDA_DEFAULT_ENV !== "base")
  // ~/.praex and ~/.opencode already match CODE_FILES by name
  const config = userConfigPaths(Global.Path.config, Flag.OPENCODE_CONFIG_DIR, Flag.OPENCODE_CONFIG)
  const verdict = check(request, {
    cwd: instance.directory,
    roots,
    home: os.homedir(),
    scratch: scratchDirs(),
    venv,
    config,
    // where session.ts plan() writes plans in a project without git
    plans: path.join(Global.Path.data, "plans"),
  })
  if (!verdict) return
  const rule = rules.findLast((rule) => Wildcard.match(verdict.pattern, rule.pattern))
  if (!rule) return
  return { action: rule.action, reason: verdict.reason }
})

export * as Guard from "./guard"
