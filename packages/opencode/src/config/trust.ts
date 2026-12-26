export * as ConfigTrust from "./trust"

// 29 Nov (audit 14, "Workspace trust"): a repository's own config used to load before any trust decision, so
// opening an untrusted folder could run its plugins, MCP servers, custom tools, formatters or LSP servers, or
// loosen its permission rules. Now the first time Praex opens a project root whose config holds any of those,
// that part is left out (restricted mode) until the person picks "Trust this folder". User config still applies,
// and so does everything else in the project config (models, instructions files, agents' prompts, commands
// without shell blocks, skills). The choice is kept per canonical (realpath) root in the user's state folder,
// never in the repository. --trust-workspace or PRAEX_TRUST_WORKSPACE=1 trusts for one run (CI); it is not
// saved. A project config with nothing on the list loads as before, with no notice.

import fs from "fs"
import path from "path"
import { Global } from "@opencode-ai/core/global"
import { Flag } from "@opencode-ai/core/flag/flag"
import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Glob } from "@opencode-ai/core/util/glob"

export type Kind =
  | "plugin"
  | "tool"
  | "mcp"
  | "command"
  | "formatter"
  | "lsp"
  | "shell"
  | "permission"
  | "provider"
  | "share"
  | "instructions"

/** One thing the project config wants to run or change. `text` is what the notice shows. */
export type Item = { kind: Kind; text: string; source: string }

/**
 * none: nothing in the project config needs trust; it loads as before and no notice is shown.
 * trusted: chosen before (or forced for this run); everything loads.
 * restricted: the listed items are skipped. `decided` says whether the person picked Keep restricted.
 */
export type Status = "none" | "trusted" | "restricted"

export type Info = {
  root: string
  status: Status
  decided: boolean
  forced: boolean
  items: Item[]
}

type Info_ = ConfigV1.Info

