import { describe, expect, test } from "bun:test"
import { PERMISSION_MODE_RULES } from "@opencode-ai/core/permission/mode"
import { Permission } from "@/permission"
import { OUTWARD, scheduleSource, scheduledRules } from "@/schedule/rules"

const ev = (permission: string, pattern: string) => Permission.evaluate(permission, pattern, scheduledRules()).action

describe("schedule rules", () => {
  test("OUTWARD holds the 12 patterns in order", () => {
    expect(OUTWARD).toEqual([
      "git push*",
      "gh pr create*",
      "gh pr merge*",
      "gh pr edit*",
      "gh pr comment*",
      "gh pr review*",
      "gh pr close*",
      "gh issue create*",
      "gh issue comment*",
      "gh release*",
      "gh api*",
      "npm publish*",
    ])
  })

  test("scheduledRules is the auto rules, 12 bash denies, then the outward deny", () => {
    const rules = scheduledRules()
    expect(rules.slice(0, 2)).toEqual([...PERMISSION_MODE_RULES.auto])
    expect(rules[0]).toMatchObject({ permission: "*", action: "allow" })
    expect(rules[1]).toMatchObject({ permission: "destructive", action: "ask" })
    const tail = rules.slice(2)
    expect(tail).toHaveLength(13)
    expect(tail.slice(0, 12)).toEqual(OUTWARD.map((pattern) => ({ permission: "bash", pattern, action: "deny" })))
    expect(tail[12]).toEqual({ permission: "outward", pattern: "*", action: "deny" })
  })

  test("outward commands are denied, the rest allowed, destructive asks", () => {
    expect(ev("bash", "git push origin main")).toBe("deny")
    expect(ev("bash", "gh api repos/x")).toBe("deny")
    expect(ev("bash", "git status")).toBe("allow")
    expect(ev("edit", "src/a.ts")).toBe("allow")
    expect(ev("destructive", "*")).toBe("ask")
  })

  test("scheduleSource accepts only a valid schedule name", () => {
    expect(scheduleSource({ PRAEX_SESSION_SOURCE: "schedule:nightly" })).toBe("schedule:nightly")
    expect(scheduleSource({ PRAEX_SESSION_SOURCE: "schedule:Bad Name" })).toBeUndefined()
    expect(scheduleSource({})).toBeUndefined()
  })
})

describe("isPermissionDenial", () => {
  test("matches the DeniedError message only", async () => {
    const { PermissionV1 } = await import("@opencode-ai/core/v1/permission")
    const { isPermissionDenial } = await import("@/schedule/rules")
    expect(isPermissionDenial(new PermissionV1.DeniedError({ ruleset: [] }).message)).toBe(true)
    expect(isPermissionDenial("command failed")).toBe(false)
    expect(isPermissionDenial(undefined)).toBe(false)
  })
})

describe("scheduledSession", () => {
  const build = Permission.merge(Permission.fromConfig({ "*": "allow" }), Permission.fromConfig({ question: "allow", plan_enter: "allow" }))
  test("unset source passes the headless rules through with no metadata", async () => {
    const { scheduledSession, headlessRules } = await import("@/schedule/rules")
    const out = scheduledSession(headlessRules(), undefined)
    expect(out).toEqual({ permission: headlessRules() })
    expect("metadata" in out).toBe(false)
  })
  test("set source keeps question and plan disabled and the outward denies", async () => {
    const { scheduledSession, headlessRules } = await import("@/schedule/rules")
    const out = scheduledSession(headlessRules(), "schedule:nightly")
    expect(out.metadata).toEqual({ source: "schedule:nightly" })
    const merged = Permission.withSession(build, out.permission)
    expect([...Permission.disabled(["question", "plan_enter", "plan_exit"], merged)].sort()).toEqual([
      "plan_enter",
      "plan_exit",
      "question",
    ])
    expect(Permission.evaluate("bash", "git push origin main", merged).action).toBe("deny")
    expect(Permission.evaluate("bash", "git status", merged).action).toBe("allow")
    expect(Permission.evaluate("destructive", "*", merged).action).toBe("ask")
  })
})
