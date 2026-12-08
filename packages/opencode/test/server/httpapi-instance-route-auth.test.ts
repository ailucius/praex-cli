import { afterEach, describe, expect, test } from "bun:test"
import { ConfigProvider, Layer } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { EventPaths } from "../../src/server/routes/instance/httpapi/groups/event"
import { PtyPaths } from "../../src/server/routes/instance/httpapi/groups/pty"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { ServerAuth } from "../../src/server/auth"
import { PtyID } from "@opencode-ai/core/pty/schema"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

function app(input: { password?: string; username?: string }) {
  const handler = HttpRouter.toWebHandler(
    HttpApiApp.routes.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            OPENCODE_SERVER_PASSWORD: input.password,
            OPENCODE_SERVER_USERNAME: input.username,
          }),
        ),
      ),
    ),
    { disableLogger: true },
  ).handler

  return {
    fetch: (request: Request) => handler(request, HttpApiApp.context),
    request(input: string | URL | Request, init?: RequestInit) {
      return this.fetch(input instanceof Request ? input : new Request(new URL(input, "http://localhost"), init))
    },
  }
}

function basic(username: string, password: string) {
  return ServerAuth.header({ username, password }) ?? ""
}

async function cancelBody(response: Response) {
  await response.body?.cancel().catch(() => {})
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("HttpApi instance route authorization", () => {
  test("requires configured auth before opening the instance event stream", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const server = app({ password: "secret" })
    const headers = { "x-opencode-directory": tmp.path }

    const missing = await server.request(EventPaths.event, { headers })
    await cancelBody(missing)
    expect(missing.status).toBe(401)

    const authed = await server.request(EventPaths.event, {
      headers: { ...headers, authorization: basic("opencode", "secret") },
    })
    await cancelBody(authed)
    expect(authed.status).toBe(200)
  })

  test("requires configured auth before resolving the PTY websocket route", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const server = app({ password: "secret" })
    const route = PtyPaths.connect.replace(":ptyID", PtyID.ascending())
    const headers = { "x-opencode-directory": tmp.path }

    const missing = await server.request(route, { headers })
    await cancelBody(missing)
    expect(missing.status).toBe(401)

    const authed = await server.request(route, {
      headers: { ...headers, authorization: basic("opencode", "secret") },
    })
    await cancelBody(authed)
    expect(authed.status).toBe(404)
  })

  // /api is guarded by the server package's middleware and the legacy routes by this package's. Both read the
  // same ServerAuthConfig, so a client that signs in on one must sign in on the other, legacy "opencode" name included.
  test("/api accepts the same credentials as the legacy routes", async () => {
    const cases: { config: { password: string; username?: string }; accepted: string[]; rejected: string[][] }[] = [
      {
        config: { password: "secret" },
        accepted: ["praex", "opencode"],
        rejected: [
          ["praex", "wrong"],
          ["opencode", "wrong"],
          ["kit", "secret"],
        ],
      },
      {
        config: { password: "secret", username: "praex" },
        accepted: ["praex", "opencode"],
        rejected: [["kit", "secret"]],
      },
      {
        config: { password: "secret", username: "kit" },
        accepted: ["kit"],
        rejected: [
          ["opencode", "secret"],
          ["praex", "secret"],
        ],
      },
    ]
    const status = async (server: ReturnType<typeof app>, path: string, authorization: string) => {
      const response = await server.request(path, { headers: { authorization } })
      await cancelBody(response)
      return response.status
    }

    const seen: string[] = []
    const expected: string[] = []
    for (const item of cases) {
      const server = app(item.config)
      const tried = [
        ...item.accepted.map((username) => ({ username, password: "secret", status: 200 })),
        ...item.rejected.map(([username, password]) => ({ username, password, status: 401 })),
      ]
      for (const credential of tried) {
        const authorization = basic(credential.username, credential.password)
        const row = `server ${item.config.username ?? "(default)"} client ${credential.username}:${credential.password}`
        const legacy = await status(server, "/global/health", authorization)
        const api = await status(server, "/api/health", authorization)
        seen.push(`${row} legacy=${legacy} api=${api}`)
        expected.push(`${row} legacy=${credential.status} api=${credential.status}`)
      }
    }
    expect(seen).toEqual(expected)
  })
})
