// 10 Dec: the outward check of scheduled runs (src/permission/guard.ts outward). The wrapped forms below used to slip
// past the bash deny patterns of scheduledRules(); the guard reads them after the parse. Each one is checked with the
// real Permission service, in a scheduled run's own session and in a subagent session derived from it, and a plain
// `praex run` (no outward rule) is checked to behave as before.
import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { PermissionSaved } from "@opencode-ai/core/permission/saved"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Permission } from "../../src/permission"
import { Guard } from "../../src/permission/guard"
import { InstanceBootstrap } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { deriveSubagentSessionPermission } from "../../src/agent/subagent-permissions"
import type { Agent } from "../../src/agent/agent"
import { headlessRules, scheduledSession } from "../../src/schedule/rules"
import { SessionID } from "../../src/session/schema"
import { testEffect } from "../lib/effect"

const events = EventV2Bridge.defaultLayer
const noopBootstrap = Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))
const it = testEffect(
  Layer.mergeAll(
    Permission.layer.pipe(Layer.provide(PermissionSaved.defaultLayer), Layer.provide(Database.defaultLayer), Layer.provide(events)),
    events,
    CrossSpawnSpawner.defaultLayer,
    InstanceStore.defaultLayer.pipe(Layer.provide(noopBootstrap)),
  ),
)

// The forms the final review found slipping past the patterns.
const REVIEW_FORMS = [
  "git -C . push origin HEAD",
  "FOO=1 git push",
  "env git push",
  "/usr/bin/git push",
  "git  push",
  "git -c x=1 push",
  "sh -c 'git push'",
  "gh  pr create",
  "GH_TOKEN=x gh pr create",
]

// One command per original bash deny pattern of scheduledRules() (OUTWARD in src/schedule/rules.ts).
const PATTERN_FORMS = [
  "git push origin main",
  "gh pr create --fill",
  "gh pr merge 3 --squash",
  "gh pr edit 3 --title x",
  "gh pr comment 3 --body hi",
  "gh pr review 3 --approve",
  "gh pr close 3",
  "gh issue create --title x",
  "gh issue comment 3 --body hi",
  "gh release create v1.0.0",
  "gh api -X POST repos/o/r/issues",
  "npm publish",
]

// More wrapped forms and the writes the README names.
const MORE_FORMS = [
  "bash -c \"git push\"",
  "command git push",
  "nohup git push &",
  "timeout 30 git push",
  "sudo -u me git push",
  "git --git-dir=.git --work-tree=. push",
  "eval git push",
  "git status && git push",
  "echo $(git push)",
  "echo 'git push' | sh",
  "bash <<< 'git push'",
  "echo origin | xargs git push",
  "find . -maxdepth 0 -exec git push \\;",
  "/usr/lib/git-core/git-push origin",
  "git send-pack origin main",
  "git -c alias.p=push p",
  "git -c 'alias.p=!git push' p",
  "c=push; git $c",
  "git subtree push --prefix lib origin main",
  "git submodule foreach 'git push'",
  "gh issue edit 3 --title x",
  "gh issue close 3",
  "gh release upload v1 a.zip",
  "gh release edit v1 --draft=false",
  "gh release delete v1 --yes",
  "gh -R o/r pr create --fill",
  "gh repo create x --public --push",
  "gh repo delete o/r --yes",
  "gh gist create notes.md --public",
  "gh workflow run deploy",
  "gh run rerun 123",
  "gh secret set TOKEN",
  "gh variable set NAME --body x",
  "gh label create bug",
  "gh api --method PATCH repos/o/r",
  "gh api -XPOST repos/o/r/forks",
  "gh api repos/o/r/issues -f title=x",
  "gh api graphql -F query=@q.graphql",
  "gh api --input body.json repos/o/r/hooks",
  "pnpm publish",
  "pnpm -r publish",
  "yarn publish",
  "yarn npm publish",
  "bun publish",
  "npx npm publish",
  "GH_TOKEN=x  gh   issue   comment 3 -b hi",
  // a package runner names its command with a version ("npm@10"); git lfs push sends objects to the remote
  "npx npm@10 publish",
  "npx -y npm@10.2.0 publish",
  "bunx npm@latest publish",
  "pnpx pnpm@9 publish",
  "git lfs push origin main",
  "git lfs push --all origin",
  "git-lfs push origin main",
  "git -c alias.up='lfs push' up origin",
  "git subtree -P lib push origin main",
]

const ALL = [...REVIEW_FORMS, ...PATTERN_FORMS, ...MORE_FORMS]

