import { describe, expect, test } from "bun:test"
import { modeLabel, modeNotice, modeOf, nextMode } from "../../src/util/mode-cycle"

type State = { agent: string; approval: "manual" | "auto"; before?: string }

// One press of shift+tab, the way context/local.tsx applies a step: the approval mode, then the agent,
// remembering the agent that was active when plan is entered.
function press(state: State, agents: string[]): State {
  const step = nextMode({ ...state, agents })
  const agent = step.agent ?? state.agent
  return {
    agent,
    approval: step.approval,
    before: agent === "plan" && state.agent !== "plan" ? state.agent : state.before,
  }
}
const mode = (state: State) => modeOf(state)

describe("shift+tab: manual, auto, plan", () => {
  const agents = ["build", "plan"]

  test("three presses go manual, auto, plan and back to manual", () => {
    let state: State = { agent: "build", approval: "manual" }
    expect(mode(state)).toBe("manual")
    state = press(state, agents)
    expect([mode(state), state.agent, state.approval]).toEqual(["auto", "build", "auto"])
    state = press(state, agents)
    expect([mode(state), state.agent, state.approval]).toEqual(["plan", "plan", "manual"])
    state = press(state, agents)
    expect([mode(state), state.agent, state.approval]).toEqual(["manual", "build", "manual"])
  })

  test("leaving plan returns to the agent that was active before", () => {
    const all = ["build", "plan", "review"]
    let state: State = { agent: "review", approval: "auto" }
    state = press(state, all)
    expect(state.agent).toBe("plan")
    state = press(state, all)
    expect([state.agent, state.approval]).toEqual(["review", "manual"])
  })

  test("plan entered some other way (tab, a session opened in plan) still leaves to a real agent", () => {
    expect(nextMode({ agent: "plan", approval: "manual", agents })).toEqual({ approval: "manual", agent: "build" })
    // the remembered agent is gone from the config
    expect(nextMode({ agent: "plan", approval: "manual", agents, before: "removed" })).toEqual({
      approval: "manual",
      agent: "build",
    })
    // plan reached with tab while auto was on: leaving it lands on manual, as the cycle says
    expect(nextMode({ agent: "plan", approval: "auto", agents, before: "build" })).toEqual({
      approval: "manual",
      agent: "build",
    })
  })

  test("the approval mode is never anything but manual or auto", () => {
    let state: State = { agent: "build", approval: "manual" }
    for (let index = 0; index < 12; index++) {
      state = press(state, agents)
      expect(["manual", "auto"]).toContain(state.approval)
    }
    expect(mode(state)).toBe("manual")
  })

  test("without a Plan agent the cycle is manual and auto, as before", () => {
    const only = ["build", "review"]
    expect(nextMode({ agent: "build", approval: "manual", agents: only })).toEqual({ approval: "auto" })
    expect(nextMode({ agent: "build", approval: "auto", agents: only })).toEqual({ approval: "manual" })
  })

  test("when Plan is the only agent the key changes the approvals", () => {
    expect(nextMode({ agent: "plan", approval: "manual", agents: ["plan"] })).toEqual({ approval: "auto" })
    expect(nextMode({ agent: "plan", approval: "auto", agents: ["plan"] })).toEqual({ approval: "manual" })
  })

  test("the footer says the true state", () => {
    expect(modeLabel(modeOf({ agent: "build", approval: "manual" }), "manual")).toBe("manual approvals")
    expect(modeLabel(modeOf({ agent: "build", approval: "auto" }), "auto")).toBe("⏵⏵ auto mode on")
    expect(modeLabel(modeOf({ agent: "plan", approval: "manual" }), "manual")).toBe("plan mode on")
    // Plan agent chosen with tab while auto approvals are on: both facts are shown
    expect(modeLabel(modeOf({ agent: "plan", approval: "auto" }), "auto")).toBe("plan mode on · auto approvals")
    expect(modeLabel(modeOf({ agent: undefined, approval: "manual" }), "manual")).toBe("manual approvals")
    expect(modeNotice("plan", "manual")).toBe("Plan mode: reads and plans, makes no edits")
    expect(modeNotice("plan", "auto")).toContain("without asking")
  })
})
