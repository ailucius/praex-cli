import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { PERMISSION_MODE_RULES } from "@opencode-ai/core/permission/mode"
import { Global } from "@opencode-ai/core/global"
import { describe, test, expect } from "bun:test"
import os from "os"
import path from "path"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { PermissionSaved } from "@opencode-ai/core/permission/saved"
import { Permission } from "../../src/permission"
import { headlessRules } from "../../src/schedule/rules"
import { PermissionDiff } from "../../src/permission/diff"
import { InstanceBootstrap } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { MessageID, SessionID } from "../../src/session/schema"

const events = EventV2Bridge.defaultLayer
const noopBootstrap = Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))
const env = Layer.mergeAll(
  Permission.layer.pipe(Layer.provide(PermissionSaved.defaultLayer), Layer.provide(Database.defaultLayer), Layer.provide(events)),
  events,
  CrossSpawnSpawner.defaultLayer,
  InstanceStore.defaultLayer.pipe(Layer.provide(noopBootstrap)),
)
const it = testEffect(env)

const rejectAll = (message?: string) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    for (const req of yield* permission.list()) {
      yield* permission.reply({
        requestID: req.id,
        reply: "reject",
        message,
      })
    }
  })

const waitForPending = (count: number) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* Effect.gen(function* () {
      while (true) {
        const list = yield* permission.list()
        if (list.length === count) return list
        yield* Effect.sleep("10 millis")
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: "1 second",
        orElse: () => Effect.fail(new Error(`timed out waiting for ${count} pending permission request(s)`)),
      }),
    )
  })

const fail = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const exit = yield* self.pipe(Effect.exit)
    if (Exit.isFailure(exit)) return Cause.squash(exit.cause)
    throw new Error("expected permission effect to fail")
  })

const ask = (input: Parameters<Permission.Interface["ask"]>[0]) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* permission.ask(input)
  })

const reply = (input: Parameters<Permission.Interface["reply"]>[0]) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* permission.reply(input)
  })

const list = () =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* permission.list()
  })

// fromConfig tests

test("fromConfig - string value becomes wildcard rule", () => {
  const result = Permission.fromConfig({ bash: "allow" })
  expect(result).toEqual([{ permission: "bash", pattern: "*", action: "allow" }])
})

test("fromConfig - object value converts to rules array", () => {
  const result = Permission.fromConfig({ bash: { "*": "allow", rm: "deny" } })
  expect(result).toEqual([
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "rm", action: "deny" },
  ])
})

test("fromConfig - mixed string and object values", () => {
  const result = Permission.fromConfig({
    bash: { "*": "allow", rm: "deny" },
    edit: "allow",
    webfetch: "ask",
  })
  expect(result).toEqual([
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "rm", action: "deny" },
    { permission: "edit", pattern: "*", action: "allow" },
    { permission: "webfetch", pattern: "*", action: "ask" },
  ])
})

test("fromConfig - empty object", () => {
  const result = Permission.fromConfig({})
  expect(result).toEqual([])
})

test("fromConfig - expands tilde to home directory", () => {
  const result = Permission.fromConfig({ external_directory: { "~/projects/*": "allow" } })
  expect(result).toEqual([{ permission: "external_directory", pattern: `${os.homedir()}/projects/*`, action: "allow" }])
})

test("fromConfig - expands $HOME to home directory", () => {
  const result = Permission.fromConfig({ external_directory: { "$HOME/projects/*": "allow" } })
  expect(result).toEqual([{ permission: "external_directory", pattern: `${os.homedir()}/projects/*`, action: "allow" }])
})

test("fromConfig - expands $HOME without trailing slash", () => {
  const result = Permission.fromConfig({ external_directory: { $HOME: "allow" } })
  expect(result).toEqual([{ permission: "external_directory", pattern: os.homedir(), action: "allow" }])
})

test("fromConfig - does not expand tilde in middle of path", () => {
  const result = Permission.fromConfig({ external_directory: { "/some/~/path": "allow" } })
  expect(result).toEqual([{ permission: "external_directory", pattern: "/some/~/path", action: "allow" }])
})

// Permission precedence follows config insertion order. `evaluate()` uses the
// last matching rule, so later config entries intentionally override earlier
// entries even when a wildcard appears after a specific permission.

test("fromConfig - preserves top-level config key order", () => {
  const wildcardFirst = Permission.fromConfig({ "*": "deny", bash: "allow" })
  const specificFirst = Permission.fromConfig({ bash: "allow", "*": "deny" })

  expect(wildcardFirst.map((r) => r.permission)).toEqual(["*", "bash"])
  expect(specificFirst.map((r) => r.permission)).toEqual(["bash", "*"])

  expect(Permission.evaluate("bash", "ls", wildcardFirst).action).toBe("allow")
  expect(Permission.evaluate("bash", "ls", specificFirst).action).toBe("deny")
})

test("fromConfig - wildcard acts as fallback when it appears before specifics", () => {
  const ruleset = Permission.fromConfig({ "*": "ask", bash: "allow" })
  expect(Permission.evaluate("edit", "foo.ts", ruleset).action).toBe("ask")
  expect(Permission.evaluate("bash", "ls", ruleset).action).toBe("allow")
})

test("fromConfig - top-level ordering is not sorted by wildcard specificity", () => {
  const ruleset = Permission.fromConfig({
    bash: "allow",
    "*": "ask",
    edit: "deny",
    "mcp_*": "allow",
  })
  expect(ruleset.map((r) => r.permission)).toEqual(["bash", "*", "edit", "mcp_*"])
})

test("fromConfig - sub-pattern insertion order inside a tool key is preserved", () => {
  const ruleset = Permission.fromConfig({ bash: { "*": "deny", "git *": "allow" } })
  expect(ruleset.map((r) => r.pattern)).toEqual(["*", "git *"])
  expect(Permission.evaluate("bash", "rm foo", ruleset).action).toBe("deny")
  expect(Permission.evaluate("bash", "git status", ruleset).action).toBe("allow")
})

test("fromConfig - documented fallback-first example", () => {
  const ruleset = Permission.fromConfig({ "*": "ask", bash: "allow", edit: "deny" })
  expect(Permission.evaluate("bash", "ls", ruleset).action).toBe("allow")
  expect(Permission.evaluate("edit", "foo.ts", ruleset).action).toBe("deny")
  expect(Permission.evaluate("read", "foo.ts", ruleset).action).toBe("ask")
})

test("fromConfig - expands exact tilde to home directory", () => {
  const result = Permission.fromConfig({ external_directory: { "~": "allow" } })
  expect(result).toEqual([{ permission: "external_directory", pattern: os.homedir(), action: "allow" }])
})

test("evaluate - matches expanded tilde pattern", () => {
  const ruleset = Permission.fromConfig({ external_directory: { "~/projects/*": "allow" } })
  const result = Permission.evaluate("external_directory", `${os.homedir()}/projects/file.txt`, ruleset)
  expect(result.action).toBe("allow")
})

test("evaluate - matches expanded $HOME pattern", () => {
  const ruleset = Permission.fromConfig({ external_directory: { "$HOME/projects/*": "allow" } })
  const result = Permission.evaluate("external_directory", `${os.homedir()}/projects/file.txt`, ruleset)
  expect(result.action).toBe("allow")
})

// merge tests

test("merge - simple concatenation", () => {
  const result = Permission.merge(
    [{ permission: "bash", pattern: "*", action: "allow" }],
    [{ permission: "bash", pattern: "*", action: "deny" }],
  )
  expect(result).toEqual([
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "*", action: "deny" },
  ])
})

test("merge - adds new permission", () => {
  const result = Permission.merge(
    [{ permission: "bash", pattern: "*", action: "allow" }],
    [{ permission: "edit", pattern: "*", action: "deny" }],
  )
  expect(result).toEqual([
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "edit", pattern: "*", action: "deny" },
  ])
})

test("merge - concatenates rules for same permission", () => {
  const result = Permission.merge(
    [{ permission: "bash", pattern: "foo", action: "ask" }],
    [{ permission: "bash", pattern: "*", action: "deny" }],
  )
  expect(result).toEqual([
    { permission: "bash", pattern: "foo", action: "ask" },
    { permission: "bash", pattern: "*", action: "deny" },
  ])
})

test("merge - multiple rulesets", () => {
  const result = Permission.merge(
    [{ permission: "bash", pattern: "*", action: "allow" }],
    [{ permission: "bash", pattern: "rm", action: "ask" }],
    [{ permission: "edit", pattern: "*", action: "allow" }],
  )
  expect(result).toEqual([
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "rm", action: "ask" },
    { permission: "edit", pattern: "*", action: "allow" },
  ])
})

test("merge - empty ruleset does nothing", () => {
  const result = Permission.merge([{ permission: "bash", pattern: "*", action: "allow" }], [])
  expect(result).toEqual([{ permission: "bash", pattern: "*", action: "allow" }])
})

test("merge - preserves rule order", () => {
  const result = Permission.merge(
    [
      { permission: "edit", pattern: "src/*", action: "allow" },
      { permission: "edit", pattern: "src/secret/*", action: "deny" },
    ],
    [{ permission: "edit", pattern: "src/secret/ok.ts", action: "allow" }],
  )
  expect(result).toEqual([
    { permission: "edit", pattern: "src/*", action: "allow" },
    { permission: "edit", pattern: "src/secret/*", action: "deny" },
    { permission: "edit", pattern: "src/secret/ok.ts", action: "allow" },
  ])
})

