import type { PermissionMode } from "@opencode-ai/core/permission/mode"

// shift+tab: manual, auto, plan. Two separate facts sit under it and stay separate: the approval mode
// (manual or auto: session rules, kept between launches, sent to Remote Control) and the active agent.
// "Plan" is not a third approval mode; it is the existing Plan agent being active. The mode shown in the
// footer is read from those two facts every time, so it is true however the agent was changed (tab, the
// agent list, the model's own plan tools, opening a session).

export const PLAN_AGENT = "plan"

export type Mode = PermissionMode | "plan"

export function modeOf(input: { agent: string | undefined; approval: PermissionMode }): Mode {
  return input.agent === PLAN_AGENT ? "plan" : input.approval
}

export type ModeStep = {
  approval: PermissionMode
  /** the agent to switch to; undefined keeps the current one */
  agent?: string
}

/**
 * The next stop of the cycle.
 * manual -> auto: approvals only. auto -> plan: the Plan agent, with approvals back on manual, so plan mode
 * never carries auto approvals in through the cycle. plan -> manual: back to the agent that was active
 * before plan (the first other agent when that is unknown or gone). Without a Plan agent the cycle is
 * manual and auto, as it was.
 */
export function nextMode(input: {
  agent: string | undefined
  approval: PermissionMode
  /** the primary agents, in their order */
  agents: readonly string[]
  /** the agent that was active before plan */
  before?: string
}): ModeStep {
  const mode = modeOf(input)
  if (mode === "manual") return { approval: "auto" }
  if (mode === "auto") return input.agents.includes(PLAN_AGENT) ? { approval: "manual", agent: PLAN_AGENT } : { approval: "manual" }
  const back =
    input.before && input.before !== PLAN_AGENT && input.agents.includes(input.before)
      ? input.before
      : input.agents.find((name) => name !== PLAN_AGENT)
  if (back) return { approval: "manual", agent: back }
  // Plan is the only agent there is: nothing to go back to, so the key changes the approvals.
  return { approval: input.approval === "manual" ? "auto" : "manual" }
}

/** The footer's words. Plan with auto approvals (reached with tab while auto is on) says both. */
export function modeLabel(mode: Mode, approval: PermissionMode) {
  if (mode === "plan") return approval === "auto" ? "plan mode on · auto approvals" : "plan mode on"
  if (mode === "auto") return "⏵⏵ auto mode on"
  return "manual approvals"
}

/** One line shown when the mode changes. */
export function modeNotice(mode: Mode, approval: PermissionMode) {
  if (mode === "plan")
    return approval === "auto"
      ? "Plan mode: reads and plans, makes no edits. Commands still run without asking."
      : "Plan mode: reads and plans, makes no edits"
  if (mode === "auto") return "Auto mode: runs tools without asking, stops for destructive commands"
  return "Manual mode: sensitive tools ask first"
}
