// The runtime permission modes and the session rules each one stands for.
// 22 Nov (audit 13): moved here from packages/tui/src/context/local.tsx so the Remote Control tunnel
// (packages/opencode/src/remote/tunnel.ts) applies the very same rules to a session the phone uses. The rules
// themselves did not change. This file has no imports on purpose: the TUI and the server both load it.
//
// Claude Code-style runtime permission modes. The default agent ships "*": "allow", so
// "manual" is enforced by pushing session-level ask rules for sensitive tools:
// session rules are evaluated after agent rules and matching is last-wins, so the most
// recently synced mode decides. "auto" allows every tool, except that the server's
// destructive-action guard (packages/opencode/src/permission/guard.ts) still asks for a
// short list of destructive or hard-to-undo actions (rm -rf outside the project, sudo,
// git push --force, writes outside the project, curl | sh, ...), and for a change to a file
// that runs code by itself (a git hook, a shell start file, an agent's settings) even inside
// the project. Both modes carry the guard rule: subagents inherit it (not the manual asks),
// so a subagent stops for `rm -rf ~` in either mode. Headless `praex run` is untouched. An agent's own denies (the plan agent's
// edit deny) still hold in both modes: Permission.withSession puts them back after these rules (10-28).

export type PermissionMode = "manual" | "auto"

// write.ts + apply_patch.ts ask as "edit"; shell.ts asks as "bash" (ShellID.ToolID); memory.ts asks as "memory"
const SENSITIVE = ["edit", "bash", "task", "webfetch", "websearch", "browser", "browser_act", "memory"]
const GUARD = { permission: "destructive", pattern: "*", action: "ask" as const }
// 10-22: read-only shell commands (ls, cat, git status, grep ...) run without asking in manual mode,
// like Claude Code (packages/opencode/src/permission/readonly.ts); the guard still runs after it
const READONLY = { permission: "readonly", pattern: "*", action: "allow" as const }

export const PERMISSION_MODE_RULES = {
  manual: [
    ...SENSITIVE.map((permission) => ({ permission, pattern: "*", action: "ask" as const })),
    READONLY,
    GUARD,
  ],
  auto: [{ permission: "*", pattern: "*", action: "allow" as const }, GUARD],
}

type Rule = { permission: string; pattern: string; action: string }
const same = (a: Rule, b: Rule) => a.permission === b.permission && a.pattern === b.pattern && a.action === b.action
const MODE_RULES: readonly Rule[] = [...PERMISSION_MODE_RULES.manual, ...PERMISSION_MODE_RULES.auto]

/** True when `rules` is exactly one mode's rules, as the TUI and the Remote Control tunnel send them. */
export function isPermissionModeRules(rules: readonly Rule[]): boolean {
  return Object.values(PERMISSION_MODE_RULES).some(
    (mode) => mode.length === rules.length && mode.every((rule, i) => same(rule, rules[i])),
  )
}

/**
 * A session's rules after an update that sends `next` (PATCH /session/:id).
 * 29 Nov (audit 14 P1-CLI-01): an update used to add its rules after the session's own, so switching to auto and
 * back to manual left auto's "*": allow on the session: manual's asks cover only a few tools, and reads outside the
 * project, .env reads and MCP tools then ran without asking. Every switch also added the mode's rules again. When
 * `next` is a mode's rules, the rules of every mode are taken out first, so a mode replaces the one before it and a
 * session in manual mode carries exactly what a new manual session carries. Other rules (the web search switch's
 * denies, a subagent's denies) stay where they are, and any other update adds its rules after them as before.
 */
export function withPermissionUpdate<R extends Rule>(current: readonly R[], next: readonly R[]): R[] {
  if (!isPermissionModeRules(next)) return [...current, ...next]
  return [...current.filter((rule) => !MODE_RULES.some((own) => same(own, rule))), ...next]
}

// A stored mode from kv.json: anything but "auto" (missing, old or hand-edited values) is manual.
export function permissionModeOf(value: unknown): PermissionMode {
  return value === "auto" ? "auto" : "manual"
}