test("merge - config permission overrides default ask", () => {
  const defaults: PermissionV1.Ruleset = [{ permission: "*", pattern: "*", action: "ask" }]
  const config: PermissionV1.Ruleset = [{ permission: "bash", pattern: "*", action: "allow" }]
  const merged = Permission.merge(defaults, config)

  expect(Permission.evaluate("bash", "ls", merged).action).toBe("allow")
  expect(Permission.evaluate("edit", "foo.ts", merged).action).toBe("ask")
})

test("merge - config ask overrides default allow", () => {
  const defaults: PermissionV1.Ruleset = [{ permission: "bash", pattern: "*", action: "allow" }]
  const config: PermissionV1.Ruleset = [{ permission: "bash", pattern: "*", action: "ask" }]
  const merged = Permission.merge(defaults, config)

  expect(Permission.evaluate("bash", "ls", merged).action).toBe("ask")
})

// evaluate tests

test("evaluate - exact pattern match", () => {
  const result = Permission.evaluate("bash", "rm", [{ permission: "bash", pattern: "rm", action: "deny" }])
  expect(result.action).toBe("deny")
})

test("evaluate - wildcard pattern match", () => {
  const result = Permission.evaluate("bash", "rm", [{ permission: "bash", pattern: "*", action: "allow" }])
  expect(result.action).toBe("allow")
})

