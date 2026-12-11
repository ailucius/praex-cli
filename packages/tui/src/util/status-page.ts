import { abbreviateHome } from "../runtime"
import { titlecase } from "./locale"
import { allowanceLine, type PraexAccount } from "./praex-account"

// The /status page as plain rows, one screen line each: version, account and plan, model, agent,
// approvals, the working folder, where the config files are, then the connected tool servers with
// their state. It is built only from what the TUI already holds; nothing here asks the network.

export type StatusTone = "muted" | "success" | "warning" | "error"
export type StatusRow =
  | { type: "fact"; label: string; value: string; tone?: StatusTone }
  | { type: "item"; name: string; value: string; tone: StatusTone }
  | { type: "gap" }

export type StatusInput = {
  version: string
  signedIn: boolean
  freeName: string
  account?: PraexAccount
  model: string
  /** the provider's name, for a model that is not a hosted Praex one */
  provider?: string
  agent?: string
  approval: "manual" | "auto"
  directory: string
  configDir: string
  home: string
  mcp: Record<string, { status: string; error?: string }>
  lsp: { id: string; status: string }[]
  formatters: string[]
  plugins: { name: string; version?: string }[]
}

const AGENTS: Record<string, string> = {
  build: "Build: reads, edits and runs commands",
  plan: "Plan: reads and plans, makes no edits",
}

const APPROVALS = {
  manual: "Manual: edits and commands ask first",
  auto: "Auto: tools run without asking, destructive commands still ask",
}

const firstLine = (text: string | undefined) => (text ?? "").split("\n")[0]!.trim()

export function connectorState(name: string, item: { status: string; error?: string }): { value: string; tone: StatusTone } {
  if (item.status === "connected") return { value: "Connected", tone: "success" }
  if (item.status === "disabled") return { value: "Turned off", tone: "muted" }
  if (item.status === "needs_auth") return { value: `Needs sign-in: run praex mcp auth ${name}`, tone: "warning" }
  if (item.status === "failed" || item.status === "needs_client_registration")
    return { value: firstLine(item.error) ? `Failed: ${firstLine(item.error)}` : "Failed", tone: "error" }
  return { value: item.status, tone: "muted" }
}

export function statusRows(input: StatusInput): StatusRow[] {
  const fact = (label: string, value: string, tone?: StatusTone): StatusRow => ({ type: "fact", label, value, tone })
  const rows: StatusRow[] = [fact("Praex", /^\d/.test(input.version) ? `v${input.version}` : input.version)]

  if (!input.signedIn && input.account?.guest) {
    rows.push(fact("Account", "Guest trial. Type /login for 7.5x the daily allowance.", "muted"))
    rows.push(fact("Plan", allowanceLine(input.account)))
    if (input.account.error) rows.push(fact("", firstLine(input.account.error), "muted"))
  } else if (!input.signedIn) {
    rows.push(fact("Account", `Not signed in. Type /login to use ${input.freeName} for free.`, "muted"))
  } else {
    rows.push(fact("Account", input.account?.email ?? "Signed in"))
    if (input.account?.signedIn) rows.push(fact("Plan", allowanceLine(input.account)))
    if (input.account?.error) rows.push(fact("", firstLine(input.account.error), "muted"))
  }

  rows.push(fact("Model", input.provider ? `${input.model} · ${input.provider}` : input.model))
  if (input.agent) rows.push(fact("Agent", AGENTS[input.agent] ?? titlecase(input.agent)))
  rows.push(fact("Approvals", APPROVALS[input.approval], input.approval === "auto" ? "warning" : undefined))
  rows.push(fact("Folder", abbreviateHome(input.directory, input.home)))
  const config = abbreviateHome(input.configDir, input.home)
  rows.push(fact("Config", `${config}/config.json`))
  rows.push(fact("", `${config}/tui.json for keys and theme`))
  rows.push(fact("", "praex.json in the project folder, when there is one"))

  rows.push({ type: "gap" })
  const connectors = Object.entries(input.mcp)
  if (connectors.length === 0) rows.push(fact("Connectors", "None. Type /connectors to add tools.", "muted"))
  else {
    const on = connectors.filter(([, item]) => item.status === "connected").length
    rows.push(fact("Connectors", `${on} of ${connectors.length} connected`))
    for (const [name, item] of connectors) rows.push({ type: "item", name, ...connectorState(name, item) })
  }

  const extra: StatusRow[] = []
  if (input.lsp.length > 0) extra.push(fact("LSP", input.lsp.map((item) => item.id).join(", ")))
  if (input.formatters.length > 0) extra.push(fact("Formatters", input.formatters.join(", ")))
  if (input.plugins.length > 0)
    extra.push(
      fact("Plugins", input.plugins.map((item) => (item.version ? `${item.name}@${item.version}` : item.name)).join(", ")),
    )
  if (extra.length > 0) rows.push({ type: "gap" }, ...extra)
  return rows
}
