import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Command } from "@/command"
import { ConfigMarkdown } from "@/config/markdown"
import { planCommandTemplate } from "@/session/command-template"
import PROMPT_SHIP from "../../src/command/template/ship.txt"
import { testEffect } from "../lib/effect"

// The built-in /ship command: a prompt template the agent follows with the tools it already has (shell for git and
// gh, edit, read). These tests hold the registration and the template's hard rules; no model is run.
const it = testEffect(Command.defaultLayer)

// The lines under one heading, so each rule is checked where the model reads it as a rule.
const section = (heading: string) => PROMPT_SHIP.split(heading)[1]?.split("\n## ")[0] ?? ""
const never = section("## Never")

describe("/ship", () => {
  it.instance(
    "is a built-in command beside init and review, run in the main session",
    () =>
      Effect.gen(function* () {
        const command = yield* Command.Service
        const builtIn = (yield* command.list()).filter((item) => item.source === "command").map((item) => item.name)
        expect(builtIn).toEqual(expect.arrayContaining([Command.Default.INIT, Command.Default.REVIEW, "ship"]))

        const ship = yield* command.get(Command.Default.SHIP)
        expect(ship).toMatchObject({
          name: "ship",
          description: "Commit, push, open a pull request and see it through CI",
          source: "command",
          subtask: false,
          hints: ["$ARGUMENTS"],
        })
        expect(yield* Effect.promise(async () => ship?.template)).toBe(PROMPT_SHIP)
      }),
    { git: true },
  )

  test("the Never list holds every hard rule", () => {
    expect(never).not.toBe("")
    for (const rule of [
      "gh pr merge",
      "gh pr close",
      "--force",
      "--force-with-lease",
      "git push --delete",
      "git branch -D",
      "gh repo edit",
      "--no-verify",
      "resolve review threads",
    ])
      expect(never).toContain(rule)
  })

  test("CI waits are bounded and fix rounds are capped at 3", () => {
    expect(PROMPT_SHIP).toContain("gh pr checks <number> --watch")
    expect(PROMPT_SHIP).toContain("timeout set to 1200000")
    expect(PROMPT_SHIP).toContain("20 minutes")
    expect(PROMPT_SHIP).toContain("gh run view <run-id> --log-failed")
    expect(PROMPT_SHIP).toContain("At most 3 rounds")
  })

  // A model run wrote "existing tests still pass" into a pull request body when no test command had run. The body
  // and the report's Fixed lines may only name commands run in this session, with their real result.
  test("testing claims: only commands actually run, else not tested and why", () => {
    for (const heading of ["## 7. Pull request", "## Report"]) {
      const text = section(heading)
      expect(text).not.toBe("")
      expect(text).toContain("actually ran in this session")
      expect(text).toContain("real result")
      expect(text).toContain('"not tested" and why')
      expect(text).toContain("Never describe a check you did not run")
    }
    expect(section("## Report")).toMatch(/^Fixed: .*actually ran with their real result, or "not tested" and why/m)
  })

  // A model run saw pytest fail (1 failed, 2 passed), then wrote "3 passed, 0 failed" and "fixed" into the pull
  // request body and pushed the unfixed file. Test results must be the last run on the committed diff, a failing
  // test is fixed before the push or named in the body, and nothing unchanged is called fixed.
  test("testing claims: last run on the committed diff, failures fixed or named, nothing unchanged called fixed", () => {
    const pr = section("## 7. Pull request")
    expect(pr).toContain("only after your last test run, about the exact diff you are committing")
    expect(pr).toContain("A result from before your last edit does not count")
    expect(pr).toContain("If a test fails, fix it before you push, or say in the body which test fails and why")
    expect(section("## 6. Push")).toMatch(
      /^- Before you push: .*fix it .*say in the pull request body which test fails and why/m,
    )
    for (const heading of ["## 7. Pull request", "## Report"])
      expect(section(heading)).toContain("Never describe code as fixed that you have not changed")
  })

  test("the final report has a fixed shape", () => {
    for (const line of ["PR:", "CI:", "Fixed:", "Left out of the commit:", "Needs you:"])
      expect(PROMPT_SHIP).toContain(line)
  })

  test("plain punctuation: no em or en dashes", () => {
    expect(PROMPT_SHIP).not.toMatch(/[\u2013\u2014]/)
  })

  test("$ARGUMENTS is filled in, locally and over Remote Control", () => {
    for (const remote of [false, true]) {
      const plan = planCommandTemplate({ template: PROMPT_SHIP, arguments: "release-2", remote })
      if (!plan.ok) throw new Error(plan.message)
      // no !`...` block: the template itself never runs a shell command before the model sees it
      expect(plan.shell).toEqual([])
      const text = plan.text([])
      expect(text).toContain("Input: release-2")
      expect(text).not.toContain("$ARGUMENTS")
    }
    const empty = planCommandTemplate({ template: PROMPT_SHIP, arguments: "" })
    if (!empty.ok) throw new Error(empty.message)
    expect(empty.text([])).toContain("Input: \n")
  })

  test("no positional placeholders or file mentions that would change the prompt", () => {
    expect(PROMPT_SHIP).not.toMatch(/\$\d/)
    expect(ConfigMarkdown.files(PROMPT_SHIP)).toEqual([])
  })
})