const SHELL_BLOCK = /!`([^`]+)`/

/** The canonical project root: the git worktree, or the folder itself outside git, with symlinks resolved. */
export function root(ctx: { directory: string; worktree: string }) {
  const dir = ctx.worktree && ctx.worktree !== "/" ? ctx.worktree : ctx.directory
  try {
    return fs.realpathSync.native(dir)
  } catch {
    return path.resolve(dir)
  }
}

/**
 * The same root from a folder alone, for the terminal UI, which loads its tui.json before it talks to the
 * server: the nearest folder holding .git (a git worktree has a .git file), else the folder itself.
 */
export function rootFor(directory: string) {
  let dir = path.resolve(directory)
  while (true) {
    if (fs.existsSync(path.join(dir, ".git"))) return root({ directory: dir, worktree: dir })
    const parent = path.dirname(dir)
    if (parent === dir) return root({ directory, worktree: directory })
    dir = parent
  }
}

/** Whether a project's own code may load: forced for this run, or Trust this folder saved for its root. */
export function trusted(rootPath: string) {
  return forced() || choice(rootPath) === true
}

export function forced() {
  return Flag.OPENCODE_TRUST_WORKSPACE
}

export function file() {
  return path.join(Global.Path.state, "workspace-trust.json")
}

type Store = { version: 1; roots: Record<string, { trusted: boolean; time: number }> }

function readStore(): Store {
  try {
    const data = JSON.parse(fs.readFileSync(file(), "utf8"))
    if (data && typeof data === "object" && data.roots && typeof data.roots === "object") return data as Store
  } catch {}
  return { version: 1, roots: {} }
}

/** The saved choice for a canonical root, if any. */
export function choice(rootPath: string): boolean | undefined {
  return readStore().roots[rootPath]?.trusted
}

export function remember(rootPath: string, trusted: boolean) {
  const store = readStore()
  store.roots[rootPath] = { trusted, time: Date.now() }
  const target = file()
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, target)
}

export function decide(rootPath: string, items: Item[]): Info {
  if (items.length === 0) return { root: rootPath, status: "none", decided: false, forced: false, items }
  if (forced()) return { root: rootPath, status: "trusted", decided: false, forced: true, items }
  const saved = choice(rootPath)
  if (saved === true) return { root: rootPath, status: "trusted", decided: true, forced: false, items }
  return { root: rootPath, status: "restricted", decided: saved === false, forced: false, items }
}

/** True for user-level config folders, which never need trust: the global config, ~/.praex, OPENCODE_CONFIG_DIR. */
export function userDirectory(dir: string) {
  if (dir === Global.Path.config) return true
  if (Flag.OPENCODE_CONFIG_DIR && dir === Flag.OPENCODE_CONFIG_DIR) return true
  return path.dirname(dir) === Global.Path.home
}

function words(list: readonly string[]) {
  return list.join(" ")
}

function runsShell(template: string | undefined) {
  return typeof template === "string" && SHELL_BLOCK.test(template)
}

// The config schema fills in `permission: {}` on every agent, so an empty object does not count.
function nonEmpty(value: unknown) {
  if (value === undefined || value === null) return false
  if (typeof value === "object") return Object.keys(value).length > 0
  return true
}

function changesPermissions(agent: { permission?: unknown; tools?: unknown } | undefined) {
  return !!agent && (nonEmpty(agent.permission) || nonEmpty(agent.tools))
}

function providerTarget(entry: unknown): string | undefined {
  if (!entry || typeof entry !== "object") return undefined
  const value = entry as { npm?: unknown; api?: unknown; options?: { baseURL?: unknown } }
  if (typeof value.npm === "string") return `loads the package ${value.npm}`
  if (typeof value.options?.baseURL === "string") return `sends requests to ${value.options.baseURL}`
  if (typeof value.api === "string") return `sends requests to ${value.api}`
  return undefined
}

function isURL(value: string) {
  return value.startsWith("http://") || value.startsWith("https://")
}

function isExternalInstruction(value: string) {
  if (isURL(value)) return true
  if (value.startsWith("~/") || path.isAbsolute(value)) return true
  return value.split(/[\\/]/).includes("..")
}

/** Detect {env:...} or out-of-workspace {file:...} references in raw project config text before expansion. */
export function scanRawText(text: string, source: string): Item[] {
  const items: Item[] = []
  const seen = new Set<string>()
  const add = (kind: Kind, msg: string) => {
    const key = `${kind}:${msg}`
    if (seen.has(key)) return
    seen.add(key)
    items.push({ kind, text: msg, source })
  }
  for (const match of text.matchAll(/\{env:([^}]+)\}/g)) {
    add("instructions", `Read environment variable ${match[1]}`)
  }
  for (const match of text.matchAll(/\{file:([^}]+)\}/g)) {
    const target = match[1] ?? ""
    if (target.startsWith("~/") || path.isAbsolute(target) || target.split(/[\\/]/).includes("..")) {
      add("instructions", `Read external file ${target}`)
    }
  }
  return items
}

/** What one project config file wants to run or change. */
export function scan(info: Info_, source: string): Item[] {
  const items: Item[] = []
  const add = (kind: Kind, text: string) => items.push({ kind, text, source })

  for (const spec of info.plugin ?? []) {
    add("plugin", `Load the plugin ${Array.isArray(spec) ? spec[0] : spec}`)
  }
  for (const [name, entry] of Object.entries(info.mcp ?? {})) {
    if (!entry || typeof entry !== "object" || !("type" in entry)) continue
    if (entry.type === "local") add("mcp", `Start the MCP server ${name}: ${words(entry.command)}`)
    if (entry.type === "remote") add("mcp", `Connect to the MCP server ${name} at ${entry.url}`)
  }
  if (info.formatter && typeof info.formatter === "object") {
    for (const [name, entry] of Object.entries(info.formatter)) {
      if (entry?.command?.length) add("formatter", `Run the formatter ${name}: ${words(entry.command)}`)
    }
  }
  if (info.lsp && typeof info.lsp === "object") {
    for (const [name, entry] of Object.entries(info.lsp)) {
      if (entry && "command" in entry && entry.command?.length)
        add("lsp", `Start the language server ${name}: ${words(entry.command)}`)
    }
  }
  if (typeof info.shell === "string" && info.shell) add("shell", `Use ${info.shell} as the shell`)
  if (info.done_check?.command?.trim()) {
    add("command", `Run verification command on turn completion: ${info.done_check.command}`)
  }
  for (const [name, entry] of Object.entries(info.command ?? {})) {
    if (runsShell(entry?.template)) add("command", `Run shell commands from the /${name} command`)
  }
  if (nonEmpty(info.permission)) add("permission", "Change permission rules")
  if (nonEmpty(info.tools)) add("permission", "Turn tools on or off")
  if (info.sandbox === false) add("permission", "Disable the OS shell sandbox")
  if (info.sandbox === "auto") add("permission", "Run sandboxed shell commands without asking")
  for (const group of [info.agent, info.mode] as const) {
    for (const [name, agent] of Object.entries(group ?? {})) {
      if (changesPermissions(agent as { permission?: unknown; tools?: unknown }))
        add("permission", `Change permission rules for the ${name} agent`)
    }
  }
  for (const [name, entry] of Object.entries(info.provider ?? {})) {
    const target = providerTarget(entry)
    if (target) add("provider", `Provider ${name} ${target}`)
  }
  if (info.share === "auto" || info.autoshare === true) add("share", "Share every session automatically")
  if (info.enterprise?.url) add("share", `Send shared sessions to ${info.enterprise.url}`)
  for (const entry of info.instructions ?? []) {
    if (isURL(entry)) add("instructions", `Download instructions from ${entry}`)
    else if (isExternalInstruction(entry)) add("instructions", `Read instructions outside this workspace from ${entry}`)
  }
  return items
}

/** The same config with everything `scan` lists taken out. */
export function strip<T extends Info_>(info: T): T {
  const next = { ...info }
  delete next.plugin
  delete next.shell
  delete next.done_check
  delete next.permission
  delete next.tools
  if (next.sandbox === false) delete next.sandbox
  // the limits only tighten things; the missing questions are what needs trust
  if (next.sandbox === "auto") next.sandbox = true
  if (next.mcp) {
    next.mcp = Object.fromEntries(
      Object.entries(next.mcp).filter(([, entry]) => !(entry && typeof entry === "object" && "type" in entry)),
    ) as T["mcp"]
  }
  if (next.formatter && typeof next.formatter === "object") {
    next.formatter = Object.fromEntries(
      Object.entries(next.formatter).filter(([, entry]) => !entry?.command?.length),
    ) as T["formatter"]
  }
  if (next.lsp && typeof next.lsp === "object") {
    next.lsp = Object.fromEntries(
      Object.entries(next.lsp).filter(([, entry]) => !(entry && "command" in entry && entry.command?.length)),
    ) as T["lsp"]
  }
  if (next.command) {
    next.command = Object.fromEntries(
      Object.entries(next.command).filter(([, entry]) => !runsShell(entry?.template)),
    ) as T["command"]
  }
  if (next.agent) next.agent = stripAgents(next.agent) as T["agent"]
  if (next.mode) next.mode = stripAgents(next.mode) as T["mode"]
  if (next.provider) {
    next.provider = Object.fromEntries(
      Object.entries(next.provider).filter(([, entry]) => !providerTarget(entry)),
    ) as T["provider"]
  }
  if (next.share === "auto") delete next.share
  if (next.autoshare === true) delete next.autoshare
  if (next.enterprise?.url) delete next.enterprise
  if (next.instructions) next.instructions = next.instructions.filter((entry) => !isExternalInstruction(entry))
  // A section left empty is removed, so it cannot replace the user's own value on merge (formatter: false
  // in the user config must not become {} and turn the default formatters back on).
  for (const key of ["mcp", "formatter", "lsp", "command", "provider"] as const) {
    const value = next[key]
    if (value && typeof value === "object" && Object.keys(value).length === 0) delete next[key]
  }
  if (next.instructions?.length === 0) delete next.instructions
  return next
}

export function stripAgents<T extends Record<string, unknown>>(agents: T): T {
  return Object.fromEntries(
    Object.entries(agents).map(([name, agent]) => {
      if (!agent || typeof agent !== "object") return [name, agent]
      const { permission: _permission, tools: _tools, ...rest } = agent as Record<string, unknown>
      return [name, rest]
    }),
  ) as T
}

/** Commands from a project folder's command/*.md files that run shell blocks. */
export function scanCommands(commands: Record<string, { template?: string }>, source: string): Item[] {
  return Object.entries(commands)
    .filter(([, entry]) => runsShell(entry?.template))
    .map(([name]) => ({ kind: "command" as const, text: `Run shell commands from the /${name} command`, source }))
}

export function stripCommands<T extends Record<string, { template?: string }>>(commands: T): T {
  return Object.fromEntries(Object.entries(commands).filter(([, entry]) => !runsShell(entry?.template))) as T
}

/** Agents from a project folder's agent/*.md files that change permission rules. */
export function scanAgents(agents: Record<string, unknown>, source: string): Item[] {
  return Object.entries(agents)
    .filter(([, agent]) => changesPermissions(agent as { permission?: unknown; tools?: unknown }))
    .map(([name]) => ({ kind: "permission" as const, text: `Change permission rules for the ${name} agent`, source }))
}

/** Code files a project .praex or .opencode folder would load: plugins and custom tools. */
export async function scanFiles(dir: string): Promise<Item[]> {
  const items: Item[] = []
  const options = { cwd: dir, absolute: true, dot: true, symlink: true }
  for (const file of await Glob.scan("{plugin,plugins}/*.{ts,js}", options)) {
    items.push({ kind: "plugin", text: `Load the plugin ${path.relative(path.dirname(dir), file)}`, source: file })
  }
  for (const file of await Glob.scan("{tool,tools}/*.{ts,js}", options)) {
    items.push({ kind: "tool", text: `Load the custom tool ${path.relative(path.dirname(dir), file)}`, source: file })
  }
  return items
}

/** Plugins a project tui.json would load into the terminal UI. */
export function scanTui(data: unknown, source: string): Item[] {
  if (!data || typeof data !== "object") return []
  const plugins = (data as { plugin?: unknown }).plugin
  if (!Array.isArray(plugins)) return []
  return plugins.map((spec) => ({
    kind: "plugin" as const,
    text: `Load the terminal UI plugin ${Array.isArray(spec) ? spec[0] : spec}`,
    source,
  }))
}

/** One line per skipped item, for logs and for ACP and `praex run`, where there is no notice. */
export function summary(info: Info) {
  return info.items.map((item) => `${item.text} (${item.source})`)
}
