import type { Part } from "@opencode-ai/sdk/v2"
import { fileLabels, lastLine, short, toolDenied } from "./tool-text"

// Shared by the terminal (packages/tui re-exports it from src/util/receipt.ts) and the desktop timeline.
//
// The run receipt under a finished turn that used tools: what it changed, what it ran, what
// it could not run and what it installed. Worked out from the turn's tool calls, never written
// by the model, so it holds even when the reply leaves something out.
//
//   Changed: calc.py (+2 -0)
//   Ran: python3 test_calc.py
//   Could not run: python3 -m pytest -q (not found)
//   Installed: nothing
//
// A line with nothing to say is left out. "Installed" only appears when the turn tried to
// install something or the user asked for it.

export type ReceiptLine = { label: "Changed" | "Ran" | "Could not run" | "Installed"; text: string }

// How many entries a line lists before "and N more".
const LISTED = 4

const INSTALL =
  /(?:^|[\s;&|(])(?:(?:python[\d.]*\s+-m\s+)?pip[\d.]*|uv(?:\s+pip)?|pipx|npm|pnpm|yarn|bun|apt|apt-get|dnf|yum|brew|cargo|gem|go|conda)\s+(?:install|add|i)\b([^|;&>]*)/
// The program or module is not there, so the command never ran.
const NOT_FOUND = /command not found|No module named |is not recognized as/

// 4 Dec: commands that only look around (ls, cat, grep, git status ...) are left out of "Ran". The line is for
// what the turn ran to build or check something; "Ran: ls -la · python3 test_calc.py" buried the one command
// that mattered, and a grep with no match (exit 1) read as "(failed)". A command counts as looking only when
// every part of it starts with one of these programs and nothing is written to a file. When in doubt it is listed.
const LOOK = new Set(
  "ls cat head tail less more grep egrep fgrep rg wc pwd echo printf which whereis type file stat tree du df cd true test [ sort uniq cut tr nl jq basename dirname realpath readlink date whoami id uname printenv".split(
    " ",
  ),
)
const LOOK_GIT = new Set(["status", "log", "diff", "show", "blame", "ls-files", "rev-parse", "describe"])
const FIND_WRITES = /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/

export function looksOnly(command: string) {
  const line = command.replace(/\d*>>?\s*\/dev\/null|\d*>&\d/g, " ")
  if (/[>`]|\$\(|<\(/.test(line)) return false
  const segments = line
    .split(/&&|\|\||[|;&\n]/)
    .map((segment) => segment.trim())
    .filter(Boolean)
  if (!segments.length) return false
  return segments.every((segment) => {
    const words = segment.split(/\s+/).filter((word) => word && !/^\w+=/.test(word))
    const [name, sub] = words
    if (!name) return false
    if (name === "git") return LOOK_GIT.has(sub ?? "") && !words.some((word) => /^--output(=|$)/.test(word))
    if (name === "find") return !words.some((word) => FIND_WRITES.test(word))
    // sed only prints with -n; without it, or with -i, it is listed
    if (name === "sed") return words.includes("-n") && !words.some((word) => /^(-i|--in-place)/.test(word))
    if ((name === "sort" || name === "tree") && words.some((word) => /^(-o|--output)/.test(word))) return false
    return LOOK.has(name)
  })
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function listed(entries: readonly string[], separator: string) {
  const unique = [...new Set(entries)]
  const shown = unique.slice(0, LISTED).join(separator)
  return unique.length > LISTED ? `${shown} and ${unique.length - LISTED} more` : shown
}

type Change = { additions: number; deletions: number; counted: boolean; note?: string }

// What became of one shell call, by the receipt's rule: a command that ran and failed did run; one whose program
// is missing, that was turned down, or that did not finish did not. Shared with the folded "ran N commands" count.
export type CommandOutcome = "ran" | "failed" | "not found" | "not allowed" | "did not finish"
export function commandOutcome(state: {
  status: string
  error?: string
  metadata?: Record<string, unknown>
}): CommandOutcome {
  if (state.status === "error") return toolDenied(state.error, state.metadata) ? "not allowed" : "did not finish"
  const metadata = (state.metadata ?? {}) as Record<string, unknown>
  const exit = number(metadata.exit) ?? 0
  if (exit === 0) return "ran"
  if (exit === 127 || NOT_FOUND.test(lastLine(metadata.output) ?? "")) return "not found"
  return "failed"
}

export function runReceipt(parts: readonly Part[], asked = ""): ReceiptLine[] {
  const changes = new Map<string, Change>()
  const change = (file: string) => {
    const entry = changes.get(file) ?? { additions: 0, deletions: 0, counted: false }
    changes.set(file, entry)
    return entry
  }
  const ran: string[] = []
  const blocked: string[] = []
  const installed: string[] = []
  let installTried = false
  let used = false

  for (const part of parts) {
    if (part.type !== "tool") continue
    const state = part.state
    if (state.status !== "completed" && state.status !== "error") continue
    used = true
    const input = (state.input ?? {}) as Record<string, unknown>
    const metadata = (state.metadata ?? {}) as Record<string, unknown>

    if (part.tool === "bash") {
      const command = text(input.command)
      if (!command) continue
      const label = short(command, 60)
      const install = INSTALL.exec(command)
      if (install) installTried = true
      const outcome = commandOutcome(state)
      if (outcome === "not allowed" || outcome === "did not finish" || outcome === "not found") {
        blocked.push(`${label} (${outcome})`)
        continue
      }
      if (outcome === "failed") {
        if (!looksOnly(command)) ran.push(`${label} (failed)`)
        continue
      }
      if (!install) {
        if (!looksOnly(command)) ran.push(label)
        continue
      }
      // What was asked for, without flags or the "2" of a trailing "2>&1".
      const names = install[1]!
        .replace(/\s\d$/, "")
        .split(/\s+/)
        .filter((word) => word && !word.startsWith("-"))
      installed.push(names.length ? names.join(", ") : label)
      continue
    }

    if (state.status !== "completed") continue
    if (part.tool === "edit" || part.tool === "multiedit") {
      const file = text(input.filePath)
      if (!file) continue
      const diff = metadata.filediff as Record<string, unknown> | undefined
      const entry = change(file)
      if (number(diff?.additions) === undefined) continue
      entry.counted = true
      entry.additions += number(diff?.additions) ?? 0
      entry.deletions += number(diff?.deletions) ?? 0
      continue
    }
    if (part.tool === "write") {
      const file = text(input.filePath)
      if (file) change(file).note ??= metadata.exists === false ? "new file" : "rewritten"
      continue
    }
    if (part.tool === "apply_patch") {
      for (const item of Array.isArray(metadata.files) ? metadata.files : []) {
        const file = item as Record<string, unknown> | null
        const target = text(file?.movePath) ?? text(file?.filePath)
        if (!target) continue
        const entry = change(target)
        if (file?.type === "add") entry.note ??= "new file"
        else if (file?.type === "delete") entry.note = "deleted"
        else {
          entry.counted = true
          entry.additions += number(file?.additions) ?? 0
          entry.deletions += number(file?.deletions) ?? 0
        }
      }
    }
  }

  const names = fileLabels([...changes.keys()])
  const changed = [...changes].map(
    ([file, entry]) =>
      `${names.get(file)} (${entry.note ?? (entry.counted ? `+${entry.additions} -${entry.deletions}` : "edited")})`,
  )
  const lines: ReceiptLine[] = []
  if (changed.length) lines.push({ label: "Changed", text: listed(changed, ", ") })
  if (ran.length) lines.push({ label: "Ran", text: listed(ran, " · ") })
  if (blocked.length) lines.push({ label: "Could not run", text: listed(blocked, " · ") })
  if (installed.length) lines.push({ label: "Installed", text: listed(installed, ", ") })
  else if (installTried || /\binstall/i.test(asked)) lines.push({ label: "Installed", text: "nothing" })
  // Only a turn that used tools gets a receipt.
  return used ? lines : []
}
