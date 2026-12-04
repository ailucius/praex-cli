import { describe, expect, test } from "bun:test"
import { Database as Raw } from "bun:sqlite"
import path from "path"
import { fileURLToPath } from "url"
import { Context, Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { DatabaseBusy } from "@opencode-ai/core/database/busy"
import { layer as bunSqlite } from "@opencode-ai/core/database/sqlite.bun"
import { layer as nodeSqlite } from "@opencode-ai/core/database/sqlite.node"
import { tmpdir } from "./fixture/tmpdir"

// Several CLI processes share one store. A commit that has to reach the disk holds the write lock for as long as
// the disk takes (measured: over 10 s on a loaded disk), which is longer than SQLite's own wait (busy_timeout).
// Here a second connection stands in for the other process and holds the lock past a busy_timeout of 20 ms.

// the CLI runs on bun:sqlite, the desktop app's server on node:sqlite
const drivers = [
  ["bun:sqlite", bunSqlite],
  ["node:sqlite", nodeSqlite],
] as const
type Driver = (typeof drivers)[number][1]

const withStore = <A>(
  driver: Driver,
  filename: string,
  body: (db: Database.Interface["db"]) => Effect.Effect<A, unknown>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(Database.layer.pipe(Layer.provide(driver({ filename }))))
        const { db } = Context.get(context, Database.Service)
        yield* db.run(sql`PRAGMA busy_timeout = 20`)
        yield* db.run(sql`CREATE TABLE busy_probe (id INTEGER PRIMARY KEY, body TEXT)`)
        return yield* body(db)
      }),
    ),
  )

// the query layer wraps the driver's error in an Effect cause: read everything below it
function messages(error: unknown) {
  return Bun.inspect(error, { depth: 10 })
}

function holdWriteLock(filename: string, ms: number) {
  const other = new Raw(filename)
  other.run("begin immediate")
  other.run("insert into busy_probe (body) values ('other')")
  setTimeout(() => {
    other.run("commit")
    other.close()
  }, ms)
}

for (const [name, driver] of drivers)
  describe(`the store while another process holds the write lock (${name})`, () => {
    test("a plain write waits and then succeeds", async () => {
      await using tmp = await tmpdir()
      const filename = path.join(tmp.path, "store.sqlite")
      const rows = await withStore(driver, filename, (db) =>
        Effect.gen(function* () {
          holdWriteLock(filename, 300)
          yield* db.run(sql`insert into busy_probe (body) values ('mine')`)
          return yield* db.all<{ body: string }>(sql`select body from busy_probe order by id`)
        }),
      )
      expect(rows.map((row) => row.body)).toEqual(["other", "mine"])
    })

    test("a write transaction waits at its start and then succeeds", async () => {
      await using tmp = await tmpdir()
      const filename = path.join(tmp.path, "store.sqlite")
      const rows = await withStore(driver, filename, (db) =>
        Effect.gen(function* () {
          holdWriteLock(filename, 300)
          yield* db.transaction(() => db.run(sql`insert into busy_probe (body) values ('mine')`), {
            behavior: "immediate",
          })
          return yield* db.all<{ body: string }>(sql`select body from busy_probe order by id`)
        }),
      )
      expect(rows.map((row) => row.body)).toEqual(["other", "mine"])
    })

    test("when the lock is never released the write fails with a message that says why", async () => {
      await using tmp = await tmpdir()
      const filename = path.join(tmp.path, "store.sqlite")
      const before = DatabaseBusy.settings.patienceMs
      DatabaseBusy.settings.patienceMs = 200
      try {
        const message = await withStore(driver, filename, (db) =>
          Effect.gen(function* () {
            holdWriteLock(filename, 2000)
            return yield* db.run(sql`insert into busy_probe (body) values ('mine')`).pipe(
              Effect.as("no error"),
              Effect.catch((error) => Effect.succeed(messages(error))),
            )
          }),
        )
        expect(message).toContain("The local database is locked by another process")
      } finally {
        DatabaseBusy.settings.patienceMs = before
      }
    })

    test("a failed statement names the SQLite error", async () => {
      await using tmp = await tmpdir()
      const message = await withStore(driver, path.join(tmp.path, "store.sqlite"), (db) =>
        db.run(sql`insert into busy_probe (id, body) values (1, 'a'), (1, 'b')`).pipe(
          Effect.as("no error"),
          Effect.catch((error) => Effect.succeed(messages(error))),
        ),
      )
      expect(message).toContain("Failed to execute statement: ")
      expect(message).toContain("busy_probe.id")
    })
  })

describe("several processes on one store", () => {
  const script = fileURLToPath(new URL("./fixture/store-process.ts", import.meta.url))
  const cwd = fileURLToPath(new URL("..", import.meta.url))

  async function together(mode: "open" | "migrate", filename: string, count: number) {
    const startAt = Date.now() + 1500
    const children = Array.from({ length: count }, () =>
      Bun.spawn([process.execPath, script, mode, filename, String(startAt)], { cwd, stdout: "pipe", stderr: "pipe" }),
    )
    return Promise.all(
      children.map(async (child) => ({ code: await child.exited, stderr: await new Response(child.stderr).text() })),
    )
  }

  test("all of them can create a new store at the same moment", async () => {
    await using tmp = await tmpdir()
    const results = await together("open", path.join(tmp.path, "store.sqlite"), 6)
    expect(results.filter((result) => result.code !== 0).map((result) => result.stderr.slice(-400))).toEqual([])
  }, 60_000)

  test("a new migration runs once when all of them start at the same moment", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "store.sqlite")
    expect((await together("open", filename, 1))[0]?.code).toBe(0)
    const results = await together("migrate", filename, 6)
    expect(results.filter((result) => result.code !== 0).map((result) => result.stderr.slice(-400))).toEqual([])
    const check = new Raw(filename, { readonly: true })
    expect(check.query("select count(*) as n from migration where id = 'race_probe'").get()).toEqual({ n: 1 })
    check.close()
  }, 60_000)
})