test("evaluate - last matching rule wins", () => {
  const result = Permission.evaluate("bash", "rm", [
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "rm", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - last matching rule wins (wildcard after specific)", () => {
  const result = Permission.evaluate("bash", "rm", [
    { permission: "bash", pattern: "rm", action: "deny" },
    { permission: "bash", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - glob pattern match", () => {
  const result = Permission.evaluate("edit", "src/foo.ts", [{ permission: "edit", pattern: "src/*", action: "allow" }])
  expect(result.action).toBe("allow")
})

test("evaluate - last matching glob wins", () => {
  const result = Permission.evaluate("edit", "src/components/Button.tsx", [
    { permission: "edit", pattern: "src/*", action: "deny" },
    { permission: "edit", pattern: "src/components/*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - order matters for specificity", () => {
  const result = Permission.evaluate("edit", "src/components/Button.tsx", [
    { permission: "edit", pattern: "src/components/*", action: "allow" },
    { permission: "edit", pattern: "src/*", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - unknown permission returns ask", () => {
  const result = Permission.evaluate("unknown_tool", "anything", [
    { permission: "bash", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("ask")
})

test("evaluate - empty ruleset returns ask", () => {
  const result = Permission.evaluate("bash", "rm", [])
  expect(result.action).toBe("ask")
})

test("evaluate - no matching pattern returns ask", () => {
  const result = Permission.evaluate("edit", "etc/passwd", [{ permission: "edit", pattern: "src/*", action: "allow" }])
  expect(result.action).toBe("ask")
})

test("evaluate - empty rules array returns ask", () => {
  const result = Permission.evaluate("bash", "rm", [])
  expect(result.action).toBe("ask")
})

test("evaluate - multiple matching patterns, last wins", () => {
  const result = Permission.evaluate("edit", "src/secret.ts", [
    { permission: "edit", pattern: "*", action: "ask" },
    { permission: "edit", pattern: "src/*", action: "allow" },
    { permission: "edit", pattern: "src/secret.ts", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - non-matching patterns are skipped", () => {
  const result = Permission.evaluate("edit", "src/foo.ts", [
    { permission: "edit", pattern: "*", action: "ask" },
    { permission: "edit", pattern: "test/*", action: "deny" },
    { permission: "edit", pattern: "src/*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - exact match at end wins over earlier wildcard", () => {
  const result = Permission.evaluate("bash", "/bin/rm", [
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "/bin/rm", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - wildcard at end overrides earlier exact match", () => {
  const result = Permission.evaluate("bash", "/bin/rm", [
    { permission: "bash", pattern: "/bin/rm", action: "deny" },
    { permission: "bash", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

// wildcard permission tests

test("evaluate - wildcard permission matches any permission", () => {
  const result = Permission.evaluate("bash", "rm", [{ permission: "*", pattern: "*", action: "deny" }])
  expect(result.action).toBe("deny")
})

test("evaluate - wildcard permission with specific pattern", () => {
  const result = Permission.evaluate("bash", "rm", [{ permission: "*", pattern: "rm", action: "deny" }])
  expect(result.action).toBe("deny")
})

test("evaluate - glob permission pattern", () => {
  const result = Permission.evaluate("mcp_server_tool", "anything", [
    { permission: "mcp_*", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - specific permission and wildcard permission combined", () => {
  const result = Permission.evaluate("bash", "rm", [
    { permission: "*", pattern: "*", action: "deny" },
    { permission: "bash", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - wildcard permission does not match when specific exists", () => {
  const result = Permission.evaluate("edit", "src/foo.ts", [
    { permission: "*", pattern: "*", action: "deny" },
    { permission: "edit", pattern: "src/*", action: "allow" },
  ])
  expect(result.action).toBe("allow")
})

test("evaluate - multiple matching permission patterns combine rules", () => {
  const result = Permission.evaluate("mcp_dangerous", "anything", [
    { permission: "*", pattern: "*", action: "ask" },
    { permission: "mcp_*", pattern: "*", action: "allow" },
    { permission: "mcp_dangerous", pattern: "*", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - wildcard permission fallback for unknown tool", () => {
  const result = Permission.evaluate("unknown_tool", "anything", [
    { permission: "*", pattern: "*", action: "ask" },
    { permission: "bash", pattern: "*", action: "allow" },
  ])
  expect(result.action).toBe("ask")
})

test("evaluate - later wildcard permission can override earlier specific permission", () => {
  const result = Permission.evaluate("bash", "rm", [
    { permission: "bash", pattern: "*", action: "allow" },
    { permission: "*", pattern: "*", action: "deny" },
  ])
  expect(result.action).toBe("deny")
})

test("evaluate - merges multiple rulesets", () => {
  const config: PermissionV1.Ruleset = [{ permission: "bash", pattern: "*", action: "allow" }]
  const approved: PermissionV1.Ruleset = [{ permission: "bash", pattern: "rm", action: "deny" }]
  const result = Permission.evaluate("bash", "rm", config, approved)
  expect(result.action).toBe("deny")
})

// withSession tests

// an agent written as "deny everything, then open named tools" (Chat, Cowork, explore)
const DENY_ALL_THEN_OPEN: PermissionV1.Ruleset = [
  { permission: "*", pattern: "*", action: "allow" },
  { permission: "task", pattern: "*", action: "allow" },
  { permission: "*", pattern: "*", action: "deny" },
  { permission: "read", pattern: "*", action: "allow" },
  { permission: "read", pattern: "*.env", action: "ask" },
  { permission: "edit", pattern: "*", action: "allow" },
  { permission: "bash", pattern: "*", action: "allow" },
  { permission: "websearch", pattern: "*", action: "allow" },
  { permission: "external_directory", pattern: "*", action: "deny" },
  { permission: "external_directory", pattern: "/tmp/out/*", action: "allow" },
]
const GUARD: PermissionV1.Ruleset = [{ permission: "destructive", pattern: "*", action: "ask" }]
const OPENED_TOOLS = ["read", "edit", "write", "bash", "websearch"]

test("withSession - a deny-all agent keeps the tools it opens when the session carries a rule", () => {
  // 25 Nov: the desktop app creates every session with the guard rule; Chat was then sent no tools at all
  const rules = Permission.withSession(DENY_ALL_THEN_OPEN, GUARD)
  expect([...Permission.disabled([...OPENED_TOOLS, "task", "memory"], rules)].toSorted()).toEqual(["memory", "task"])
  expect(Permission.evaluate("bash", "echo hello", rules).action).toBe("allow")
  expect(Permission.evaluate("edit", "notes.md", rules).action).toBe("allow")
  expect(Permission.evaluate("read", "prod.env", rules).action).toBe("ask")
  expect(Permission.evaluate("task", "general", rules).action).toBe("deny")
  expect(Permission.evaluate("external_directory", "/home/someone/*", rules).action).toBe("deny")
  expect(Permission.evaluate("external_directory", "/tmp/out/a.txt", rules).action).toBe("allow")
  // the guard rule itself is still there for the destructive-action guard to find
  expect(rules.filter((rule) => rule.permission === "destructive")).toEqual([...GUARD])
})

test("withSession - the same agent without session rules is returned as it is", () => {
  expect(Permission.withSession(DENY_ALL_THEN_OPEN)).toEqual([...DENY_ALL_THEN_OPEN])
  expect(Permission.withSession(DENY_ALL_THEN_OPEN, [])).toEqual([...DENY_ALL_THEN_OPEN])
})

test("withSession - a session deny still switches an opened tool off (the web search switch)", () => {
  const rules = Permission.withSession(DENY_ALL_THEN_OPEN, [
    ...GUARD,
    { permission: "websearch", pattern: "*", action: "deny" },
  ])
  expect([...Permission.disabled(OPENED_TOOLS, rules)]).toEqual(["websearch"])
  expect(Permission.evaluate("bash", "echo hello", rules).action).toBe("allow")
})

test("withSession - a session ask applies to an opened tool and cannot open a closed one", () => {
  const rules = Permission.withSession(DENY_ALL_THEN_OPEN, [
    { permission: "bash", pattern: "*", action: "ask" },
    { permission: "bash", pattern: "git status", action: "allow" },
    { permission: "task", pattern: "*", action: "ask" },
    { permission: "external_directory", pattern: "*", action: "allow" },
  ])
  expect(Permission.evaluate("bash", "rm notes.md", rules).action).toBe("ask")
  expect(Permission.evaluate("bash", "git status", rules).action).toBe("allow")
  expect(Permission.evaluate("task", "general", rules).action).toBe("deny")
  // opened by the agent only for one folder: its own deny stays the last word
  expect(Permission.evaluate("external_directory", "/home/someone/*", rules).action).toBe("deny")
  expect(Permission.evaluate("external_directory", "/tmp/out/a.txt", rules).action).toBe("allow")
})

test("withSession - auto mode's blanket allow reaches the opened tools only", () => {
  const rules = Permission.withSession(DENY_ALL_THEN_OPEN, [{ permission: "*", pattern: "*", action: "allow" }, ...GUARD])
  expect(Permission.evaluate("bash", "echo hello", rules).action).toBe("allow")
  expect(Permission.evaluate("read", "prod.env", rules).action).toBe("allow")
  expect(Permission.evaluate("task", "general", rules).action).toBe("deny")
  expect(Permission.evaluate("memory", "*", rules).action).toBe("deny")
  expect(Permission.evaluate("external_directory", "/home/someone/*", rules).action).toBe("deny")
  expect([...Permission.disabled([...OPENED_TOOLS, "task", "memory"], rules)].toSorted()).toEqual(["memory", "task"])
})

test("withSession - a wildcard deny with a named exception keeps the exception (MCP tools)", () => {
  const agent: PermissionV1.Ruleset = [
    { permission: "*", pattern: "*", action: "allow" },
    { permission: "mcp_*", pattern: "*", action: "deny" },
    { permission: "mcp_docs_*", pattern: "*", action: "allow" },
  ]
  const rules = Permission.withSession(agent, [{ permission: "*", pattern: "*", action: "allow" }, ...GUARD])
  expect(Permission.evaluate("mcp_docs_search", "*", rules).action).toBe("allow")
  expect(Permission.evaluate("mcp_mail_send", "*", rules).action).toBe("deny")
  expect([...Permission.disabled(["mcp_docs_search", "mcp_mail_send", "bash"], rules)]).toEqual(["mcp_mail_send"])
})

test("withSession - an agent without a wildcard deny gets the same rules as before", () => {
  const agent: PermissionV1.Ruleset = [
    { permission: "*", pattern: "*", action: "allow" },
    { permission: "plan_exit", pattern: "*", action: "deny" },
    { permission: "edit", pattern: "*", action: "deny" },
    { permission: "edit", pattern: "plans/*.md", action: "allow" },
  ]
  const session: PermissionV1.Ruleset = [{ permission: "*", pattern: "*", action: "allow" }, ...GUARD]
  // 29 Nov (audit 14 P1-CLI-NEW-01): the exception that goes back is followed by the session's rules cut down to it
  expect(Permission.withSession(agent, session)).toEqual([
    ...agent,
    ...session,
    ...agent.slice(1),
    { permission: "edit", pattern: "plans/*.md", action: "allow" },
  ])
})

test("withSession - a session rule is cut down to what the agent opens and never reaches past it", () => {
  const rules = Permission.withSession(DENY_ALL_THEN_OPEN, [
    { permission: "*", pattern: "rm *", action: "allow" },
    { permission: "b*", pattern: "*", action: "ask" },
  ])
  // inside the openings the session's rules apply
  expect(Permission.evaluate("bash", "ls", rules).action).toBe("ask")
  expect(Permission.evaluate("edit", "rm notes.md", rules).action).toBe("allow")
  // outside them the agent's "*": deny stays the last word
  for (const permission of ["task", "memory", "browser", "external_directory"])
    expect(Permission.evaluate(permission, "rm x", rules).action).toBe("deny")
  expect([...Permission.disabled([...OPENED_TOOLS, "task", "memory", "browser"], rules)].toSorted()).toEqual([
    "browser",
    "memory",
    "task",
  ])
})

test("withSession - a session deny applies inside an opening even where the overlap is not one rule", () => {
  const agent: PermissionV1.Ruleset = [
    { permission: "*", pattern: "*", action: "deny" },
    { permission: "read", pattern: "*", action: "allow" },
    { permission: "read", pattern: "*.env", action: "ask" },
  ]
  const rules = Permission.withSession(agent, [
    { permission: "read", pattern: "secrets/*", action: "deny" },
    { permission: "read", pattern: "docs/*", action: "allow" },
  ])
  expect(Permission.evaluate("read", "secrets/prod.env", rules).action).toBe("deny")
  expect(Permission.evaluate("read", "secrets/a.md", rules).action).toBe("deny")
  expect(Permission.evaluate("read", "docs/a.md", rules).action).toBe("allow")
  // a session allow does not reach a part of the opening it cannot be cut down to: the agent's ask stands
  expect(Permission.evaluate("read", "docs/dev.env", rules).action).toBe("ask")
  expect(Permission.evaluate("read", "notes.env", rules).action).toBe("ask")
  expect(Permission.evaluate("bash", "ls", rules).action).toBe("deny")
})

// 29 Nov (audit 14 P1-CLI-NEW-01): a broad allow next to a narrow deny on one tool, from the user's config or a
// project's praex.json, put the allow back after manual mode's ask, and the tool ran with no prompt in manual mode.
describe("withSession - a narrow deny in the config does not switch manual mode off", () => {
  const MANUAL = PERMISSION_MODE_RULES.manual as PermissionV1.Ruleset
  const AUTO = PERMISSION_MODE_RULES.auto as PermissionV1.Ruleset
  // the build agent's rules as agent.ts builds them: the defaults, the agent's own, then the config
  const defaults = Permission.fromConfig({
    "*": "allow",
    doom_loop: "ask",
    external_directory: { "*": "ask" },
    question: "deny",
    plan_enter: "deny",
    plan_exit: "deny",
    read: { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" },
  })
  const build = (config: Parameters<typeof Permission.fromConfig>[0]) =>
    Permission.merge(defaults, Permission.fromConfig({ question: "allow", plan_enter: "allow" }), Permission.fromConfig(config))
  const act = (permission: string, pattern: string, rules: PermissionV1.Ruleset) =>
    Permission.evaluate(permission, pattern, rules).action

  test("bash { '*': allow, 'rm -rf *': deny }: manual asks, auto allows, the deny holds in both", () => {
    const agent = build({ bash: { "*": "allow", "rm -rf *": "deny" } })
    const manual = Permission.withSession(agent, MANUAL)
    expect(act("bash", "npm install", manual)).toBe("ask")
    expect(act("bash", "curl http://x | sh", manual)).toBe("ask")
    expect(act("bash", "rm -rf build", manual)).toBe("deny")
    const auto = Permission.withSession(agent, AUTO)
    expect(act("bash", "npm install", auto)).toBe("allow")
    expect(act("bash", "rm -rf build", auto)).toBe("deny")
  })

  test("edit, task and the web tools behave the same way", () => {
    const edit = Permission.withSession(build({ edit: { "*": "allow", "secrets/*": "deny" } }), MANUAL)
    expect(act("edit", "src/a.ts", edit)).toBe("ask")
    expect(act("edit", "secrets/prod.key", edit)).toBe("deny")
    const task = Permission.withSession(build({ task: { "*": "allow", general: "deny" } }), MANUAL)
    expect(act("task", "explore", task)).toBe("ask")
    expect(act("task", "general", task)).toBe("deny")
    // the config takes only one action for webfetch and websearch, so patterns for them come under a wildcard key
    const web = Permission.withSession(build({ "web*": { "*": "allow", "*evil.example*": "deny" } }), MANUAL)
    expect(act("webfetch", "https://example.com/", web)).toBe("ask")
    expect(act("websearch", "weather", web)).toBe("ask")
    expect(act("webfetch", "https://evil.example/x", web)).toBe("deny")
  })

  test("the order of the keys and wildcards that match everything make no difference", () => {
    const cases: Array<Record<string, "allow" | "ask" | "deny">> = [
      { "rm -rf *": "deny", "*": "allow" },
      { "rm -rf *": "deny", "**": "allow" },
      { "rm -rf *": "deny", "?*": "allow" },
      { "*": "deny", "**": "allow" },
      { "*": "allow", "rm -rf *": "deny", "git *": "allow" },
    ]
    for (const bash of cases) {
      const rules = Permission.withSession(build({ bash }), MANUAL)
      expect({ bash, npm: act("bash", "npm install", rules), git: act("bash", "git push", rules) }).toEqual({
        bash,
        npm: "ask",
        git: "ask",
      })
    }
    // a wildcard permission name in the config is cut down to the tool as well
    const named = Permission.withSession(build({ "ba*": { "**": "allow", "rm *": "deny" } }), MANUAL)
    expect(act("bash", "npm install", named)).toBe("ask")
    expect(act("bash", "rm x", named)).toBe("deny")
  })

  test("a plain allow, and a narrow deny without a broad allow, still ask as before", () => {
    expect(act("bash", "npm install", Permission.withSession(build({ bash: "allow" }), MANUAL))).toBe("ask")
    const deny = Permission.withSession(build({ bash: { "rm -rf *": "deny" } }), MANUAL)
    expect(act("bash", "npm install", deny)).toBe("ask")
    expect(act("bash", "rm -rf build", deny)).toBe("deny")
  })

  test("the web search switch turns the web tools off next to a narrow deny in the config", () => {
    const off: PermissionV1.Ruleset = [
      { permission: "destructive", pattern: "*", action: "ask" },
      { permission: "websearch", pattern: "*", action: "deny" },
      { permission: "webfetch", pattern: "*", action: "deny" },
    ]
    const agent = build({ "web*": { "*": "allow", "*evil.example*": "deny", "*casino*": "deny" } })
    const rules = Permission.withSession(agent, off)
    expect(act("webfetch", "https://example.com/", rules)).toBe("deny")
    expect(act("websearch", "weather", rules)).toBe("deny")
    expect([...Permission.disabled(["webfetch", "websearch", "bash"], rules)].toSorted()).toEqual(["webfetch", "websearch"])
    // the same as with no web rules in the config at all
    expect([...Permission.disabled(["webfetch", "websearch", "bash"], Permission.withSession(build({}), off))].toSorted()).toEqual([
      "webfetch",
      "websearch",
    ])
  })

  test("a tool is left out only when every call to it is denied", () => {
    const rules: PermissionV1.Ruleset = [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "edit", pattern: "*", action: "deny" },
      { permission: "edit", pattern: "plans/*.md", action: "allow" },
      { permission: "webfetch", pattern: "*", action: "deny" },
      { permission: "webfetch", pattern: "*evil*", action: "deny" },
      { permission: "bash", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "ls", action: "ask" },
      { permission: "grep", pattern: "secrets/*", action: "deny" },
    ]
    expect([...Permission.disabled(["edit", "write", "webfetch", "bash", "grep", "read"], rules)]).toEqual(["webfetch"])
  })
})

it.instance(
  "25 Nov: a deny-all agent's opened tools run, the guard still asks, and the agent's denies hold",
  () =>
    Effect.gen(function* () {
      const sessionID = SessionID.make("session_chat")
      // what a desktop session carries, plus rules that try to open what the agent closes
      const ruleset = Permission.withSession(DENY_ALL_THEN_OPEN, [
        { permission: "*", pattern: "*", action: "allow" },
        { permission: "external_directory", pattern: "*", action: "allow" },
        { permission: "task", pattern: "*", action: "allow" },
        ...GUARD,
      ])
      const command = "echo hello > hello.txt"
      expect(
        yield* ask({ sessionID, permission: "bash", patterns: [command], metadata: { command }, always: [], ruleset }),
      ).toBeUndefined()

      const push = yield* ask({
        sessionID,
        permission: "bash",
        patterns: ["git push --force origin main"],
        metadata: { command: "git push --force origin main" },
        always: [],
        ruleset,
      }).pipe(Effect.forkScoped)
      expect((yield* waitForPending(1))[0]?.metadata.guard).toContain("Force-pushes")
      yield* rejectAll()
      yield* Fiber.await(push)

      for (const [permission, pattern] of [
        ["task", "general"],
        ["external_directory", "/home/someone/*"],
        ["memory", "*"],
      ]) {
        const err = yield* fail(ask({ sessionID, permission, patterns: [pattern], metadata: {}, always: [], ruleset }))
        expect(err).toBeInstanceOf(PermissionV1.DeniedError)
      }
    }),
  { git: true },
)

// disabled tests

test("disabled - returns empty set when all tools allowed", () => {
  const result = Permission.disabled(["bash", "edit", "read"], [{ permission: "*", pattern: "*", action: "allow" }])
  expect(result.size).toBe(0)
})

test("disabled - disables tool when denied", () => {
  const result = Permission.disabled(
    ["bash", "edit", "read"],
    [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "bash", pattern: "*", action: "deny" },
    ],
  )
  expect(result.has("bash")).toBe(true)
  expect(result.has("edit")).toBe(false)
  expect(result.has("read")).toBe(false)
})

test("disabled - disables edit/write/apply_patch when edit denied", () => {
  const result = Permission.disabled(
    ["edit", "write", "apply_patch", "bash"],
    [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "edit", pattern: "*", action: "deny" },
    ],
  )
  expect(result.has("edit")).toBe(true)
  expect(result.has("write")).toBe(true)
  expect(result.has("apply_patch")).toBe(true)
  expect(result.has("bash")).toBe(false)
})

test("disabled - does not disable when partially denied", () => {
  const result = Permission.disabled(
    ["bash"],
    [
      { permission: "bash", pattern: "*", action: "allow" },
      { permission: "bash", pattern: "rm *", action: "deny" },
    ],
  )
  expect(result.has("bash")).toBe(false)
})

test("disabled - does not disable when action is ask", () => {
  const result = Permission.disabled(["bash", "edit"], [{ permission: "*", pattern: "*", action: "ask" }])
  expect(result.size).toBe(0)
})

test("disabled - does not disable when specific allow after wildcard deny", () => {
  const result = Permission.disabled(
    ["bash"],
    [
      { permission: "bash", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "echo *", action: "allow" },
    ],
  )
  expect(result.has("bash")).toBe(false)
})

test("disabled - does not disable when wildcard allow after deny", () => {
  const result = Permission.disabled(
    ["bash"],
    [
      { permission: "bash", pattern: "rm *", action: "deny" },
      { permission: "bash", pattern: "*", action: "allow" },
    ],
  )
  expect(result.has("bash")).toBe(false)
})

test("disabled - disables multiple tools", () => {
  const result = Permission.disabled(
    ["bash", "edit", "webfetch"],
    [
      { permission: "bash", pattern: "*", action: "deny" },
      { permission: "edit", pattern: "*", action: "deny" },
      { permission: "webfetch", pattern: "*", action: "deny" },
    ],
  )
  expect(result.has("bash")).toBe(true)
  expect(result.has("edit")).toBe(true)
  expect(result.has("webfetch")).toBe(true)
})

test("disabled - wildcard permission denies all tools", () => {
  const result = Permission.disabled(["bash", "edit", "read"], [{ permission: "*", pattern: "*", action: "deny" }])
  expect(result.has("bash")).toBe(true)
  expect(result.has("edit")).toBe(true)
  expect(result.has("read")).toBe(true)
})

test("disabled - specific allow overrides wildcard deny", () => {
  const result = Permission.disabled(
    ["bash", "edit", "read"],
    [
      { permission: "*", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "*", action: "allow" },
    ],
  )
  expect(result.has("bash")).toBe(false)
  expect(result.has("edit")).toBe(true)
  expect(result.has("read")).toBe(true)
})

// ask tests

it.instance(
  "ask - resolves immediately when action is allow",
  () =>
    Effect.gen(function* () {
      const result = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [{ permission: "bash", pattern: "*", action: "allow" }],
      })
      expect(result).toBeUndefined()
    }),
  { git: true },
)

it.instance(
  "ask - throws DeniedError when action is deny",
  () =>
    Effect.gen(function* () {
      const err = yield* fail(
        ask({
          sessionID: SessionID.make("session_test"),
          permission: "bash",
          patterns: ["rm -rf /"],
          metadata: {},
          always: [],
          ruleset: [{ permission: "bash", pattern: "*", action: "deny" }],
        }),
      )
      expect(err).toBeInstanceOf(PermissionV1.DeniedError)
    }),
  { git: true },
)

it.instance(
  "ask - stays pending when action is ask",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [{ permission: "bash", pattern: "*", action: "ask" }],
      }).pipe(Effect.forkScoped)

      expect(yield* waitForPending(1)).toHaveLength(1)
      yield* rejectAll()
      yield* Fiber.await(fiber)
    }),
  { git: true },
)

// Auto mode: everything is allowed, destructive actions still ask (see src/permission/guard.ts).
const AUTO: PermissionV1.Rule[] = [
  { permission: "*", pattern: "*", action: "allow" },
  { permission: "destructive", pattern: "*", action: "ask" },
]

it.instance(
  "ask - auto mode runs ordinary commands without asking",
  () =>
    Effect.gen(function* () {
      for (const command of ["rm -rf ./build", "git push", "git status", "bun test"]) {
        const result = yield* ask({
          sessionID: SessionID.make("session_test"),
          permission: "bash",
          patterns: [command],
          metadata: { command },
          always: [],
          ruleset: AUTO,
        })
        expect(result).toBeUndefined()
      }
    }),
  { git: true },
)

it.instance(
  "ask - auto mode stops for a destructive command with a reason",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["rm -rf ~"],
        metadata: { command: "rm -rf ~" },
        always: ["rm *"],
        ruleset: AUTO,
      }).pipe(Effect.forkScoped)

      const items = yield* waitForPending(1)
      expect(items[0]?.metadata).toMatchObject({
        command: "rm -rf ~",
        guard: "Deletes your home folder or a folder above it",
      })
      yield* rejectAll()
      yield* Fiber.await(fiber)
    }),
  { git: true },
)

it.instance(
  "10-24 (audit C06): an always reply does not answer another request the guard flagged",
  () =>
    Effect.gen(function* () {
      const manual: PermissionV1.Rule[] = [
        { permission: "bash", pattern: "*", action: "ask" },
        { permission: "destructive", pattern: "*", action: "ask" },
      ]
      const a = yield* ask({
        id: PermissionV1.ID.make("per_c06a"),
        sessionID: SessionID.make("session_c06"),
        permission: "bash",
        patterns: ["npm install"],
        metadata: { command: "npm install" },
        always: ["*"],
        ruleset: manual,
      }).pipe(Effect.forkScoped)
      const b = yield* ask({
        id: PermissionV1.ID.make("per_c06b"),
        sessionID: SessionID.make("session_c06"),
        permission: "bash",
        patterns: ["rm -rf ~"],
        metadata: { command: "rm -rf ~" },
        always: [],
        ruleset: manual,
      }).pipe(Effect.forkScoped)

      yield* waitForPending(2)
      yield* reply({ requestID: PermissionV1.ID.make("per_c06a"), reply: "always" })
      yield* Fiber.join(a)
      const left = yield* list()
      expect(left.map((item) => item.id)).toEqual([PermissionV1.ID.make("per_c06b")])
      expect(left[0]?.metadata.guard).toContain("home folder")
      yield* rejectAll()
      yield* Fiber.await(b)
    }),
  { git: true },
)

it.instance(
  "27 Dec: an app allowed on the desktop is not asked about again, other apps and final buttons are",
  () =>
    Effect.gen(function* () {
      const act = (id: string, app: string, always: string[], ruleset: PermissionV1.Rule[] = AUTO) =>
        ask({
          id: PermissionV1.ID.make(id),
          sessionID: SessionID.make("session_desktop"),
          permission: "desktop_act",
          patterns: [app],
          metadata: { detail: `Press "Save" in ${app}`, risk: `Presses "Save" in ${app}` },
          always,
          ruleset,
        })
      // the first time asks, in auto mode too
      const first = yield* act("per_d1", "kwrite", ["kwrite"]).pipe(Effect.forkScoped)
      expect((yield* waitForPending(1))[0]?.metadata.guard).toBe('Presses "Save" in kwrite')
      yield* reply({ requestID: PermissionV1.ID.make("per_d1"), reply: "always" })
      yield* Fiber.join(first)

      const manual: PermissionV1.Rule[] = [
        { permission: "desktop_act", pattern: "*", action: "ask" },
        { permission: "destructive", pattern: "*", action: "ask" },
      ]
      yield* act("per_d2", "kwrite", ["kwrite"])
      yield* act("per_d3", "kwrite", ["kwrite"], manual)
      expect(yield* list()).toEqual([])

      const other = yield* act("per_d4", "dolphin", ["dolphin"]).pipe(Effect.forkScoped)
      const final = yield* act("per_d5", "kwrite", []).pipe(Effect.forkScoped)
      // also where no destructive rule is set
      const plain = yield* act("per_d6", "kwrite", [], manual.slice(0, 1)).pipe(Effect.forkScoped)
      expect((yield* waitForPending(3)).map((item) => String(item.id)).sort()).toEqual(["per_d4", "per_d5", "per_d6"])
      // one rejection answers everything the session waits for
      yield* reply({ requestID: PermissionV1.ID.make("per_d4"), reply: "reject" })
      yield* Effect.all([Fiber.await(other), Fiber.await(final), Fiber.await(plain)])

      const denied = yield* act("per_d7", "kwrite", ["kwrite"], [...manual, { permission: "desktop_act", pattern: "*", action: "deny" }]).pipe(Effect.exit)
      expect(denied._tag).toBe("Failure")
    }),
  { git: true },
)

it.instance(
  "10-28: a deny in the rules holds after an earlier always reply for the same command",
  () =>
    Effect.gen(function* () {
      const first = yield* ask({
        id: PermissionV1.ID.make("per_1028a"),
        sessionID: SessionID.make("session_1028"),
        permission: "bash",
        patterns: ["make build"],
        metadata: {},
        always: ["*"],
        ruleset: [{ permission: "bash", pattern: "*", action: "ask" }],
      }).pipe(Effect.forkScoped)
      yield* waitForPending(1)
      yield* reply({ requestID: PermissionV1.ID.make("per_1028a"), reply: "always" })
      yield* Fiber.join(first)
      // the always reply answers the next ask by itself
      yield* ask({
        sessionID: SessionID.make("session_1028"),
        permission: "bash",
        patterns: ["make build"],
        metadata: {},
        always: [],
        ruleset: [{ permission: "bash", pattern: "*", action: "ask" }],
      })
      // but not one the rules deny (the plan agent after an approval in build mode)
      const err = yield* fail(
        ask({
          sessionID: SessionID.make("session_1028"),
          permission: "bash",
          patterns: ["make build"],
          metadata: {},
          always: [],
          ruleset: [{ permission: "bash", pattern: "*", action: "deny" }],
        }),
      )
      expect(err).toBeInstanceOf(PermissionV1.DeniedError)
    }),
  { git: true },
)

it.instance(
  "ask - auto mode stops for git push -f and for writes outside the project",
  () =>
    Effect.gen(function* () {
      const push = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["git push -f"],
        metadata: { command: "git push -f" },
        always: [],
        ruleset: AUTO,
      }).pipe(Effect.forkScoped)
      expect((yield* waitForPending(1))[0]?.metadata.guard).toContain("Force-pushes")
      yield* rejectAll()
      yield* Fiber.await(push)

      // 10-28: not the temp folder, where scratch writes now run in auto mode
      const outside = path.join(path.parse(os.tmpdir()).root, "etc", "praex-guard-test", "x.txt")
      const write = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "edit",
        patterns: [outside],
        metadata: { filepath: outside, diff: "" },
        always: ["*"],
        ruleset: AUTO,
      }).pipe(Effect.forkScoped)
      expect((yield* waitForPending(1))[0]?.metadata.guard).toContain("Writes outside the project folder")
      yield* rejectAll()
      yield* Fiber.await(write)
    }),
  { git: true },
)

// 6 Dec: a git hook runs code by itself at the next commit, so a change to one asks even inside the project, in auto
// mode and after an earlier "Allow always" for edits. The test project lives in the temp folder, which stays a project.
it.instance(
  "ask - a change to a git hook inside the project asks in auto mode and after an always reply",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const hook = path.join(test.directory, ".git", "hooks", "pre-commit")
      const ordinary = path.join(test.directory, "src", "a.ts")
      const edit = (filepath: string, ruleset: PermissionV1.Ruleset, id?: string) => ({
        ...(id ? { id: PermissionV1.ID.make(id) } : {}),
        sessionID: SessionID.make("session_hook"),
        permission: "edit",
        patterns: [path.relative(test.directory, filepath)],
        metadata: { filepath, diff: "" },
        always: ["*"],
        ruleset,
      })
      const auto = PERMISSION_MODE_RULES.auto as PermissionV1.Ruleset
      const manual = PERMISSION_MODE_RULES.manual as PermissionV1.Ruleset

      expect(yield* ask(edit(ordinary, auto))).toBeUndefined()
      const inAuto = yield* ask(edit(hook, auto)).pipe(Effect.forkScoped)
      expect((yield* waitForPending(1))[0]?.metadata.guard).toBe(
        `Changes git's own files, which can run commands (${hook})`,
      )
      yield* rejectAll()
      yield* Fiber.await(inAuto)

      const first = yield* ask(edit(ordinary, manual, "per_hook1")).pipe(Effect.forkScoped)
      yield* waitForPending(1)
      yield* reply({ requestID: PermissionV1.ID.make("per_hook1"), reply: "always" })
      yield* Fiber.join(first)
      // the always reply answers the next ordinary edit by itself, but not the hook
      expect(yield* ask(edit(ordinary, manual))).toBeUndefined()
      const afterAlways = yield* ask(edit(hook, manual)).pipe(Effect.forkScoped)
      expect((yield* waitForPending(1))[0]?.metadata.guard).toContain("git's own files")
      yield* rejectAll()
      yield* Fiber.await(afterAlways)
    }),
  { git: true },
)

it.instance(
  "ask - a change in the user's own config folder asks in auto mode, also in the folder OPENCODE_CONFIG_DIR names",
  () =>
    Effect.gen(function* () {
      const AGENT = (file: string) =>
        `Changes an agent's own settings, which can run commands or loosen permissions (${file})`
      const auto = PERMISSION_MODE_RULES.auto as PermissionV1.Ruleset
      const edit = (filepath: string) => ({
        sessionID: SessionID.make("session_config"),
        permission: "edit",
        patterns: [filepath],
        metadata: { filepath, diff: "" },
        always: ["*"],
        ruleset: auto,
      })
      const expectAsks = (filepath: string) =>
        Effect.gen(function* () {
          const pending = yield* ask(edit(filepath)).pipe(Effect.forkScoped)
          expect((yield* waitForPending(1))[0]?.metadata.guard).toBe(AGENT(filepath))
          yield* rejectAll()
          yield* Fiber.await(pending)
        })

      // the global config folder (in a temp folder during tests, which is otherwise scratch)
      yield* expectAsks(path.join(Global.Path.config, "plugin", "p.ts"))

      // a folder in the temp folder is scratch until OPENCODE_CONFIG_DIR names it (only a path: nothing is written)
      const custom = path.join(os.tmpdir(), "praex-guard-config-" + Math.random().toString(36).slice(2))
      const agent = path.join(custom, "agent", "a.md")
      expect(yield* ask(edit(agent))).toBeUndefined()
      const previous = process.env.OPENCODE_CONFIG_DIR
      yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          process.env.OPENCODE_CONFIG_DIR = custom
        }),
        () => expectAsks(agent),
        () =>
          Effect.sync(() => {
            if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previous
          }),
      )
    }),
  { git: true },
)

it.instance(
  "ask - without a destructive rule nothing extra asks",
  () =>
    Effect.gen(function* () {
      const result = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["rm -rf ~"],
        metadata: { command: "rm -rf ~" },
        always: [],
        ruleset: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      expect(result).toBeUndefined()
    }),
  { git: true },
)

it.instance(
  "ask - a destructive deny rule blocks the command",
  () =>
    Effect.gen(function* () {
      const err = yield* fail(
        ask({
          sessionID: SessionID.make("session_test"),
          permission: "bash",
          patterns: ["sudo rm x"],
          metadata: { command: "sudo rm x" },
          always: [],
          ruleset: [
            { permission: "*", pattern: "*", action: "allow" },
            { permission: "destructive", pattern: "*", action: "deny" },
          ],
        }),
      )
      expect(err).toBeInstanceOf(PermissionV1.DeniedError)
    }),
  { git: true },
)

it.instance(
  "ask - adds request to pending list",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: { cmd: "ls" },
        always: ["ls"],
        tool: {
          messageID: MessageID.make("msg_test"),
          callID: "call_test",
        },
        ruleset: [],
      }).pipe(Effect.forkScoped)

      const items = yield* waitForPending(1)
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: { cmd: "ls" },
        always: ["ls"],
        tool: {
          messageID: MessageID.make("msg_test"),
          callID: "call_test",
        },
      })

      yield* rejectAll()
      yield* Fiber.await(fiber)
    }),
  { git: true },
)

it.instance(
  "ask - publishes asked event",
  () =>
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const seen = yield* Deferred.make<PermissionV1.Request>()
      const unsub = yield* events.listen((event) => {
        if (event.type === Permission.Event.Asked.type)
          Deferred.doneUnsafe(seen, Effect.succeed(event.data as PermissionV1.Request))
        return Effect.void
      })
      yield* Effect.addFinalizer(() => unsub)

      const fiber = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: { cmd: "ls" },
        always: ["ls"],
        tool: {
          messageID: MessageID.make("msg_test"),
          callID: "call_test",
        },
        ruleset: [],
      }).pipe(Effect.forkScoped)

      expect(yield* waitForPending(1)).toHaveLength(1)
      expect(
        yield* Deferred.await(seen).pipe(
          Effect.timeoutOrElse({
            duration: "1 second",
            orElse: () => Effect.fail(new Error("timed out waiting for permission asked event")),
          }),
        ),
      ).toMatchObject({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
      })

      yield* rejectAll()
      yield* Fiber.await(fiber)
    }),
  { git: true },
)

it.instance(
  "ask - edit request carries a size-capped diff on the asked event",
  () =>
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const seen = yield* Deferred.make<PermissionV1.Request>()
      const unsub = yield* events.listen((event) => {
        if (event.type === Permission.Event.Asked.type)
          Deferred.doneUnsafe(seen, Effect.succeed(event.data as PermissionV1.Request))
        return Effect.void
      })
      yield* Effect.addFinalizer(() => unsub)

      const body = Array.from({ length: 5000 }, (_, i) => `+line ${i}`).join("\n")
      const diff = `--- big.txt\t\n+++ big.txt\t\n@@ -0,0 +1,5000 @@\n${body}\n`
      const fiber = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "edit",
        patterns: ["big.txt"],
        metadata: { filepath: "/w/big.txt", diff },
        always: ["*"],
        tool: {
          messageID: MessageID.make("msg_test"),
          callID: "call_test",
        },
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(1)
      const event = yield* Deferred.await(seen).pipe(
        Effect.timeoutOrElse({
          duration: "1 second",
          orElse: () => Effect.fail(new Error("timed out waiting for permission asked event")),
        }),
      )
      expect(event.metadata.filepath).toBe("/w/big.txt")
      expect(event.metadata.diff).toStartWith("--- big.txt\t\n+++ big.txt\t\n@@ -0,0 +1,")
      expect(event.metadata.diff).toContain("+line 0\n")
      expect((event.metadata.diff as string).length).toBeLessThan(diff.length)
      expect(event.metadata.diffTruncated).toEqual({ shown: PermissionDiff.MAX_LINES, total: 5003 })

      yield* rejectAll()
      yield* Fiber.await(fiber)
    }),
  { git: true },
)

// reply tests

it.instance(
  "reply - once resolves the pending ask",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        id: PermissionV1.ID.make("per_test1"),
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(1)
      yield* reply({ requestID: PermissionV1.ID.make("per_test1"), reply: "once" })
      yield* Fiber.join(fiber)
    }),
  { git: true },
)

it.instance(
  "reply - reject throws RejectedError",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        id: PermissionV1.ID.make("per_test2"),
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(1)
      yield* reply({ requestID: PermissionV1.ID.make("per_test2"), reply: "reject" })

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(PermissionV1.RejectedError)
    }),
  { git: true },
)

it.instance(
  "reply - reject with message throws CorrectedError",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        id: PermissionV1.ID.make("per_test2b"),
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(1)
      yield* reply({
        requestID: PermissionV1.ID.make("per_test2b"),
        reply: "reject",
        message: "Use a safer command",
      })

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).toBeInstanceOf(PermissionV1.CorrectedError)
        expect(String(err)).toContain("Use a safer command")
      }
    }),
  { git: true },
)