// Ordinary work that must keep running in a scheduled session.
const ALLOWED = [
  "git status",
  "git commit -m 'push fix'",
  "git log --grep=push",
  "git stash push -m wip",
  "git -C . fetch origin",
  "gh pr list",
  "gh pr view 3 --comments",
  "gh issue list",
  "gh api -X GET repos/o/r",
  "npm install",
  "bun test",
  "echo git push",
  "cat push.txt",
  "npx prettier@3 --check .",
  "npx @scope/tool@1.2.3 publish-docs",
  "git lfs pull",
  "git lfs ls-files",
  "git-lfs pull",
  "git subtree -P lib split -b lib-only",
]

const build = Permission.merge(
  Permission.fromConfig({ "*": "allow", external_directory: { "*": "ask" }, question: "deny", plan_enter: "deny", plan_exit: "deny" }),
  Permission.fromConfig({ question: "allow", plan_enter: "allow" }),
)
const general = Permission.fromConfig({ "*": "allow", external_directory: { "*": "ask" }, question: "deny", plan_enter: "deny", plan_exit: "deny" })

const scheduled = scheduledSession(headlessRules(), "schedule:nightly").permission
const top = Permission.withSession(build, scheduled)
const sub = Permission.withSession(
  general,
  deriveSubagentSessionPermission({ parentSessionPermission: scheduled, subagent: { permission: general } as unknown as Agent.Info }),
)
const plain = Permission.withSession(build, scheduledSession(headlessRules(), undefined).permission)

const request = (command: string) => ({ permission: "bash", patterns: [command], metadata: { command, cwd: process.cwd() } })

describe("Guard.outward", () => {
  test("every outward form is refused in a scheduled session and a subagent session", () => {
    for (const command of ALL) {
      expect([command, Guard.outward(request(command), top)]).toEqual([command, expect.any(String)])
      expect([command, Guard.outward(request(command), sub)]).toEqual([command, expect.any(String)])
    }
  })

  test("ordinary commands are not refused", () => {
    for (const command of ALLOWED) expect([command, Guard.outward(request(command), top)]).toEqual([command, undefined])
  })

  test("without the outward rule (plain praex run) it is off", () => {
    for (const command of ALL) expect([command, Guard.outward(request(command), plain)]).toEqual([command, undefined])
  })

  test("the rule reaches the subagent through deriveSubagentSessionPermission", () => {
    expect(sub).toContainEqual({ permission: Guard.OUTWARD_ID, pattern: "*", action: "deny" })
    expect(plain.some((rule) => rule.permission === Guard.OUTWARD_ID)).toBe(false)
  })

  test("reasons name what was refused", () => {
    expect(Guard.outward(request("env git push"), top)).toBe("Pushes to a git remote (git push)")
    expect(Guard.outward(request("gh  pr create"), top)).toBe("Writes to GitHub (gh pr create)")
    expect(Guard.outward(request("gh api repos/o/r -f a=b"), top)).toBe("Writes through the GitHub API (gh api)")
    expect(Guard.outward(request("pnpm -r publish"), top)).toBe("Publishes a package (pnpm publish)")
  })

  test("only shell requests are judged", () => {
    expect(Guard.outward({ permission: "edit", patterns: ["git push"], metadata: {} }, top)).toBeUndefined()
  })
})

const ask = (command: string, ruleset: PermissionV1.Ruleset) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* permission.ask({
      sessionID: SessionID.make("session_outward"),
      permission: "bash",
      patterns: [command],
      metadata: { command },
      always: [],
      ruleset,
    })
  })

const outcome = (command: string, ruleset: PermissionV1.Ruleset) =>
  Effect.gen(function* () {
    const exit = yield* ask(command, ruleset).pipe(Effect.timeout("2 seconds"), Effect.exit)
    if (Exit.isSuccess(exit)) return "allowed"
    const error = Cause.squash(exit.cause)
    return error instanceof PermissionV1.DeniedError ? "denied" : `other: ${String(error)}`
  })

it.instance(
  "Permission.ask denies every outward form in the scheduled session",
  () =>
    Effect.gen(function* () {
      for (const command of ALL) expect([command, yield* outcome(command, top)]).toEqual([command, "denied"])
    }),
  { git: true },
)

it.instance(
  "Permission.ask denies every outward form in a subagent of the scheduled session",
  () =>
    Effect.gen(function* () {
      for (const command of ALL) expect([command, yield* outcome(command, sub)]).toEqual([command, "denied"])
    }),
  { git: true },
)

it.instance(
  "Permission.ask: a plain praex run (no outward rule) allows them as before",
  () =>
    Effect.gen(function* () {
      for (const command of ALL) expect([command, yield* outcome(command, plain)]).toEqual([command, "allowed"])
    }),
  { git: true },
)

it.instance(
  "Permission.ask: ordinary commands still run in the scheduled session",
  () =>
    Effect.gen(function* () {
      // "gh api*" stays a bash deny pattern in scheduledRules(), so a read through gh api is refused there too
      for (const command of ALLOWED)
        expect([command, yield* outcome(command, top)]).toEqual([command, command.startsWith("gh api") ? "denied" : "allowed"])
    }),
  { git: true },
)
