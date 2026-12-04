// Waiting for the store's write lock when another process holds it.
//
// Several processes share one store (two terminals, the desktop app next to the CLI, `run` started by a script).
// SQLite lets one of them write at a time. A commit that has to reach the disk keeps the write lock for as long
// as the disk takes: on a loaded disk that was measured at over 10 seconds, with every other writer waiting.
// SQLite's own wait (busy_timeout) blocks the thread, so it is kept short; after it, the statement asks again here
// with a sleep in between, which leaves the rest of the process running.

export * as DatabaseBusy from "./busy"

import { Effect } from "effect"
import { classifySqliteError, SqlError } from "effect/unstable/sql/SqlError"

/** How long SQLite waits for a lock inside one call (PRAGMA busy_timeout). This wait blocks the thread. */
export const TIMEOUT_MS = 5000

/** How long a statement keeps asking for the lock in total before it fails. */
export const settings = { patienceMs: 60_000 }

const SQLITE_BUSY = 5

/** True for SQLITE_BUSY and its extended codes, as bun:sqlite (`errno`, `code`) and node:sqlite (`errcode`) report it. */
export function isBusy(cause: unknown) {
  if (!cause || typeof cause !== "object") return false
  const error = cause as { errno?: unknown; errcode?: unknown; code?: unknown }
  const numeric = typeof error.errno === "number" ? error.errno : error.errcode
  if (typeof numeric === "number") return (numeric & 0xff) === SQLITE_BUSY
  return typeof error.code === "string" && error.code.startsWith("SQLITE_BUSY")
}

function detail(cause: unknown) {
  const message = (cause as { message?: unknown } | null | undefined)?.message
  return typeof message === "string" && message.length > 0 ? message : undefined
}

/**
 * Runs one statement. When another process holds the lock it asks again until `settings.patienceMs` has passed.
 *
 * Asking again is only right while no transaction is open on this connection: then the statement has done nothing
 * yet (a plain statement, or the `begin` of a transaction). Inside an open transaction the caller has to start the
 * whole transaction again, so the error is passed on.
 */
export function execute<A>(input: {
  /** true while a transaction is open on this connection */
  inTransaction: () => boolean
  run: () => A
}): Effect.Effect<A, SqlError> {
  return Effect.suspend(() => {
    const started = Date.now()
    const attempt = (pause: number): Effect.Effect<A, SqlError> => {
      try {
        return Effect.succeed(input.run())
      } catch (cause) {
        const busy = isBusy(cause)
        if (busy && !input.inTransaction() && Date.now() - started < settings.patienceMs)
          return Effect.flatMap(Effect.sleep(pause), () => attempt(Math.min(pause * 2, 200)))
        const text = detail(cause)
        return Effect.fail(
          new SqlError({
            reason: classifySqliteError(cause, {
              message: busy
                ? `The local database is locked by another process (waited ${Math.round((Date.now() - started) / 1000)} s)`
                : text
                  ? `Failed to execute statement: ${text}`
                  : "Failed to execute statement",
              operation: "execute",
            }),
          }),
        )
      }
    }
    return attempt(20)
  })
}
