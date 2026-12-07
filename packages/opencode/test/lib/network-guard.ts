export * as NetworkGuard from "./network-guard"

// Test-only network guard, installed first thing by test/preload.ts, and by test/lib/network-guard-preload.ts in
// the CLI processes tests spawn.
// - Requests to production hosts (praex.ai, *.praex.ai, *.run.app) fail at once with BlockedError: no DNS lookup,
//   no connection. Point such a test at a local fake server instead (test/lib/llm-server.ts). Each refusal is also
//   logged as "refused <host>", because code under test often catches the error and carries on silently.
// - Every other non-local host is logged, once per host, so a later deny-all can be sized.
// - A test that reaches or refuses hosts on purpose sends those lines to a log of its own (divert, or the child's
//   logEnv), so the run's log, and the line test/preload.ts prints at the end, show only what nobody meant to send.
// Matching is on the parsed hostname only, never on a substring of the whole URL.
// Limits, what the guard does not see:
// - Redirects are not re-checked, only the first URL. A custom domain or CNAME pointing at Cloud Run is not caught:
//   the rules match host names, not where they resolve.
// - Only fetch, WebSocket and an import of "ws" are wrapped. Bun.fetch and node http, https and net are not (src
//   sends nothing through them today), and require("ws") in a spawned child is open.
// - A test that replaces globalThis.fetch without restoring it, or calls mock.module("ws"), removes the guard.
// - A nested `bun test` run (test/mcp/reconnect-real.test.ts) logs to its own data folder, not to this run's log.
import fs from "fs"
import path from "path"
import { mock } from "bun:test"

// Guard-only preload for spawned CLI processes, which skip test/preload.ts. Start them with bunArgs.
export const preload = path.join(import.meta.dir, "network-guard-preload.ts")

// Bun arguments that run entry with the guard: `bun --preload <preload> ...flags <entry>`; append the CLI's own
// arguments after these. Not `bun run --preload`: Bun 1.4.5 silently drops that flag when the working folder's
// bunfig.toml has its own top-level preload, as packages/opencode does. `bun --preload` runs the bunfig preload
// and then this one, in any folder.
export function bunArgs(entry: string, ...flags: string[]) {
  return ["--preload", preload, ...flags, entry]
}
// Carries the parent's log path to guarded children, which append their hosts to it.
export const logEnv = "OPENCODE_TEST_NETWORK_LOG"
// Set on globalThis by install (to the guard), so a spawned script can refuse to run unguarded.
export const marker = Symbol.for("opencode.test.network-guard")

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

// Guards this process and exports the log path to every child that inherits the environment.
export async function install(options: { log?: string }) {
  const guard = create(options)
  if (options.log) process.env[logEnv] = options.log
  globalThis.fetch = wrapFetch(globalThis.fetch, guard)
  globalThis.WebSocket = wrapSocket(globalThis.WebSocket, guard, "WebSocket")
  // Bun serves "ws" from a built-in client that connects natively, without globalThis.WebSocket or fetch, and
  // src/plugin/openai/ws.ts uses it. __esModule makes require("ws") return the guarded class, as the real one does
  // (under bun test; in a spawned process the mock covers import, which is what src uses, but not require).
  const ws = await import("ws")
  const socket = wrapSocket(ws.default, guard, "ws")
  mock.module("ws", () => ({ __esModule: true, ...ws, default: socket, WebSocket: socket }))
  Reflect.set(globalThis, marker, guard)
  return guard
}

// The guard install() put on this process, if any.
export function installed(): Guard | undefined {
  const guard = Reflect.get(globalThis, marker)
  return typeof guard === "object" && guard !== null ? (guard as Guard) : undefined
}

// Without a log, blocked hosts are still refused and nothing is logged.
export function create(options: { log?: string }) {
  let log = options.log
  // Lines already written, per log file: a line written while diverted must not keep it out of the run's log later.
  const seen = new Map<string, Set<string>>()
  const record = (line: string) => {
    if (!log) return
    const written = seen.get(log) ?? new Set<string>()
    seen.set(log, written)
    if (written.has(line)) return
    written.add(line)
    fs.mkdirSync(path.dirname(log), { recursive: true })
    fs.appendFileSync(log, line + "\n")
  }
  return {
    // Writes this process's log lines to target instead until the returned function is called. For tests that reach
    // or refuse hosts on purpose: the run's log then shows only what nobody meant to send.
    divert(target: string) {
      const previous = log
      log = target
      return () => {
        log = previous
      }
    },
    // Returns the error for a blocked host and logs it as "refused <host>", since the caller may catch the error
    // silently; logs any other non-local host as "<host>". Each line once per process.
    check(kind: string, input: unknown) {
      const name = host(input)
      if (!name || local(name)) return undefined
      const matched = rule(name)
      if (matched) {
        record("refused " + name)
        return new BlockedError(kind, name, matched)
      }
      record(name)
      return undefined
    },
    // Moves a non-empty log to target, one line per host or refusal (children append to the same log), and returns
    // target; returns undefined when nothing was logged.
    finish(target: string) {
      if (!options.log || !fs.existsSync(options.log)) return undefined
      const hosts = new Set(fs.readFileSync(options.log, "utf8").split("\n").filter(Boolean))
      fs.rmSync(options.log)
      if (hosts.size === 0) return undefined
      fs.writeFileSync(target, [...hosts].join("\n") + "\n")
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

// Loopback plus the any-addresses 0.0.0.0 and ::, which a client reaches only on this machine.
export function local(host: string) {
  return ["localhost", "::1", "0.0.0.0", "::"].includes(host) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

// The hostname fetch or a WebSocket would connect to, as the URL parser sees it: lower case, without IPv6
// brackets or a trailing dot. A Request, or any object with a url (Bun's fetch also takes a plain { url }), is read
// by its url. Undefined for input that is not a URL (the original reports that) or has no host.
export function host(input: unknown) {
  const target = typeof input === "object" && input !== null && "url" in input && input.url != null ? input.url : input
  const url = URL.parse(String(target))
  if (!url || url.protocol === "file:") return undefined
  const name = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1")
  return name.replace(/\.+$/, "") || undefined
}
