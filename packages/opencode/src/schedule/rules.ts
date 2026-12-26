// 10 Dec: permission rules for a scheduled `praex run` (nobody watching). Everything is allowed as in auto mode,
// the destructive guard still asks (a headless run auto-rejects that), and commands that reach outside the
// machine (push, PRs, issues, releases, the GitHub API, publish) are denied. Evaluation is last-wins, so the
// denies come after the auto "*" allow.
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Fence } from "../tool/fence"
import { PERMISSION_MODE_RULES } from "@opencode-ai/core/permission/mode"

export const OUTWARD: readonly string[] = [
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
]

const SOURCE = /^schedule:[a-z0-9][a-z0-9-]{0,31}$/

/** The session source of a scheduled run: PRAEX_SESSION_SOURCE when it names a schedule, else undefined. */
export function scheduleSource(env: Record<string, string | undefined> = process.env): string | undefined {
  const value = env.PRAEX_SESSION_SOURCE
  return value !== undefined && SOURCE.test(value) ? value : undefined
}

export function scheduledRules(): PermissionV1.Ruleset {
  return [
    ...PERMISSION_MODE_RULES.auto,
    ...OUTWARD.map((pattern) => ({ permission: "bash", pattern, action: "deny" as const })),
    // 10 Dec: turns on the guard's outward check (src/permission/guard.ts outward), which also catches the wrapped
    // forms the patterns miss ("git -C . push", "FOO=1 git push", "sh -c 'git push'"). A deny, so subagents inherit it.
    { permission: "outward", pattern: "*", action: "deny" as const },
  ]
}

const DENIAL = "The user has specified a rule which prevents you from using this specific tool call"

/** True when a failed tool part's error text is a permission deny (PermissionV1.DeniedError's message). */
export function isPermissionDenial(error: string | undefined): boolean {
  return error !== undefined && error.startsWith(DENIAL)
}

/**
 * The denies a non-interactive `praex run` puts on its session: nobody can answer a question or approve a plan, or a
 * command that wants out of the fence (only with "sandbox": "auto"). `mayLeave`: --dangerously-skip-permissions.
 */
export function headlessRules(input: { mayLeave?: boolean } = {}): PermissionV1.Ruleset {
  return [
    ...["question", "plan_enter", "plan_exit"].map((permission) => ({ permission, pattern: "*", action: "deny" as const })),
    ...(input.mayLeave ? [] : [Fence.STAY]),
  ]
}

/**
 * 10 Dec: the session permission and metadata of a run. Scheduled rules go FIRST (rules are last-wins), so the
 * headless denies still beat the auto "*" allow and the outward denies, which follow it inside scheduledRules(),
 * still beat it too. Without a source the headless rules pass through unchanged and there is no metadata.
 */
export function scheduledSession(
  headless: PermissionV1.Ruleset,
  source: string | undefined,
): { permission: PermissionV1.Ruleset; metadata?: { source: string } } {
  if (!source) return { permission: headless }
  return { permission: [...scheduledRules(), ...headless], metadata: { source } }
}
