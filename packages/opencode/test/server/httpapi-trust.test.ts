// 29 Nov: GET and POST /config/trust (workspace trust). Temp folders only; the trust store is the test
// preload's XDG state folder.
import { afterEach, beforeEach, describe, expect } from "bun:test"
import fs from "fs/promises"
import { Server } from "../../src/server/server"
import { Effect, Fiber } from "effect"
import { ConfigTrust } from "../../src/config/trust"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { it } from "../lib/effect"
import { waitGlobalBusEvent } from "./global-bus"

const app = () => Server.Default().app

const tmpdirEffect = (options: Parameters<typeof tmpdir>[0]) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir(options)),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

const call = (directory: string, init?: RequestInit) =>
  Effect.promise(async () => {
    const response = await app().request("/config/trust", {
      ...init,
      headers: { "content-type": "application/json", "x-opencode-directory": directory },
    })
    return { status: response.status, body: (await response.json()) as ConfigTrust.Info }
  })

let saved: string | undefined
beforeEach(() => {
  saved = process.env.OPENCODE_TRUST_WORKSPACE
  delete process.env.OPENCODE_TRUST_WORKSPACE
})
afterEach(async () => {
  if (saved === undefined) delete process.env.OPENCODE_TRUST_WORKSPACE
  else process.env.OPENCODE_TRUST_WORKSPACE = saved
  await disposeAllInstances()
  await resetDatabase()
})

describe("workspace trust HttpApi", () => {
  it.live(
    "lists what an untrusted project wants, and Trust this folder reloads the instance",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({
        git: true,
        config: { formatter: false, lsp: false, plugin: ["project-plugin"], permission: { bash: "allow" } },
      })
      const root = yield* Effect.promise(() => fs.realpath(tmp.path))

      const before = yield* call(tmp.path)
      expect(before.status).toBe(200)
      expect(before.body).toMatchObject({ root, status: "restricted", decided: false, forced: false })
      expect(before.body.items.map((item) => item.text)).toEqual(["Load the plugin project-plugin", "Change permission rules"])

      const disposed = yield* waitGlobalBusEvent({
        message: "timed out waiting for instance disposal",
        predicate: (event) => event.payload.type === "server.instance.disposed" && event.directory === tmp.path,
      }).pipe(Effect.forkScoped({ startImmediately: true }))
      const chosen = yield* call(tmp.path, { method: "POST", body: JSON.stringify({ trust: true }) })
      expect(chosen.status).toBe(200)
      expect(chosen.body).toMatchObject({ root, status: "trusted", decided: true })
      yield* Fiber.join(disposed)
      expect(ConfigTrust.choice(root)).toBe(true)

      const after = yield* call(tmp.path)
      expect(after.body.status).toBe("trusted")
    }),
  )

  it.live(
    "Keep restricted is saved and stops the notice",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({ git: true, config: { formatter: false, lsp: false, plugin: ["p"] } })
      const chosen = yield* call(tmp.path, { method: "POST", body: JSON.stringify({ trust: false }) })
      expect(chosen.body).toMatchObject({ status: "restricted", decided: true })
      const after = yield* call(tmp.path)
      expect(after.body).toMatchObject({ status: "restricted", decided: true })
    }),
  )

  it.live(
    "a project with nothing to trust reports none",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({ git: true, config: { formatter: false, lsp: false, model: "a/b" } })
      const result = yield* call(tmp.path)
      expect(result.body).toMatchObject({ status: "none", items: [] })
    }),
  )
})
