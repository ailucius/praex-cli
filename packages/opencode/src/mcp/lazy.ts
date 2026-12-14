import { jsonSchema, tool as aiTool, type Tool as AITool } from "ai"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import type { SessionV1 } from "@opencode-ai/core/v1/session"

export const DEFAULT_LAZY_MCP_THRESHOLD = 12
export const MCP_LOAD_TOOL_ID = "mcp_load"
export const MAX_QUERY_ACTIVATIONS = 8
export const MAX_ACTIVATED_SESSIONS = 500

const MAX_SUMMARY_CHARS = 100

export type LazyMcpSetting = boolean | number | undefined

export type McpToolSummary = {
  readonly name: string
  readonly description: string
}

const activatedBySession = new Map<string, Set<string>>()

export function shouldLazyLoadMcpTools(toolCount: number, setting?: LazyMcpSetting): boolean {
  if (toolCount <= 0) return false
  if (setting === false) return false
  if (setting === true) return true
  if (typeof setting === "number" && Number.isFinite(setting) && setting > 0) {
    return toolCount > setting
  }
  return toolCount > DEFAULT_LAZY_MCP_THRESHOLD
}

export function summarizeMcpTool(name: string, description: string | undefined): McpToolSummary {
  const singleLine = (description ?? "").replace(/\s+/g, " ").trim()
  const compact =
    singleLine.length > MAX_SUMMARY_CHARS ? `${singleLine.slice(0, MAX_SUMMARY_CHARS - 3).trimEnd()}...` : singleLine
  return { name, description: compact }
}

function touchSessionLru(sessionID: string, set: Set<string>): void {
  if (activatedBySession.has(sessionID)) {
    activatedBySession.delete(sessionID)
  }
  activatedBySession.set(sessionID, set)
  while (activatedBySession.size > MAX_ACTIVATED_SESSIONS) {
    const oldest = activatedBySession.keys().next().value
    if (oldest === undefined) break
    activatedBySession.delete(oldest)
  }
}

export function getActivatedMcpTools(sessionID: string, messages?: readonly SessionV1.WithParts[]): Set<string> {
  const existing = activatedBySession.get(sessionID)
  if (existing) touchSessionLru(sessionID, existing)
  const active = new Set<string>(existing)
  let recovered = false
  if (messages) {
    for (const msg of messages) {
      if (msg.info.role !== "assistant") continue
      for (const part of msg.parts) {
        if (part.type !== "tool" || part.tool !== MCP_LOAD_TOOL_ID) continue
        if (part.state.status !== "completed") continue
        const loaded = part.state.metadata?.activatedTools
        if (Array.isArray(loaded)) {
          for (const name of loaded) {
            if (typeof name === "string" && name && !active.has(name)) {
              active.add(name)
              recovered = true
            }
          }
        }
      }
    }
  }
  if (recovered) {
    touchSessionLru(sessionID, new Set(active))
  }
  return active
}

export function activateMcpTools(sessionID: string, toolNames: readonly string[]): string[] {
  const set = activatedBySession.get(sessionID) ?? new Set<string>()
  const unique = Array.from(new Set(toolNames.filter((name) => name.length > 0))).toSorted((a, b) =>
    a.localeCompare(b),
  )
  for (const name of unique) set.add(name)
  touchSessionLru(sessionID, set)
  return unique
}

export function clearActivatedMcpTools(sessionID: string): void {
  activatedBySession.delete(sessionID)
}

export function activatedSessionCount(): number {
  return activatedBySession.size
}

