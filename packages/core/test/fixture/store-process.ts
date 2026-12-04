// One process that opens the local store. Several of these started at the same moment stand in for several
// CLI runs on one machine (see test/database-busy.test.ts).
import { Context, Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { DatabaseMigration } from "@opencode-ai/core/database/migration"

const [mode, filename, startAt] = process.argv.slice(2)
// all processes open the store at the same wall-clock moment
await Bun.sleep(Math.max(0, Number(startAt) - Date.now()))

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(Database.layerFromPath(filename!))
      const { db } = Context.get(context, Database.Service)
      if (mode !== "migrate") return
      yield* DatabaseMigration.applyOnly(db, [
        {
          id: "race_probe",
          up: (tx) =>
            Effect.gen(function* () {
              yield* tx.run(sql`CREATE TABLE race_probe (id INTEGER PRIMARY KEY)`)
              // long enough that every other process has read the list of finished migrations by now
              yield* Effect.sleep(100)
            }),
        },
      ])
    }),
  ),
)
