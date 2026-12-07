export * as NetworkGuard from "./network-guard"

// Test-only network guard, installed first thing by test/preload.ts.
// - Requests to production hosts (praex.ai, *.praex.ai, *.run.app) fail at once with BlockedError: no DNS lookup,
//   no connection. Point such a test at a local fake server instead (test/lib/llm-server.ts).
// - Every other non-loopback host is logged, once per host, so a later deny-all can be sized.
// Matching is on the parsed hostname only, never on a substring of the whole URL.
import fs from "fs"
import path from "path"
import { mock } from "bun:test"

export class BlockedError extends Error {
  override name = "BlockedError"
  readonly code = "ERR_TEST_NETWORK_GUARD"

  constructor(
    readonly kind: string,
    readonly host: string,
    readonly rule: string,
  ) {
    super(
      `network guard refused ${kind} to "${host}": rule "${rule}" blocks production hosts in tests. ` +
        "Use a local fake server (test/lib/llm-server.ts) instead.",
    )
  }
}

export type Guard = ReturnType<typeof create>

export async function install(options: { log: string }) {
  const guard = create(options)
  globalThis.fetch = wrapFetch(globalThis.fetch, guard)
  globalThis.WebSocket = wrapSocket(globalThis.WebSocket, guard, "WebSocket")
  // Bun serves "ws" from a built-in client that connects natively, without globalThis.WebSocket or fetch, and
  // src/plugin/openai/ws.ts uses it. __esModule makes require("ws") return the guarded class, as the real one does.
  const ws = await import("ws")
  const socket = wrapSocket(ws.default, guard, "ws")
  mock.module("ws", () => ({ __esModule: true, ...ws, default: socket, WebSocket: socket }))
  return guard
}

export function create(options: { log: string }) {
  const seen = new Set<string>()
  return {
    // Returns the error for a blocked host; logs any other non-loopback host the first time it is seen.
    check(kind: string, input: unknown) {
      const name = host(input)
      if (!name || loopback(name)) return undefined
      const matched = rule(name)
      if (matched) return new BlockedError(kind, name, matched)
      if (seen.has(name)) return undefined
      seen.add(name)
      fs.mkdirSync(path.dirname(options.log), { recursive: true })
      fs.appendFileSync(options.log, name + "\n")
      return undefined
    },
    // Moves a non-empty log to target and returns target; returns undefined when no host was logged.
    finish(target: string) {
      if (!fs.statSync(options.log, { throwIfNoEntry: false })?.size) return undefined
      fs.renameSync(options.log, target)
      return target
    },
  }
}

// A Proxy keeps the original's own properties (Bun's fetch.preconnect) and its return value for allowed hosts.
export function wrapFetch<T extends (input: string | URL | Request, ...rest: never[]) => Promise<unknown>>(
  original: T,
  guard: Guard,
) {
  return new Proxy(original, {
    apply(target, self, args) {
      const error = guard.check("fetch", args[0])
      if (error) return Promise.reject(error)
      return Reflect.apply(target, self, args)
    },
  })
}

// A Proxy keeps statics, instanceof and subclassing working; a static that points at the class itself
// (ws exports WebSocket.WebSocket) points at the guarded class instead.
export function wrapSocket<T extends object>(original: T, guard: Guard, kind: string): T {
  const guarded: T = new Proxy(original, {
    construct(target, args, newTarget) {
      const error = guard.check(kind, args[0])
      if (error) throw error
      return Reflect.construct(target as new (...args: unknown[]) => object, args, newTarget)
    },
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      return value === target ? guarded : value
    },
  })
  return guarded
}

export function rule(host: string) {
  if (host === "praex.ai") return "praex.ai"
  if (host.endsWith(".praex.ai")) return "*.praex.ai"
  if (host.endsWith(".run.app")) return "*.run.app"
  return undefined
}

export function loopback(host: string) {
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

// The hostname fetch or a WebSocket would connect to, as the URL parser sees it: lower case, without IPv6
// brackets or a trailing dot. Undefined for input that is not a URL (the original reports that) or has no host.
export function host(input: unknown) {
  const url = URL.parse(input instanceof Request ? input.url : String(input))
  if (!url || url.protocol === "file:") return undefined
  return url.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "") || undefined
}