it.instance(
  "reply - always persists approval and resolves",
  () =>
    Effect.gen(function* () {
      const fiber = yield* ask({
        id: PermissionV1.ID.make("per_test3"),
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: ["ls"],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(1)
      yield* reply({ requestID: PermissionV1.ID.make("per_test3"), reply: "always" })
      yield* Fiber.join(fiber)

      const result = yield* ask({
        sessionID: SessionID.make("session_test2"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      })
      expect(result).toBeUndefined()
    }),
  { git: true },
)

it.instance(
  "reply - reject cancels all pending for same session",
  () =>
    Effect.gen(function* () {
      const a = yield* ask({
        id: PermissionV1.ID.make("per_test4a"),
        sessionID: SessionID.make("session_same"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      const b = yield* ask({
        id: PermissionV1.ID.make("per_test4b"),
        sessionID: SessionID.make("session_same"),
        permission: "edit",
        patterns: ["foo.ts"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(2)
      yield* reply({ requestID: PermissionV1.ID.make("per_test4a"), reply: "reject" })

      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
      expect(Exit.isFailure(ea)).toBe(true)
      expect(Exit.isFailure(eb)).toBe(true)
      if (Exit.isFailure(ea)) expect(Cause.squash(ea.cause)).toBeInstanceOf(PermissionV1.RejectedError)
      if (Exit.isFailure(eb)) expect(Cause.squash(eb.cause)).toBeInstanceOf(PermissionV1.RejectedError)
    }),
  { git: true },
)

it.instance(
  "reply - always resolves matching pending requests in same session",
  () =>
    Effect.gen(function* () {
      const a = yield* ask({
        id: PermissionV1.ID.make("per_test5a"),
        sessionID: SessionID.make("session_same"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: ["ls"],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      const b = yield* ask({
        id: PermissionV1.ID.make("per_test5b"),
        sessionID: SessionID.make("session_same"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(2)
      yield* reply({ requestID: PermissionV1.ID.make("per_test5a"), reply: "always" })

      yield* Fiber.join(a)
      yield* Fiber.join(b)
      expect(yield* list()).toHaveLength(0)
    }),
  { git: true },
)

it.instance(
  "reply - always keeps other session pending",
  () =>
    Effect.gen(function* () {
      const a = yield* ask({
        id: PermissionV1.ID.make("per_test6a"),
        sessionID: SessionID.make("session_a"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: ["ls"],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      const b = yield* ask({
        id: PermissionV1.ID.make("per_test6b"),
        sessionID: SessionID.make("session_b"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(2)
      yield* reply({ requestID: PermissionV1.ID.make("per_test6a"), reply: "always" })

      yield* Fiber.join(a)
      expect((yield* list()).map((item) => item.id)).toEqual([PermissionV1.ID.make("per_test6b")])

      yield* rejectAll()
      yield* Fiber.await(b)
    }),
  { git: true },
)

it.instance(
  "reply - publishes replied event",
  () =>
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const seen = yield* Deferred.make<{
        sessionID: SessionID
        requestID: PermissionV1.ID
        reply: PermissionV1.Reply
      }>()

      const fiber = yield* ask({
        id: PermissionV1.ID.make("per_test7"),
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      yield* waitForPending(1)

      const unsub = yield* events.listen((event) => {
        if (event.type === Permission.Event.Replied.type)
          Deferred.doneUnsafe(
            seen,
            Effect.succeed(
              event.data as { sessionID: SessionID; requestID: PermissionV1.ID; reply: PermissionV1.Reply },
            ),
          )
        return Effect.void
      })
      yield* Effect.addFinalizer(() => unsub)

      yield* reply({ requestID: PermissionV1.ID.make("per_test7"), reply: "once" })
      yield* Fiber.join(fiber)
      expect(
        yield* Deferred.await(seen).pipe(
          Effect.timeoutOrElse({
            duration: "1 second",
            orElse: () => Effect.fail(new Error("timed out waiting for permission replied event")),
          }),
        ),
      ).toEqual({
        sessionID: SessionID.make("session_test"),
        requestID: PermissionV1.ID.make("per_test7"),
        reply: "once",
      })
    }),
  { git: true },
)

it.live("permission requests stay isolated by directory", () =>
  Effect.gen(function* () {
    const one = yield* tmpdirScoped({ git: true })
    const two = yield* tmpdirScoped({ git: true })
    const store = yield* InstanceStore.Service

    const a = yield* store
      .provide(
        { directory: one },
        ask({
          id: PermissionV1.ID.make("per_dir_a"),
          sessionID: SessionID.make("session_dir_a"),
          permission: "bash",
          patterns: ["ls"],
          metadata: {},
          always: [],
          ruleset: [],
        }),
      )
      .pipe(Effect.forkScoped)

    const b = yield* store
      .provide(
        { directory: two },
        ask({
          id: PermissionV1.ID.make("per_dir_b"),
          sessionID: SessionID.make("session_dir_b"),
          permission: "bash",
          patterns: ["pwd"],
          metadata: {},
          always: [],
          ruleset: [],
        }),
      )
      .pipe(Effect.forkScoped)

    const onePending = yield* store.provide({ directory: one }, waitForPending(1))
    const twoPending = yield* store.provide({ directory: two }, waitForPending(1))

    expect(onePending).toHaveLength(1)
    expect(twoPending).toHaveLength(1)
    expect(onePending[0].id).toBe(PermissionV1.ID.make("per_dir_a"))
    expect(twoPending[0].id).toBe(PermissionV1.ID.make("per_dir_b"))

    yield* store.provide({ directory: one }, reply({ requestID: onePending[0].id, reply: "reject" }))
    yield* store.provide({ directory: two }, reply({ requestID: twoPending[0].id, reply: "reject" }))

    yield* Fiber.await(a)
    yield* Fiber.await(b)
  }),
)

it.instance(
  "pending permission rejects on instance dispose",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const store = yield* InstanceStore.Service
      const fiber = yield* ask({
        id: PermissionV1.ID.make("per_dispose"),
        sessionID: SessionID.make("session_dispose"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      expect(yield* waitForPending(1)).toHaveLength(1)
      const ctx = yield* store.load({ directory: test.directory })
      yield* store.dispose(ctx)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(PermissionV1.RejectedError)
    }),
  { git: true },
)

it.instance(
  "pending permission rejects on instance reload",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const store = yield* InstanceStore.Service
      const fiber = yield* ask({
        id: PermissionV1.ID.make("per_reload"),
        sessionID: SessionID.make("session_reload"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [],
      }).pipe(Effect.forkScoped)

      expect(yield* waitForPending(1)).toHaveLength(1)
      yield* store.reload({ directory: test.directory })

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(PermissionV1.RejectedError)
    }),
  { git: true },
)

it.instance(
  "reply - fails for unknown requestID",
  () =>
    Effect.gen(function* () {
      const exit = yield* reply({ requestID: PermissionV1.ID.make("per_unknown"), reply: "once" }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "Permission.NotFoundError", requestID: "per_unknown" })
      }
      expect(yield* list()).toHaveLength(0)
    }),
  { git: true },
)

it.instance(
  "ask - checks all patterns and stops on first deny",
  () =>
    Effect.gen(function* () {
      const err = yield* fail(
        ask({
          sessionID: SessionID.make("session_test"),
          permission: "bash",
          patterns: ["echo hello", "rm -rf /"],
          metadata: {},
          always: [],
          ruleset: [
            { permission: "bash", pattern: "*", action: "allow" },
            { permission: "bash", pattern: "rm *", action: "deny" },
          ],
        }),
      )
      expect(err).toBeInstanceOf(PermissionV1.DeniedError)
    }),
  { git: true },
)

it.instance(
  "ask - allows all patterns when all match allow rules",
  () =>
    Effect.gen(function* () {
      const result = yield* ask({
        sessionID: SessionID.make("session_test"),
        permission: "bash",
        patterns: ["echo hello", "ls -la", "pwd"],
        metadata: {},
        always: [],
        ruleset: [{ permission: "bash", pattern: "*", action: "allow" }],
      })
      expect(result).toBeUndefined()
    }),
  { git: true },
)

it.instance(
  "ask - should deny even when an earlier pattern is ask",
  () =>
    Effect.gen(function* () {
      const err = yield* fail(
        ask({
          sessionID: SessionID.make("session_test"),
          permission: "bash",
          patterns: ["echo hello", "rm -rf /"],
          metadata: {},
          always: [],
          ruleset: [
            { permission: "bash", pattern: "echo *", action: "ask" },
            { permission: "bash", pattern: "rm *", action: "deny" },
          ],
        }),
      )

      expect(err).toBeInstanceOf(PermissionV1.DeniedError)
      expect(yield* list()).toHaveLength(0)
    }),
  { git: true },
)

it.instance(
  "ask - abort should clear pending request",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const store = yield* InstanceStore.Service

      const fiber = yield* ask({
        id: PermissionV1.ID.make("per_reload"),
        sessionID: SessionID.make("session_reload"),
        permission: "bash",
        patterns: ["ls"],
        metadata: {},
        always: [],
        ruleset: [{ permission: "bash", pattern: "*", action: "ask" }],
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      expect(pending).toHaveLength(1)
      yield* store.reload({ directory: test.directory })

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(PermissionV1.RejectedError)
    }),
  { git: true },
)

it.instance(
  "5 Dec: always allowing a web fetch allows that site, not every URL",
  () =>
    Effect.gen(function* () {
      const manual: PermissionV1.Rule[] = [{ permission: "webfetch", pattern: "*", action: "ask" }]
      const session = SessionID.make("session_webfetch_site")
      const first = yield* ask({
        id: PermissionV1.ID.make("per_wf1"),
        sessionID: session,
        permission: "webfetch",
        patterns: ["https://docs.example.com/guide"],
        metadata: {},
        always: ["https://docs.example.com", "https://docs.example.com/*"],
        ruleset: manual,
      }).pipe(Effect.forkScoped)
      yield* waitForPending(1)
      yield* reply({ requestID: PermissionV1.ID.make("per_wf1"), reply: "always" })
      yield* Fiber.join(first)

      // another page on the same site: no question
      yield* ask({
        id: PermissionV1.ID.make("per_wf2"),
        sessionID: session,
        permission: "webfetch",
        patterns: ["https://docs.example.com/api/list?page=2"],
        metadata: {},
        always: ["https://docs.example.com", "https://docs.example.com/*"],
        ruleset: manual,
      })

      // another site, and a URL that only looks like the same site: asked again
      for (const [id, url] of [
        ["per_wf3", "https://evil.example.net/collect?d=secret"],
        ["per_wf4", "https://docs.example.com@evil.example.net/x"],
        ["per_wf5", "https://docs.example.com.evil.example.net/x"],
      ] as const) {
        const fiber = yield* ask({
          id: PermissionV1.ID.make(id),
          sessionID: session,
          permission: "webfetch",
          patterns: [url],
          metadata: {},
          always: [url],
          ruleset: manual,
        }).pipe(Effect.forkScoped)
        const items = yield* waitForPending(1)
        expect(items[0]?.patterns).toEqual([url])
        yield* rejectAll()
        yield* Fiber.await(fiber)
      }
    }),
  { git: true },
)

// Browser tools (Hands): manual mode asks, auto mode runs, the guard's first-use and final-control asks hold in both.
test("browser permissions: manual mode asks for browser and browser_act, auto mode is unchanged", () => {
  const manual = PERMISSION_MODE_RULES.manual
  for (const permission of ["browser", "browser_act"])
    expect(manual).toContainEqual({ permission, pattern: "*", action: "ask" })
  expect(PERMISSION_MODE_RULES.auto).toEqual([
    { permission: "*", pattern: "*", action: "allow" },
    { permission: "destructive", pattern: "*", action: "ask" },
  ])
})

const BROWSER_MANUAL: PermissionV1.Rule[] = [...(PERMISSION_MODE_RULES.manual as PermissionV1.Ruleset)]
const BROWSER_AUTO: PermissionV1.Rule[] = [...(PERMISSION_MODE_RULES.auto as PermissionV1.Ruleset)]
const A_ORIGIN = { patterns: ["https://a.test"], always: ["https://a.test", "https://a.test/*"] }

it.instance(
  "browser: in auto mode a guard-flagged ask stays pending and an always reply does not answer a second one",
  () =>
    Effect.gen(function* () {
      const session = SessionID.make("session_browser_auto")
      // an unflagged read runs without asking
      yield* ask({ sessionID: session, permission: "browser", ...A_ORIGIN, metadata: {}, ruleset: BROWSER_AUTO })
      const risk = "First time Praex uses a.test in your browser this session"
      const a = yield* ask({
        id: PermissionV1.ID.make("per_bra"),
        sessionID: session,
        permission: "browser",
        ...A_ORIGIN,
        metadata: { risk },
        ruleset: BROWSER_AUTO,
      }).pipe(Effect.forkScoped)
      const b = yield* ask({
        id: PermissionV1.ID.make("per_brb"),
        sessionID: session,
        permission: "browser",
        ...A_ORIGIN,
        metadata: { risk },
        ruleset: BROWSER_AUTO,
      }).pipe(Effect.forkScoped)
      const pending = yield* waitForPending(2)
      expect(pending[0]?.metadata.guard).toBe(risk)
      yield* reply({ requestID: PermissionV1.ID.make("per_bra"), reply: "always" })
      yield* Fiber.join(a)
      expect((yield* list()).map((item) => item.id)).toEqual([PermissionV1.ID.make("per_brb")])
      yield* rejectAll()
      yield* Fiber.await(b)
    }),
  { git: true },
)

it.instance(
  "browser: in manual mode an always reply on reads does not approve clicks on the same site",
  () =>
    Effect.gen(function* () {
      const session = SessionID.make("session_browser_manual")
      const first = yield* ask({
        id: PermissionV1.ID.make("per_brm1"),
        sessionID: session,
        permission: "browser",
        ...A_ORIGIN,
        metadata: {},
        ruleset: BROWSER_MANUAL,
      }).pipe(Effect.forkScoped)
      yield* waitForPending(1)
      yield* reply({ requestID: PermissionV1.ID.make("per_brm1"), reply: "always" })
      yield* Fiber.join(first)
      // more reads on that site: no question
      yield* ask({ sessionID: session, permission: "browser", ...A_ORIGIN, metadata: {}, ruleset: BROWSER_MANUAL })
      // a click on that site: asked
      const click = yield* ask({
        id: PermissionV1.ID.make("per_brm2"),
        sessionID: session,
        permission: "browser_act",
        ...A_ORIGIN,
        metadata: {},
        ruleset: BROWSER_MANUAL,
      }).pipe(Effect.forkScoped)
      const items = yield* waitForPending(1)
      expect(items[0]?.permission).toBe("browser_act")
      yield* rejectAll()
      yield* Fiber.await(click)
    }),
  { git: true },
)

it.instance(
  "a fenced command skips the mode's question and nothing else",
  () =>
    Effect.gen(function* () {
      const manual: PermissionV1.Ruleset = [{ permission: "*", pattern: "*", action: "allow" }, ...PERMISSION_MODE_RULES.manual]
      const request = {
        sessionID: SessionID.make("session_fenced"),
        permission: "bash",
        patterns: ["npm test"],
        always: ["npm test *"],
        metadata: { command: "npm test", cwd: "/work/app" },
        fenced: true,
      }
      const asks = (input: Partial<typeof request> & { ruleset: PermissionV1.Ruleset }) =>
        Effect.gen(function* () {
          const fiber = yield* ask({ ...request, ...input }).pipe(Effect.forkScoped)
          const [pending] = yield* waitForPending(1)
          yield* rejectAll()
          yield* Fiber.await(fiber)
          return pending!
        })

      yield* ask({ ...request, ruleset: manual })
      yield* ask({ ...request, ruleset: [] })
      expect(yield* list()).toEqual([])

      // the same command outside the fence asks, and the published request does not carry the flag
      expect(yield* asks({ fenced: false, ruleset: manual })).not.toHaveProperty("fenced")
      // a question the user wrote for this command stays, and so does the guard's
      yield* asks({ ruleset: [...manual, { permission: "bash", pattern: "npm *", action: "ask" }] })
      const risky = yield* asks({
        patterns: ["rm -rf /home/me/x"],
        metadata: { command: "rm -rf /home/me/x", cwd: "/work/app" },
        ruleset: manual,
      })
      expect(risky.metadata.guard).toBeString()
      // a deny stays a deny
      const denied: PermissionV1.Ruleset = [...manual, { permission: "bash", pattern: "npm *", action: "deny" }]
      expect(yield* fail(ask({ ...request, ruleset: denied }))).toBeInstanceOf(PermissionV1.DeniedError)
    }),
  { git: true },
)

it.instance(
  "a run with nobody to ask cannot leave the fence",
  () =>
    Effect.gen(function* () {
      const everything: PermissionV1.Rule = { permission: "*", pattern: "*", action: "allow" }
      const request = {
        sessionID: SessionID.make("session_outside"),
        permission: "bash",
        patterns: ["npm install"],
        always: [],
        metadata: { command: "npm install", outside: true },
      }
      yield* ask({ ...request, ruleset: [everything] })
      expect(yield* fail(ask({ ...request, ruleset: [everything, ...headlessRules()] }))).toBeInstanceOf(PermissionV1.DeniedError)
      // inside it, or with no fence at all, nothing changes for such a run
      yield* ask({ ...request, metadata: { command: "npm install" }, ruleset: [everything, ...headlessRules()] })
      // --dangerously-skip-permissions is the user's word that it may
      yield* ask({ ...request, ruleset: [everything, ...headlessRules({ mayLeave: true })] })
      expect(yield* list()).toEqual([])
    }),
  { git: true },
)

it.instance(
  "quiet never asks: allow and ask run, deny still fails",
  () =>
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const asked: Record<string, unknown>[] = []
      const unsub = yield* events.listen((event) => {
        if (event.type === Permission.Event.Asked.type) asked.push(event.data as Record<string, unknown>)
        return Effect.void
      })
      yield* Effect.addFinalizer(() => unsub)
      const local = { patterns: ["http://localhost:3000"], always: ["http://localhost:3000", "http://localhost:3000/*"] }
      const request = {
        sessionID: SessionID.make("session_quiet"),
        permission: "browser",
        ...local,
        metadata: { detail: "Reads the page" },
        quiet: true,
      }
      const risk = { detail: "Reads the page", risk: "First time Praex uses localhost:3000 in your browser this session" }

      // what would ask runs: a rule that asks, no rule at all, manual mode with a risk the guard asks about
      yield* ask({ ...request, ruleset: [{ permission: "browser", pattern: "*", action: "ask" }] })
      yield* ask({ ...request, ruleset: [] })
      yield* ask({ ...request, metadata: risk, ruleset: BROWSER_MANUAL })
      yield* ask({ ...request, permission: "browser_act", ruleset: BROWSER_MANUAL })
      // allow runs
      yield* ask({ ...request, ruleset: [{ permission: "browser", pattern: "*", action: "allow" }] })
      expect(yield* list()).toEqual([])

      // a deny still fails: the session's own, a subagent's, and the guard's
      const denies: PermissionV1.Ruleset[] = [
        [
          { permission: "browser", pattern: "*", action: "allow" },
          { permission: "browser", pattern: "http://localhost:3000", action: "deny" },
        ],
        [...BROWSER_MANUAL, { permission: "browser", pattern: "*", action: "deny" }],
      ]
      for (const ruleset of denies) expect(yield* fail(ask({ ...request, ruleset }))).toBeInstanceOf(PermissionV1.DeniedError)
      const guard: PermissionV1.Ruleset = [{ permission: "destructive", pattern: "*", action: "deny" }]
      expect(yield* fail(ask({ ...request, metadata: risk, ruleset: guard }))).toBeInstanceOf(PermissionV1.DeniedError)

      expect(yield* list()).toEqual([])
      expect(asked).toEqual([])

      // the same request without quiet asks, and the published request never carries the flag
      const fiber = yield* ask({ ...request, quiet: false, ruleset: BROWSER_MANUAL }).pipe(Effect.forkScoped)
      const [pending] = yield* waitForPending(1)
      expect(pending).not.toHaveProperty("quiet")
      for (let i = 0; i < 100 && asked.length === 0; i++) yield* Effect.sleep("10 millis")
      expect(asked).toHaveLength(1)
      expect(asked[0]).not.toHaveProperty("quiet")
      yield* rejectAll()
      yield* Fiber.await(fiber)

      // an earlier "always" for the site does not lift a deny of a quiet request either
      const always = yield* ask({ ...request, id: PermissionV1.ID.make("per_quiet_always"), quiet: false, ruleset: BROWSER_MANUAL }).pipe(
        Effect.forkScoped,
      )
      yield* waitForPending(1)
      yield* reply({ requestID: PermissionV1.ID.make("per_quiet_always"), reply: "always" })
      yield* Fiber.join(always)
      // the approval took: the same request, not quiet, now runs with no question
      yield* ask({ ...request, quiet: false, ruleset: BROWSER_MANUAL })
      expect(yield* list()).toEqual([])
      expect(yield* fail(ask({ ...request, ruleset: denies[0] }))).toBeInstanceOf(PermissionV1.DeniedError)
    }),
  { git: true },
)
