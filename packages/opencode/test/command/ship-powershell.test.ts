import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import PROMPT_SHIP from "../../src/command/template/ship.txt"

// Windows only: the /ship template's PowerShell commit form, run as the shell tool runs a command
// (<shell> -NoLogo -NoProfile -NonInteractive -Command <command>) against a scratch repository. Git only, no gh.

/** The encoding line the template puts first, read from the template, so the test runs what the model is told. */
const ENCODING = /a line `(\$OutputEncoding = [^`]+)`, then a line `@'`/.exec(PROMPT_SHIP)?.[1] ?? ""
const FORM = `a line \`${ENCODING}\`, then a line \`@'\`, then the message lines, then a line \`'@ | git commit -F -\``

/** Every character here would be expanded or ended by some shell if it were not passed as typed. */
const MESSAGE = [
  "Keep `$HOME` and $(whoami) as typed",
  "",
  "A line with `backticks`, $env:PATH, ${braces}, $1, @(at) and a `$ pair,",
  `"double" and 'single' quotes, a backslash \\ and %PATH%, none of them expanded.`,
].join("\n")

/** Text outside ASCII, as commit messages and pull request bodies often have. */
const NON_ASCII = "Café über naïve → done"

const ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr}`)
  return r.stdout
}

/** A scratch repository with one staged file. */
function scratch() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ship-powershell-"))
  git(repo, "init", "-q")
  git(repo, "config", "user.name", "Ship Test")
  git(repo, "config", "user.email", "ship@example.invalid")
  git(repo, "config", "commit.gpgsign", "false")
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n")
  git(repo, "add", "a.txt")
  return repo
}

/** Runs `command` in `shell` as the shell tool does and returns the message git recorded. */
function commit(shell: string, command: string) {
  const repo = scratch()
  try {
    const r = spawnSync(shell, [...ARGS, command], { cwd: repo, encoding: "utf8", windowsHide: true })
    if (r.status !== 0) throw new Error(`${shell} exited ${r.status}:\n${r.stdout}\n${r.stderr}`)
    return git(repo, "log", "-1", "--format=%B").replace(/\n+$/, "")
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
}

/** The template's PowerShell commit form; `encoding: false` leaves out its first line. */
const form = (message: string, encoding = true) => `${encoding ? ENCODING + "\n" : ""}@'\n${message}\n'@ | git commit -F -`

describe.skipIf(process.platform !== "win32")("/ship PowerShell commit form on Windows", () => {
  test("the template still gives this form", () => {
    expect(ENCODING).toBe("$OutputEncoding = [System.Text.UTF8Encoding]::new($false)")
    expect(PROMPT_SHIP).toContain(FORM)
  })

  for (const name of ["pwsh", "powershell"]) {
    const shell = Bun.which(name)
    test.skipIf(!shell)(`${name}: the here-string reaches git commit -F - intact`, () => {
      expect(commit(shell!, form(MESSAGE))).toBe(MESSAGE)
    })

    // Windows PowerShell 5.1 pipes text to a program with $OutputEncoding, ASCII by default: without the template's
    // first line every character outside ASCII reached git as "?". What the form without it gives is logged.
    test.skipIf(!shell)(`${name}: text outside ASCII reaches git commit -F - intact`, () => {
      const message = `${NON_ASCII}\n\n${MESSAGE}`
      expect(commit(shell!, form(message))).toBe(message)
      console.log(`${name} without the encoding line: ${JSON.stringify(commit(shell!, form(NON_ASCII, false)))}`)
    })
  }
})
