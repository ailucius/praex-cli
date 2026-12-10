// 10 Dec: a scheduled run goes on in its own process, so the session list of another process cannot see its status.
// The run stamps metadata.ended on its session when it is over (the board then stops showing it as working); a plain
// run leaves its session's metadata alone.
import { describe, expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { cliIt } from "../../lib/cli-process"

describe("scheduled run session", () => {
  cliIt.concurrent(
    "a scheduled run marks its session ended; a plain run does not",
    ({ llm, opencode, home }) =>
      Effect.gen(function* () {
        // one database file for the three processes (the test preload gives each its own in-memory one)
        const db = { OPENCODE_DB: path.join(home, "shared.db") }
        yield* llm.text("scheduled reply")
        yield* llm.text("plain reply")
        const before = Date.now()
        const scheduled = yield* opencode.run("hi", { format: "json", env: { ...db, PRAEX_SESSION_SOURCE: "schedule:nightly" } })
        opencode.expectExit(scheduled, 0)
        const plain = yield* opencode.run("hi", { format: "json", env: db })
        opencode.expectExit(plain, 0)
        const info = (result: { stdout: string }) =>
          Effect.gen(function* () {
            const id = opencode.parseJsonEvents(result.stdout)[0]!.sessionID as string
            const out = yield* opencode.spawn(["export", id], { env: db })
            opencode.expectExit(out, 0, "export")
            return (JSON.parse(out.stdout) as { info: { metadata?: Record<string, unknown> } }).info
          })
        const a = yield* info(scheduled)
        expect(a.metadata?.source).toBe("schedule:nightly")
        expect(typeof a.metadata?.ended).toBe("number")
        expect(a.metadata!.ended as number).toBeGreaterThanOrEqual(before)
        const b = yield* info(plain)
        expect(b.metadata?.ended).toBeUndefined()
      }),
    90_000,
  )
})
