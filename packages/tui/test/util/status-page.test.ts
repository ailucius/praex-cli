import { describe, expect, test } from "bun:test"
import { connectorState, statusRows, type StatusInput } from "../../src/util/status-page"

const base: StatusInput = {
  version: "0.1.58",
  signedIn: true,
  freeName: "Velox III",
  account: { signedIn: true, plan: "free", email: "someone@example.com" },
  model: "Velox III · Free",
  agent: "build",
  approval: "manual",
  directory: "/home/someone/code/app",
  configDir: "/home/someone/.config/praex",
  home: "/home/someone",
  mcp: {},
  lsp: [],
  formatters: [],
  plugins: [],
}

const facts = (input: StatusInput) =>
  statusRows(input).flatMap((row) => (row.type === "fact" ? [`${row.label}|${row.value}`] : []))

describe("status page", () => {
  test("version, account, plan, model, agent, approvals, folder and config files", () => {
    expect(facts(base)).toEqual([
      "Praex|v0.1.58",
      "Account|someone@example.com",
      "Plan|Free plan",
      "Model|Velox III · Free",
      "Agent|Build: reads, edits and runs commands",
      "Approvals|Manual: edits and commands ask first",
      "Folder|~/code/app",
      "Config|~/.config/praex/config.json",
      "|~/.config/praex/tui.json for keys and theme",
      "|praex.json in the project folder, when there is one",
      "Connectors|None. Type /connectors to add tools.",
    ])
  })

  test("signed out, a model from the user's own provider, auto approvals, plan agent", () => {
    const rows = facts({
      ...base,
      signedIn: false,
      account: undefined,
      model: "GPT-5",
      provider: "OpenAI",
      agent: "plan",
      approval: "auto",
      version: "local",
    })
    expect(rows).toContain("Praex|local")
    expect(rows).toContain("Account|Not signed in. Type /login to use Velox III for free.")
    expect(rows).toContain("Model|GPT-5 · OpenAI")
    expect(rows).toContain("Agent|Plan: reads and plans, makes no edits")
    expect(rows).toContain("Approvals|Auto: tools run without asking, destructive commands still ask")
    expect(rows.some((row) => row.startsWith("Plan|"))).toBe(false)
  })

  test("guest trial shows guest account and trial plan row", () => {
    const rows = facts({
      ...base,
      signedIn: false,
      account: { signedIn: false, guest: true, plan: "free" },
    })
    expect(rows).toContain("Account|Guest trial. Type /login for 7.5x the daily allowance.")
    expect(rows).toContain("Plan|Guest trial")
  })

  test("connectors are listed with their state, one line each", () => {
    const rows = statusRows({
      ...base,
      mcp: {
        github: { status: "connected" },
        redis: { status: "failed", error: "connect ECONNREFUSED 127.0.0.1:6379\n    at stack" },
        kit: { status: "needs_auth" },
        old: { status: "disabled" },
      },
      lsp: [{ id: "pyright", status: "connected" }],
      formatters: ["ruff"],
      plugins: [{ name: "notes", version: "1.2.0" }, { name: "local" }],
    })
    expect(rows.filter((row) => row.type === "fact").map((row) => row.type === "fact" && row.value)).toContain(
      "1 of 4 connected",
    )
    expect(rows.filter((row) => row.type === "item")).toEqual([
      { type: "item", name: "github", value: "Connected", tone: "success" },
      { type: "item", name: "redis", value: "Failed: connect ECONNREFUSED 127.0.0.1:6379", tone: "error" },
      { type: "item", name: "kit", value: "Needs sign-in: run praex mcp auth kit", tone: "warning" },
      { type: "item", name: "old", value: "Turned off", tone: "muted" },
    ])
    expect(facts({ ...base, lsp: [{ id: "pyright", status: "connected" }], formatters: ["ruff"] })).toContain(
      "LSP|pyright",
    )
    expect(connectorState("x", { status: "failed" })).toEqual({ value: "Failed", tone: "error" })
  })
})
