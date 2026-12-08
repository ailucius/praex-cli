import { Option, Schema } from "effect"
import { SessionID } from "@/session/schema"

type Rule = { method?: string; path: string; exact?: boolean; action: "local" | "forward" }

const RULES: Array<Rule> = [
  { path: "/experimental/workspace", action: "local" },
  { path: "/session/status", action: "forward" },
  { method: "GET", path: "/session", action: "local" },
]

export function isLocalWorkspaceRoute(method: string, path: string) {
  for (const rule of RULES) {
    if (rule.method && rule.method !== method) continue
    const match = rule.exact ? path === rule.path : path === rule.path || path.startsWith(rule.path + "/")
    if (match) return rule.action === "local"
  }
  return false
}

// The session id segment of the path as the client sent it, or null when the path carries none.
export function getWorkspaceRouteSessionSegment(url: URL) {
  // The router ignores a trailing slash, so both forms reach the status route.
  if (url.pathname === "/session/status" || url.pathname === "/session/status/") return null

  return (
    url.pathname.match(/^\/session\/([^/]+)(?:\/|$)/)?.[1] ??
    url.pathname.match(/^\/experimental\/session\/([^/]+)\/background$/)?.[1] ??
    null
  )
}

export const InvalidSessionID = Symbol("InvalidSessionID")

// The session id in the path is client input: decode it instead of `SessionID.make`, which throws on a malformed id
// and turned a bad request into a logged 500.
export function getWorkspaceRouteSessionID(url: URL): SessionID | typeof InvalidSessionID | null {
  const id = getWorkspaceRouteSessionSegment(url)
  if (!id) return null

  const sessionID = Schema.decodeUnknownOption(SessionID)(id)
  if (Option.isNone(sessionID)) return InvalidSessionID
  return sessionID.value
}

export function workspaceProxyURL(target: string | URL, requestURL: URL) {
  const proxyURL = new URL(target)
  proxyURL.pathname = `${proxyURL.pathname.replace(/\/$/, "")}${requestURL.pathname}`
  proxyURL.search = requestURL.search
  proxyURL.hash = requestURL.hash
  proxyURL.searchParams.delete("workspace")
  return proxyURL
}
