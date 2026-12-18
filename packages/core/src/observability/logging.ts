import { Effect, Formatter, Logger, type LogLevel } from "effect"
import { appendFileSync, mkdirSync } from "fs"
import path from "path"
import { Global } from "../global"
import { runID } from "./shared"

function formatter(id: string = runID) {
  return Logger.map(Logger.formatStructured, (output) => {
    const messages = Array.isArray(output.message) ? output.message : [output.message]
    return [
      ["timestamp", output.timestamp],
      ["level", output.level],
      ["run", id],
      ...messages.flatMap((value) => (plain(value) ? flatten(value) : [["message", value] as const])),
      ...(output.cause === undefined ? [] : [["cause", output.cause] as const]),
      ...flatten(output.spans),
      ...flatten(output.annotations),
    ]
      .map(([key, value]) => `${key}=${format(value)}`)
      .join(" ")
  })
}

function flatten(
  input: Record<string, unknown>,
  prefix = "",
  seen = new WeakSet<object>(),
): Array<readonly [string, unknown]> {
  if (seen.has(input)) return [[prefix, "[Circular]"]]
  seen.add(input)
  const entries = Object.entries(input)
  if (entries.length === 0 && prefix) return [[prefix, input]]
  return entries.flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key
    return plain(value) ? flatten(value, path, seen) : [[path, value] as const]
  })
}

function plain(input: unknown): input is Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false
  const prototype = Object.getPrototypeOf(input)
  return prototype === Object.prototype || prototype === null
}

function format(input: unknown) {
  const value = typeof input === "string" ? input : Formatter.format(input)
  return /^[^\s="\\]+$/.test(value) ? value : JSON.stringify(value)
}

// 12-18: lines wait here, per file, and are appended once a second, when the logger's scope closes and when
// the process exits. The library's own file logger also writes once a second but only flushes its last batch
// when its scope closes, and the CLI ends with process.exit() without closing its runtimes: every run lost its
// last second of log (in a headless run that is the final verification verdict and "exiting loop").
const pending = new Map<string, string[]>()
let armed = false

export function flushSync() {
  for (const [file, lines] of pending) {
    if (lines.length === 0) continue
    const text = lines.join("\n") + "\n"
    lines.length = 0
    try {
      appendFileSync(file, text)
    } catch {
      // a log that cannot be written must not take the program down with it
    }
  }
}

export function fileLogger(file = path.join(Global.Path.log, "praex.log"), id: string = runID) {
  return Effect.gen(function* () {
    const format = formatter(id)
    const lines = pending.get(file) ?? []
    if (!pending.has(file)) {
      pending.set(file, lines)
      try {
        mkdirSync(path.dirname(file), { recursive: true })
      } catch {}
    }
    if (!armed) {
      armed = true
      // Once a second, not on every line: writing each line at once costs CPU on a busy run.
      setInterval(flushSync, 1000).unref()
      process.on("exit", flushSync)
    }
    yield* Effect.addFinalizer(() => Effect.sync(flushSync))
    return Logger.make<unknown, void>((options) => {
      lines.push(format.log(options))
    })
  })
}

const stderrLogger = Logger.make((options) => process.stderr.write(formatter().log(options) + "\n"))

export function minimumLogLevel() {
  const value = process.env.OPENCODE_LOG_LEVEL?.toUpperCase()
  const levels = {
    DEBUG: "Debug",
    INFO: "Info",
    WARN: "Warn",
    ERROR: "Error",
  } as const satisfies Record<string, LogLevel.LogLevel>
  return value && value in levels ? levels[value as keyof typeof levels] : levels.INFO
}

export function loggers() {
  return process.env.OPENCODE_PRINT_LOGS === "1" ? [fileLogger(), stderrLogger] : [fileLogger()]
}

export * as Logging from "./logging"