export function matchMcpTools(
  available: readonly McpToolSummary[],
  request: { tools?: readonly string[]; query?: string },
): string[] {
  const matched = new Set<string>()
  const wildcardMatched = new Set<string>()

  if (Array.isArray(request.tools)) {
    const sortedAvailable = available.toSorted((a, b) => a.name.localeCompare(b.name))
    for (const raw of request.tools) {
      const pattern = raw.trim()
      if (!pattern) continue
      const lower = pattern.toLowerCase()
      const hasWildcard = /[*?]/.test(pattern)
      for (const item of sortedAvailable) {
        const nameLower = item.name.toLowerCase()
        if (!hasWildcard) {
          if (nameLower === lower) matched.add(item.name)
        } else if (Wildcard.match(nameLower, lower)) {
          wildcardMatched.add(item.name)
        }
      }
    }
  }

  // Cap wildcard expansions (e.g. tools: ["*"]) so a single broad pattern cannot flood context.
  if (wildcardMatched.size > 0) {
    const capped = Array.from(wildcardMatched)
      .filter((name) => !matched.has(name))
      .toSorted((a, b) => a.localeCompare(b))
      .slice(0, MAX_QUERY_ACTIVATIONS)
    for (const name of capped) matched.add(name)
  }

  const query = request.query?.trim().toLowerCase()
  if (query) {
    const tokens = query.split(/\s+/).filter(Boolean)
    const scored = available
      .map((item) => {
        const haystackName = item.name.toLowerCase()
        const haystackDesc = item.description.toLowerCase()
        let score = 0
        if (haystackName === query) score += 100
        else if (haystackName.includes(query)) score += 40
        if (haystackDesc.includes(query)) score += 20
        for (const token of tokens) {
          if (haystackName.includes(token)) score += 10
          if (haystackDesc.includes(token)) score += 4
        }
        return { name: item.name, score }
      })
      .filter((entry) => entry.score > 0)
      .toSorted((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      .slice(0, MAX_QUERY_ACTIVATIONS)

    for (const entry of scored) matched.add(entry.name)
  }

  return Array.from(matched).toSorted((a, b) => a.localeCompare(b))
}

export function formatMcpCatalog(available: readonly McpToolSummary[]): string {
  return available
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map((item) => (item.description ? `- ${item.name}: ${item.description}` : `- ${item.name}`))
    .join("\n")
}

export function createMcpLoadTool(input: {
  sessionID: string
  available: readonly McpToolSummary[]
}): AITool {
  const sorted = input.available.toSorted((a, b) => a.name.localeCompare(b.name))
  const catalog = formatMcpCatalog(sorted)
  const description = [
    "Load full input schemas for deferred MCP tools on demand so you can call them on the next step.",
    "Pass exact tool names (or wildcards) in `tools`, or search with `query`.",
    "",
    `Available MCP tools (${sorted.length}):`,
    catalog,
  ].join("\n")

  return aiTool({
    description,
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        tools: {
          type: "array",
          items: { type: "string" },
          description: "Exact MCP tool names or wildcard patterns (for example 'github_*') to activate.",
        },
        query: {
          type: "string",
          description: "Search keywords to find and activate matching MCP tools.",
        },
      },
      additionalProperties: false,
    }),
    async execute(args: { tools?: string[]; query?: string }) {
      const hasCriteria = (Array.isArray(args?.tools) && args.tools.length > 0) || Boolean(args?.query?.trim())
      if (!hasCriteria) {
        return {
          title: `${sorted.length} MCP tools available`,
          output: `Available deferred MCP tools (${sorted.length}):\n${catalog}\n\nCall mcp_load with \`tools\` or \`query\` to activate specific tools.`,
          metadata: {
            activatedTools: [] as string[],
            totalAvailable: sorted.length,
          },
        }
      }

      const matched = matchMcpTools(sorted, args)
      if (matched.length === 0) {
        return {
          title: "No matching MCP tools",
          output: `No MCP tools matched your request. Available tools (${sorted.length}):\n${catalog}`,
          metadata: {
            activatedTools: [] as string[],
            totalAvailable: sorted.length,
          },
        }
      }

      const activated = activateMcpTools(input.sessionID, matched)
      const lines = activated.map((name) => {
        const entry = sorted.find((item) => item.name === name)
        return entry?.description ? `- ${name}: ${entry.description}` : `- ${name}`
      })

      return {
        title: `Loaded ${activated.length} MCP tool${activated.length === 1 ? "" : "s"}`,
        output: `Activated ${activated.length} MCP tool${activated.length === 1 ? "" : "s"} for this session:\n${lines.join("\n")}\n\nTheir full schemas are now available to call directly.`,
        metadata: {
          activatedTools: activated,
          totalAvailable: sorted.length,
        },
      }
    },
  })
}

export * as McpLazy from "./lazy"
