import { afterEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Exit, JsonSchema, Schema, SchemaRepresentation } from "effect"
import { HttpApi, OpenApi } from "effect/unstable/httpapi"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { Integration } from "@opencode-ai/core/integration"
import { Server } from "../../src/server/server"
import { PublicApi } from "../../src/server/routes/instance/httpapi/public"
import { OpenCodeHttpApi } from "../../src/server/routes/instance/httpapi/api"
import { FilePaths } from "../../src/server/routes/instance/httpapi/groups/file"
import * as Query from "../../src/server/routes/instance/httpapi/groups/query"
import { WorkspaceRoutingMiddleware } from "../../src/server/routes/instance/httpapi/middleware/workspace-routing"
import { SessionID } from "../../src/session/schema"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

type OpenApiSchema = { readonly $ref?: string; readonly anyOf?: readonly OpenApiSchema[] }
type OpenApiResponse = { readonly content?: Record<string, { readonly schema?: OpenApiSchema }> }
type OpenApiParameter = { readonly name: string; readonly schema?: { readonly pattern?: string } }
type OpenApiSpec = {
  readonly paths: Record<
    string,
    Record<
      string,
      { readonly parameters?: readonly OpenApiParameter[]; readonly responses?: Record<string, OpenApiResponse> }
    >
  >
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

function get(route: string, directory: string) {
  return Server.Default().app.request(route, { headers: { "x-opencode-directory": directory } })
}

function send(method: string, route: string, directory: string) {
  return Server.Default().app.request(route, { method, headers: { "x-opencode-directory": directory } })
}

// Runs a GET and keeps what the server printed meanwhile, so a test can check what an answer logged.
async function getWithOutput(route: string, directory: string) {
  const output: string[] = []
  const record = (...args: unknown[]) => {
    output.push(args.map((arg) => (typeof arg === "string" ? arg : Bun.inspect(arg))).join(" "))
  }
  const spies = [
    ...(["log", "info", "warn", "error", "debug"] as const).map((name) =>
      spyOn(console, name).mockImplementation(record),
    ),
    ...[process.stdout, process.stderr].map((stream) =>
      spyOn(stream, "write").mockImplementation((chunk: unknown) => {
        output.push(String(chunk))
        return true
      }),
    ),
  ]
  try {
    const response = await get(route, directory)
    return { status: response.status, text: await response.text(), output: output.join("\n") }
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
}

// Component names a response may answer with, whether it is one $ref or a union of them.
function responseComponents(response: OpenApiResponse | undefined) {
  const schema = response?.content?.["application/json"]?.schema
  if (!schema) return []
  return [schema, ...(schema.anyOf ?? [])].flatMap((item) =>
    item.$ref ? [item.$ref.replace("#/components/schemas/", "")] : [],
  )
}

describe("QueryNumber", () => {
  const accepted: Array<[string, number]> = [
    ["0", 0],
    ["5", 5],
    ["-5", -5],
    ["2.5", 2.5],
    ["1e3", 1000],
  ]
  for (const [input, expected] of accepted) {
    test(`decodes ${JSON.stringify(input)}`, () => {
      expect(Schema.decodeUnknownSync(Query.QueryNumber)(input)).toBe(expected)
    })
  }

  for (const input of ["", "abc", "NaN", "Infinity", "-Infinity", " "]) {
    test(`rejects ${JSON.stringify(input)}`, () => {
      expect(Exit.isFailure(Schema.decodeUnknownExit(Query.QueryNumber)(input))).toBe(true)
    })
  }
})

describe("client errors on instance routes", () => {
  test("GET /session rejects a number field that is not a finite number", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })

    for (const query of ["limit=abc", "limit=NaN", "start=Infinity"]) {
      const response = await get(`/session?${query}`, tmp.path)
      expect(response.status, query).toBe(400)
    }
    expect((await get("/session?limit=5", tmp.path)).status).toBe(200)
  })

  test("GET /file answers 404 FileNotFoundError for a missing folder", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })

    const response = await get(`${FilePaths.list}?path=gone`, tmp.path)

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ _tag: "FileNotFoundError", path: "gone" })
  })

  test("a path outside the location is a 400 that names no server path", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })

    for (const route of [FilePaths.list, FilePaths.content]) {
      const response = await get(`${route}?path=../..`, tmp.path)
      const text = await response.text()

      expect(response.status, route).toBe(400)
      for (const serverPath of [tmp.path, path.resolve(tmp.path, "../.."), os.tmpdir(), os.homedir()]) {
        if (serverPath === "/") continue
        expect(text, `${route} body names ${serverPath}`).not.toContain(serverPath)
      }
    }
  })

  test("a symlink that points outside the location is the same 400", async () => {
    await using outside = await tmpdir()
    await using tmp = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false },
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "inside"))
        await Bun.write(path.join(outside.path, "secret.txt"), "outside")
        await fs.symlink(outside.path, path.join(dir, "out"))
        await fs.symlink(path.join(outside.path, "secret.txt"), path.join(dir, "secret-link.txt"))
        await fs.symlink(path.join(dir, "inside"), path.join(dir, "inside-link"))
      },
    })

    for (const route of [
      `${FilePaths.list}?path=out`,
      `${FilePaths.content}?path=secret-link.txt`,
      `${FilePaths.content}?path=out/secret.txt`,
    ]) {
      const response = await get(route, tmp.path)
      const text = await response.text()
      expect(response.status, route).toBe(400)
      expect(JSON.parse(text), route).toEqual({
        name: "BadRequest",
        data: { message: "Path escapes the location", kind: "Query" },
      })
      expect(text, route).not.toContain(outside.path)
    }
    // A symlink that stays inside is listed as before.
    expect((await get(`${FilePaths.list}?path=inside-link`, tmp.path)).status).toBe(200)
  })

  test("GET /file/content still answers empty text for a missing file", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })

    const response = await get(`${FilePaths.content}?path=missing.txt`, tmp.path)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ type: "text", content: "" })
  })
})

describe("session ids in the path", () => {
  test("a malformed session id answers the legacy 400 that names it", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })

    for (const [method, route] of [
      ["GET", "/session/not_a_session"],
      ["POST", "/experimental/session/not_a_session/background"],
    ]) {
      const response = await send(method, route, tmp.path)
      expect(response.status, route).toBe(400)
      expect(await response.json(), route).toEqual({
        name: "BadRequest",
        data: { message: "Invalid session id: not_a_session", kind: "Params" },
      })
    }
  })

  // The answers measured before the malformed-id 400 existed: an unknown id still reaches the handler.
  test("a well-formed session id that was never created keeps the handler's answer", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const missing = SessionID.descending()

    const session = await send("GET", `/session/${missing}`, tmp.path)
    expect(session.status).toBe(404)
    expect(await session.json()).toEqual({ name: "NotFoundError", data: { message: `Session not found: ${missing}` } })

    const background = await send("POST", `/experimental/session/${missing}/background`, tmp.path)
    expect(background.status).toBe(200)
    expect(await background.json()).toBe(false)
  })

  // A literal segment after /session/ is a route of its own, not a session id. Each status was measured before the
  // malformed-id 400 existed. A new literal route fails the first check until its status is added here.
  test("every /session/<literal> route answers its own path as before", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const before: Record<string, number> = { "GET /session/status": 200 }

    const literal: string[] = []
    HttpApi.reflect(OpenCodeHttpApi, {
      onGroup: () => {},
      onEndpoint: ({ endpoint }) => {
        const segment = endpoint.path.match(/^\/(?:experimental\/)?session\/([^/]+)/)?.[1]
        if (segment && !segment.startsWith(":")) literal.push(`${endpoint.method} ${endpoint.path}`)
      },
    })
    expect(literal.sort()).toEqual(Object.keys(before).sort())

    for (const route of literal) {
      const [method, path] = route.split(" ")
      expect((await send(method, path, tmp.path)).status, route).toBe(before[route])
      // The router ignores a trailing slash, so the path with one reaches the same route and answers the same.
      // Before, workspace routing read the segment as a session id there and answered 500.
      expect((await send(method, `${path}/`, tmp.path)).status, `${route}/`).toBe(before[route])
    }
  })
})

describe("client mistakes on the /api integration and file routes", () => {
  function post(route: string, directory: string, body: unknown) {
    return Server.Default().app.request(route, {
      method: "POST",
      headers: { "x-opencode-directory": directory, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  }

  test("an unknown integration answers 404 IntegrationNotFoundError on both connect routes", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })

    for (const [route, body] of [
      ["/api/integration/missing/connect/key", { key: "test" }],
      ["/api/integration/missing/connect/oauth", { methodID: "missing", inputs: {} }],
    ] as const) {
      const response = await post(route, tmp.path, body)
      expect(response.status, route).toBe(404)
      expect(await response.json(), route).toEqual({
        _tag: "IntegrationNotFoundError",
        integrationID: "missing",
        message: "Integration not found: missing",
      })
    }
  })

  // The key route stores the key without checking it, so a registered integration answers 204 for any key (measured
  // before the 404 existed). The existence check must let it through.
  test("a registered integration still takes a key", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const list = (await (await get("/api/integration", tmp.path)).json()) as {
      data: Array<{ id: string; methods: Array<{ type: string }> }>
    }
    const known = list.data.find((item) => item.methods.some((method) => method.type === "key"))
    if (!known) throw new Error("no registered integration has a key method")

    const response = await post(`/api/integration/${known.id}/connect/key`, tmp.path, { key: "test" })

    expect(response.status).toBe(204)
  })

  test("an unknown attempt answers 404 IntegrationAttemptNotFoundError; cancelling it answers 204 as before", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const missing = {
      _tag: "IntegrationAttemptNotFoundError",
      attemptID: "con_missing",
      message: "Integration attempt not found: con_missing",
    }

    const status = await get("/api/integration/attempt/con_missing", tmp.path)
    expect(status.status).toBe(404)
    expect(await status.json()).toEqual(missing)

    for (const body of [{}, { code: "1234" }]) {
      const complete = await post("/api/integration/attempt/con_missing/complete", tmp.path, body)
      expect(complete.status, JSON.stringify(body)).toBe(404)
      expect(await complete.json(), JSON.stringify(body)).toEqual(missing)
    }

    // Cancel stays idempotent: an attempt that is gone (finished, expired or never made) is cancelled already.
    expect((await send("DELETE", "/api/integration/attempt/con_missing", tmp.path)).status).toBe(204)
  })

  // The attempt id param takes only ids with the core's prefix. An id the core itself makes must pass it on every
  // attempt route and reach the handler, so a change of the core's prefix fails here instead of turning every real
  // attempt into a 400.
  test("an attempt id made by the core passes the attempt id param on every attempt route", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const attemptID = Integration.AttemptID.create()
    const missing = {
      _tag: "IntegrationAttemptNotFoundError",
      attemptID,
      message: `Integration attempt not found: ${attemptID}`,
    }

    const status = await get(`/api/integration/attempt/${attemptID}`, tmp.path)
    expect(status.status).toBe(404)
    expect(await status.json()).toEqual(missing)
    const complete = await post(`/api/integration/attempt/${attemptID}/complete`, tmp.path, {})
    expect(complete.status).toBe(404)
    expect(await complete.json()).toEqual(missing)
    expect((await send("DELETE", `/api/integration/attempt/${attemptID}`, tmp.path)).status).toBe(204)
  })

  // An integration can have no key method: a config provider with only env names has none, and a plugin can register
  // an OAuth-only one. The core dies on a key for it, so the route answers the 400 an unknown OAuth method gets.
  test("a key for an integration with no key method answers 400 InvalidRequestError", async () => {
    await using tmp = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, provider: { "env-only": { env: ["ENV_ONLY_TEST_KEY"] } } },
    })
    const list = (await (await get("/api/integration", tmp.path)).json()) as {
      data: Array<{ id: string; methods: Array<{ type: string }> }>
    }
    expect(list.data.find((item) => item.id === "env-only")?.methods.map((method) => method.type)).toEqual(["env"])

    const response = await post("/api/integration/env-only/connect/key", tmp.path, { key: "test" })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      _tag: "InvalidRequestError",
      message: "No key method for integration: env-only",
      kind: "integration_method",
    })
  })

  // Attempt ids are made as "con_" plus an identifier. An id without that prefix can never name an attempt, so the
  // param schema rejects it with the 400 a bad param gets on /api.
  test("a malformed attempt id answers 400 on every attempt route", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })

    for (const response of [
      await get("/api/integration/attempt/auth_attemptID", tmp.path),
      await post("/api/integration/attempt/auth_attemptID/complete", tmp.path, {}),
      await send("DELETE", "/api/integration/attempt/auth_attemptID", tmp.path),
    ]) {
      expect(response.status).toBe(400)
      const body = (await response.json()) as { _tag: string; kind: string; message: string }
      expect(body).toMatchObject({ _tag: "InvalidRequestError", kind: "Params" })
      expect(body.message).toContain('"con_"')
      expect(body.message).toContain("auth_attemptID")
    }
  })

  test("a missing file answers 404 PathNotFoundError that names the path as sent", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })

    const response = await get("/api/fs/read/no/such/file.txt", tmp.path)
    const text = await response.text()

    expect(response.status).toBe(404)
    expect(JSON.parse(text)).toEqual({
      _tag: "PathNotFoundError",
      path: "no/such/file.txt",
      message: "Path not found: no/such/file.txt",
    })
    expect(text).not.toContain(tmp.path)
    // A path outside the location never answers this 404: that would tell whether a file exists out there.
    expect((await get("/api/fs/read/..%2Fno-such-file.txt", tmp.path)).status).not.toBe(404)
  })

  // A location with a file, a folder and symlinks, and a folder outside it that some of the links point into.
  async function files() {
    const outside = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "secret.txt"), "outside\n")
      },
    })
    const tmp = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false },
      init: async (dir) => {
        await Bun.write(path.join(dir, "hello.txt"), "hello\n")
        await fs.mkdir(path.join(dir, "somedir"))
        await Bun.write(path.join(dir, "somedir", "inner.txt"), "inner\n")
        await fs.symlink("somedir", path.join(dir, "inside-link"))
        await fs.symlink("hello.txt", path.join(dir, "hello-link.txt"))
        await fs.symlink(outside.path, path.join(dir, "out"))
        await fs.symlink(path.join(outside.path, "secret.txt"), path.join(dir, "secret-link.txt"))
        await fs.symlink(path.join(outside.path, "missing.txt"), path.join(dir, "dangling-link.txt"))
        await fs.symlink("dangling-link.txt", path.join(dir, "chain-link.txt"))
      },
    })
    return {
      tmp,
      outside,
      async [Symbol.asyncDispose]() {
        await tmp[Symbol.asyncDispose]()
        await outside[Symbol.asyncDispose]()
      },
    }
  }

  test("a folder to read or a file to list answers 400 InvalidRequestError that names the path as sent", async () => {
    await using dirs = await files()

    for (const [route, message] of [
      ["/api/fs/read/somedir", "Not a file: somedir"],
      ["/api/fs/read/inside-link", "Not a file: inside-link"],
      ["/api/fs/list?path=hello.txt", "Not a directory: hello.txt"],
      ["/api/fs/list?path=hello-link.txt", "Not a directory: hello-link.txt"],
    ]) {
      const response = await get(route, dirs.tmp.path)
      const text = await response.text()
      expect(response.status, route).toBe(400)
      expect(JSON.parse(text), route).toEqual({ _tag: "InvalidRequestError", message })
      expect(text, route).not.toContain(dirs.tmp.path)
    }
  })

  test("a path through a file or a missing folder answers 404 PathNotFoundError, like a missing file", async () => {
    await using dirs = await files()

    for (const [route, requested] of [
      ["/api/fs/read/hello.txt/x", "hello.txt/x"],
      ["/api/fs/read/inside-link/missing.txt", "inside-link/missing.txt"],
      ["/api/fs/list?path=hello.txt%2Fx", "hello.txt/x"],
      ["/api/fs/list?path=no-such-dir", "no-such-dir"],
    ]) {
      const response = await get(route, dirs.tmp.path)
      const text = await response.text()
      expect(response.status, route).toBe(404)
      expect(JSON.parse(text), route).toEqual({
        _tag: "PathNotFoundError",
        path: requested,
        message: `Path not found: ${requested}`,
      })
      expect(text, route).not.toContain(dirs.tmp.path)
    }
  })

  // A NUL byte or a name too long names no file, like a missing one: the 404, not a logged 500.
  test("a path with a NUL byte or a name too long answers 404 PathNotFoundError", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const long = "x".repeat(300)

    for (const [route, requested] of [
      ["/api/fs/read/a%00b", "a\u0000b"],
      [`/api/fs/read/${long}`, long],
      ["/api/fs/list?path=a%00b", "a\u0000b"],
      [`/api/fs/list?path=${long}`, long],
    ]) {
      const response = await get(route, tmp.path)
      expect(response.status, route).toBe(404)
      expect(await response.json(), route).toEqual({
        _tag: "PathNotFoundError",
        path: requested,
        message: `Path not found: ${requested}`,
      })
    }
  })

  // One answer for every path that leads outside, whether its target exists or not, so no answer tells what is
  // out there.
  test("a path outside the location answers 400 InvalidRequestError, by .. or by a symlink", async () => {
    await using dirs = await files()
    const sibling = path.basename(dirs.outside.path)

    for (const route of [
      `/api/fs/read/..%2F${sibling}%2Fsecret.txt`,
      `/api/fs/read/..%2F${sibling}%2Fmissing.txt`,
      "/api/fs/read/secret-link.txt",
      "/api/fs/read/dangling-link.txt",
      "/api/fs/read/chain-link.txt",
      "/api/fs/read/out/secret.txt",
      "/api/fs/read/out/missing.txt",
      "/api/fs/list?path=..",
      `/api/fs/list?path=..%2F${sibling}`,
      "/api/fs/list?path=..%2Fno-such-dir",
      `/api/fs/list?path=${encodeURIComponent(dirs.outside.path)}`,
      "/api/fs/list?path=out",
      "/api/fs/list?path=out%2Fmissing",
      "/api/fs/list?path=secret-link.txt",
      "/api/fs/list?path=dangling-link.txt",
    ]) {
      const response = await get(route, dirs.tmp.path)
      const text = await response.text()
      expect(response.status, route).toBe(400)
      expect(JSON.parse(text), route).toEqual({ _tag: "InvalidRequestError", message: "Path escapes the location" })
      expect(text, route).not.toContain(dirs.outside.path)
      expect(text, route).not.toContain(dirs.tmp.path)
    }
  })

  test("a file still reads and a folder still lists, also through a symlink that stays inside", async () => {
    await using dirs = await files()

    for (const [item, content] of [
      ["hello.txt", "hello\n"],
      ["hello-link.txt", "hello\n"],
      ["inside-link/inner.txt", "inner\n"],
    ]) {
      const response = await get(`/api/fs/read/${item}`, dirs.tmp.path)
      expect(response.status, item).toBe(200)
      expect(await response.text(), item).toBe(content)
    }
    for (const [item, listed] of [
      ["somedir", "somedir/inner.txt"],
      ["inside-link", "inside-link/inner.txt"],
    ]) {
      const response = await get(`/api/fs/list?path=${item}`, dirs.tmp.path)
      expect(response.status, item).toBe(200)
      expect(((await response.json()) as { data: Array<{ path: string }> }).data.map((entry) => entry.path)).toEqual([
        listed,
      ])
    }
    expect((await get("/api/fs/list", dirs.tmp.path)).status).toBe(200)
  })

  test("an OAuth method the integration does not have answers 400 InvalidRequestError", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const list = (await (await get("/api/integration", tmp.path)).json()) as {
      data: Array<{ id: string; methods: Array<{ type: string; id?: string }> }>
    }
    const withOAuth = list.data.find((item) => item.methods.some((method) => method.type === "oauth"))
    const withoutOAuth = list.data.find((item) => item.methods.every((method) => method.type !== "oauth"))
    if (!withOAuth || !withoutOAuth) throw new Error("the registered integrations do not cover both cases")
    const known = withOAuth.methods.find((method) => method.type === "oauth")!.id!

    // An unknown id, and another integration's real method id: methods are looked up per integration.
    for (const [integrationID, methodID] of [
      [withOAuth.id, "missing"],
      [withoutOAuth.id, "missing"],
      [withoutOAuth.id, known],
    ]) {
      const response = await post(`/api/integration/${integrationID}/connect/oauth`, tmp.path, {
        methodID,
        inputs: {},
      })
      expect(response.status, `${integrationID}/${methodID}`).toBe(400)
      expect(await response.json(), `${integrationID}/${methodID}`).toEqual({
        _tag: "InvalidRequestError",
        message: `Unknown OAuth method: ${methodID}`,
        kind: "integration_method",
      })
    }
  })

  // A fault is no client mistake. A file or folder the server may not read keeps its logged 500, whether the fault
  // shows in the path check or in the read itself.
  ;(process.platform === "win32" || process.getuid?.() === 0 ? test.skip : test)(
    "a file or folder the server may not read keeps its 500",
    async () => {
      await using tmp = await tmpdir({
        git: true,
        config: { formatter: false, lsp: false },
        init: async (dir) => {
          await Bun.write(path.join(dir, "locked.txt"), "locked\n")
          await fs.chmod(path.join(dir, "locked.txt"), 0o000)
          await fs.mkdir(path.join(dir, "locked"))
          await Bun.write(path.join(dir, "locked", "inner.txt"), "inner\n")
          await fs.chmod(path.join(dir, "locked"), 0o000)
        },
        dispose: (dir) => fs.chmod(path.join(dir, "locked"), 0o755),
      })

      for (const route of [
        "/api/fs/read/locked.txt",
        "/api/fs/read/locked/inner.txt",
        "/api/fs/list?path=locked",
        "/api/fs/list?path=locked%2Finner.txt",
      ]) {
        const { status, text, output } = await getWithOutput(route, tmp.path)
        expect(status, route).toBe(500)
        const body = JSON.parse(text)
        expect(body, route).toMatchObject({ name: "UnknownError" })
        expect(output, route).toContain(body.data.ref)
      }
    },
  )

  // A path that has already left the location is the escape 400 even when a fault follows outside (a folder the
  // server may not search, a symlink loop): a logged 500 there would tell that something exists out there. So is a
  // symlink loop that passes outside, wherever the walk gives up on it, and a path that names something missing
  // outside, or climbs out of something there that is no folder, whatever its text says after. Only a searchable
  // folder outside is followed back in, as the system follows it: a missing file there is the 404, as is one behind a
  // link that climbs out of the location itself with .. and back. A loop that never leaves stays the logged 500, even
  // when its link names the location by an absolute path or climbs out with .. and back.
  test("an outside path that hits a fault outside answers the escape 400 on /api/fs/read and /api/fs/list", async () => {
    await using outside = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "secret.txt"), "secret\n")
        await Bun.write(path.join(dir, "locked", "x.txt"), "x\n")
        await fs.chmod(path.join(dir, "locked"), 0o000)
        await fs.symlink("loop", path.join(dir, "loop"))
        await fs.mkdir(path.join(dir, "open"))
      },
      dispose: (dir) => fs.chmod(path.join(dir, "locked"), 0o755),
    })
    await using tmp = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false },
      init: async (dir) => {
        await Bun.write(path.join(dir, "hello.txt"), "hello\n")
        await fs.symlink(outside.path, path.join(dir, "out"))
        await fs.symlink(path.join(outside.path, "locked", "x.txt"), path.join(dir, "locked-link.txt"))
        await fs.symlink(path.join(outside.path, "loop"), path.join(dir, "loop-link"))
        await fs.symlink(path.join("..", path.basename(dir), "missing.txt"), path.join(dir, "back"))
        // Faults outside on locked-link.txt, then climbs back as text: the fault outside decides.
        const climb = ["locked-link.txt", "..", "..", path.basename(dir), "missing.txt"].join(path.sep)
        await fs.symlink(climb, path.join(dir, "climb-link"))
        // Out of an outside name by .. and back in to missing.txt (and hello.txt, the "2" links): a folder the server
        // may not search (LA), nothing (LB), a searchable folder (LO), a loop (LL), a file (LF). SB climbs out of the
        // location into a missing sibling and back.
        const up = (name: string, end: string) => ["out", name, "..", "..", path.basename(dir), end].join(path.sep)
        for (const [link, name] of [
          ["LA", "locked"],
          ["LB", "absent"],
          ["LO", "open"],
          ["LL", "loop"],
          ["LF", "secret.txt"],
        ]) {
          await fs.symlink(up(name, "missing.txt"), path.join(dir, link))
          await fs.symlink(up(name, "hello.txt"), path.join(dir, `${link}2`))
        }
        await fs.symlink(["..", "ghost", "..", path.basename(dir), "missing.txt"].join(path.sep), path.join(dir, "SB"))
        // Loops that pass outside: two links (a, b), and three (c1, c2, c3) with two of them inside.
        await fs.symlink(path.join(outside.path, "b"), path.join(dir, "a"))
        await fs.symlink(path.join(outside.path, "c2"), path.join(dir, "c1"))
        await fs.symlink("c1", path.join(dir, "c3"))
        // Loops that never leave.
        await fs.symlink("self", path.join(dir, "self"))
        await fs.symlink(path.join(dir, "abs-self"), path.join(dir, "abs-self"))
        await fs.symlink(path.join("..", path.basename(dir), "climb-self"), path.join(dir, "climb-self"))
      },
    })
    await fs.symlink(tmp.path, path.join(outside.path, "back-in"))
    await fs.symlink(path.join(tmp.path, "a"), path.join(outside.path, "b"))
    await fs.symlink(path.join(tmp.path, "c3"), path.join(outside.path, "c2"))
    // Mode 000 stops neither root nor Windows, so the permission shapes run only where mode 000 holds.
    const permissionsHold = process.platform !== "win32" && process.getuid?.() !== 0
    const shapes = [
      "out/secret.txt",
      "out/missing.txt",
      "out/locked",
      ...(permissionsHold
        ? ["out/locked/x.txt", "out/locked/missing.txt", "locked-link.txt", "climb-link", "LA", "LA2"]
        : []),
      "out/loop",
      "loop-link",
      "LB",
      "LB2",
      "LL",
      "LL2",
      "LF",
      "LF2",
      "SB",
      "a",
      "out/b",
      "c1",
      "c3",
      "out/c2",
      "out/back-in/self",
    ]
    const routes = {
      read: (requested: string) => `/api/fs/read/${requested}`,
      list: (requested: string) => `/api/fs/list?path=${encodeURIComponent(requested)}`,
    }

    for (const route of Object.values(routes)) {
      const escape = await getWithOutput(route("out/secret.txt"), tmp.path)
      expect(JSON.parse(escape.text), route("out/secret.txt")).toEqual({
        _tag: "InvalidRequestError",
        message: "Path escapes the location",
      })
      for (const requested of shapes) {
        const { status, text, output } = await getWithOutput(route(requested), tmp.path)
        expect(status, route(requested)).toBe(400)
        expect(text, route(requested)).toBe(escape.text)
        expect(text, route(requested)).not.toContain(outside.path)
        expect(output, route(requested)).not.toContain("ERROR (#")
      }

      for (const requested of ["back", "out/back-in/missing.txt", "LO"]) {
        const { status, text, output } = await getWithOutput(route(requested), tmp.path)
        expect(status, route(requested)).toBe(404)
        expect(JSON.parse(text), route(requested)).toEqual({
          _tag: "PathNotFoundError",
          path: requested,
          message: `Path not found: ${requested}`,
        })
        expect(output, route(requested)).not.toContain("ERROR (#")
      }

      for (const requested of ["self", "abs-self", "climb-self"]) {
        const loop = await getWithOutput(route(requested), tmp.path)
        expect(loop.status, route(requested)).toBe(500)
        expect(loop.output, route(requested)).toContain(JSON.parse(loop.text).data.ref)
      }
    }

    // Through a searchable folder outside and back in, an existing file inside reads, and is no folder to list.
    const read = await getWithOutput(routes.read("LO2"), tmp.path)
    expect(read.status).toBe(200)
    expect(read.text).toBe("hello\n")
    const list = await getWithOutput(routes.list("LO2"), tmp.path)
    expect(list.status).toBe(400)
    expect(JSON.parse(list.text)).toEqual({ _tag: "InvalidRequestError", message: "Not a directory: LO2" })
  })
})

describe("declared client errors in the OpenAPI document", () => {
  const spec = OpenApi.fromApi(PublicApi) as OpenApiSpec

  test("the /api integration and file routes declare their 404s", () => {
    const notFound = (route: string, method: string) =>
      responseComponents(spec.paths[route]?.[method]?.responses?.["404"])
    expect(notFound("/api/integration/{integrationID}/connect/key", "post")).toEqual(["IntegrationNotFoundError"])
    expect(notFound("/api/integration/{integrationID}/connect/oauth", "post")).toEqual(["IntegrationNotFoundError"])
    expect(notFound("/api/integration/attempt/{attemptID}", "get")).toEqual(["IntegrationAttemptNotFoundError"])
    expect(notFound("/api/integration/attempt/{attemptID}/complete", "post")).toEqual([
      "IntegrationAttemptNotFoundError",
    ])
    expect(notFound("/api/integration/attempt/{attemptID}", "delete")).toEqual([])
    expect(notFound("/api/fs/read/*", "get")).toEqual(["PathNotFoundError"])
    expect(notFound("/api/fs/list", "get")).toEqual(["PathNotFoundError"])
  })

  test("the /api file routes declare the 400 for a path of the wrong type or outside the location", () => {
    for (const route of ["/api/fs/read/*", "/api/fs/list"]) {
      expect(responseComponents(spec.paths[route]?.get?.responses?.["400"]), route).toEqual(["InvalidRequestError"])
    }
  })

  test("every attempt route documents the attempt id prefix", () => {
    for (const [route, method] of [
      ["/api/integration/attempt/{attemptID}", "get"],
      ["/api/integration/attempt/{attemptID}/complete", "post"],
      ["/api/integration/attempt/{attemptID}", "delete"],
    ]) {
      const param = spec.paths[route]?.[method]?.parameters?.find((item) => item.name === "attemptID")
      expect(param?.schema?.pattern, `${method} ${route}`).toBe("^con_")
    }
  })

  test("GET /file declares its 404 and the file routes keep their documented 400", () => {
    expect(responseComponents(spec.paths["/file"]?.get?.responses?.["404"])).toContain("FileNotFoundError")
    for (const route of ["/file", "/file/content"]) {
      expect(responseComponents(spec.paths[route]?.get?.responses?.["400"]), route).toEqual(["BadRequestError"])
    }
  })

  test("GET /event declares the routing 400 and 404 with the legacy bodies the middleware sends", () => {
    const responses = spec.paths["/event"]?.get?.responses
    expect(responseComponents(responses?.["400"])).toEqual(["BadRequestError"])
    expect(responseComponents(responses?.["404"])).toEqual(["NotFoundError"])
  })

  // A route that declares its own 400 keeps a union, with the routing 400 as its BadRequestError arm.
  test("every workspace-routed endpoint declares the routing 400 and 404", () => {
    const routed: string[] = []
    HttpApi.reflect(PublicApi, {
      onGroup: () => {},
      onEndpoint: ({ endpoint, middleware }) => {
        if (!Array.from(middleware).some((item) => item.key === WorkspaceRoutingMiddleware.key)) return
        routed.push(`${endpoint.method.toLowerCase()} ${endpoint.path.replace(/:(\w+)\??/g, "{$1}")}`)
      },
    })
    const documented = routed.filter((route) => {
      const [method, url] = route.split(" ")
      return spec.paths[url]?.[method] !== undefined
    })
    expect(documented).toContain("get /event")

    const missing = documented.flatMap((route) => {
      const [method, url] = route.split(" ")
      const responses = spec.paths[url][method].responses
      const badRequest = responseComponents(responses?.["400"])
      // public.ts (normalizeLegacyOperation) drops this one 400 on purpose
      const noBadRequest = route === "post /experimental/console/switch"
      return [
        ...(noBadRequest || badRequest.includes("BadRequestError") ? [] : [`${route} 400`]),
        ...(responseComponents(responses?.["404"]).includes("NotFoundError") ? [] : [`${route} 404`]),
      ]
    })
    expect(missing).toEqual([])
  })
})

describe("one wire shape per documented 400 on the file routes", () => {
  const spec = OpenApi.fromApi(PublicApi) as unknown as {
    readonly paths: Record<string, Record<string, { readonly responses?: Record<string, OpenApiResponse> }>>
    readonly components: { readonly schemas: Record<string, unknown> }
  }

  // Decoder for the body the public document declares for a route's status: its schema plus every
  // component it reaches, read back into an Effect schema.
  function documentedBody(route: string, status: string) {
    const schema = spec.paths[route]?.get?.responses?.[status]?.content?.["application/json"]?.schema
    if (!schema) throw new Error(`${route} documents no ${status} body`)
    const $defs: Record<string, unknown> = {}
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(visit)
      if (!node || typeof node !== "object") return
      const ref = (node as { $ref?: unknown }).$ref
      if (typeof ref === "string" && ref.startsWith("#/components/schemas/")) {
        const name = ref.slice("#/components/schemas/".length)
        if (!(name in $defs)) {
          $defs[name] = spec.components.schemas[name]
          visit($defs[name])
        }
      }
      Object.values(node).forEach(visit)
    }
    visit(schema)
    const document = JsonSchema.fromSchemaOpenApi3_1({ ...schema, $defs } as JsonSchema.JsonSchema)
    return Schema.decodeUnknownExit(
      SchemaRepresentation.toSchema<Schema.Decoder<unknown>>(SchemaRepresentation.fromJsonSchemaDocument(document)),
    )
  }

  test("a path escape answers the 400 body each file route documents, like a bad query does", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })

    for (const route of [FilePaths.list, FilePaths.content]) {
      const decode = documentedBody(route, "400")
      const escape = await get(`${route}?path=../..`, tmp.path)
      const badQuery = await get(route, tmp.path)

      expect(escape.status, route).toBe(400)
      expect(badQuery.status, route).toBe(400)
      const body = await escape.json()
      expect(Exit.isSuccess(decode(body)), `${route} path escape: ${JSON.stringify(body)}`).toBe(true)
      expect(Exit.isSuccess(decode(await badQuery.json())), `${route} missing path`).toBe(true)
      expect(body).toEqual({ name: "BadRequest", data: { message: "Path escapes the location", kind: "Query" } })
    }
  })

  test("the documented 400 body rejects the tagged error shape", () => {
    const decode = documentedBody(FilePaths.list, "400")
    const tagged = { _tag: "InvalidRequestError", message: "Path escapes the location", kind: "Query" }
    expect(Exit.isFailure(decode(tagged))).toBe(true)
  })
})

describe("SDK errors for the file tree", () => {
  // The app's file tree (packages/app src/context/file/list.ts) lists a folder as empty on exactly this shape.
  test("a missing folder throws with status 404 and the FileNotFoundError body as its cause", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const sdk = createOpencodeClient({
      baseUrl: "http://test",
      directory: tmp.path,
      fetch: ((request: Request) => Server.Default().app.fetch(request)) as unknown as typeof fetch,
    })

    const caught = await sdk.file.list({ path: "gone" }, { throwOnError: true }).catch((error: unknown) => error)

    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).cause).toMatchObject({ status: 404, body: { _tag: "FileNotFoundError", path: "gone" } })
  })
})

describe("SDK query numbers", () => {
  test("an omitted optional number stays out of the query string", async () => {
    const urls: URL[] = []
    const sdk = createOpencodeClient({
      baseUrl: "http://test",
      fetch: (async (request: Request) => {
        urls.push(new URL(request.url))
        return Response.json([])
      }) as unknown as typeof fetch,
    })

    await sdk.session.list({ limit: undefined, start: undefined })
    await sdk.experimental.session.list({ start: undefined, cursor: undefined, limit: undefined })
    await sdk.session.messages({ sessionID: "ses_test", limit: undefined })
    await sdk.find.files({ query: "x", limit: undefined })

    expect(urls).toHaveLength(4)
    for (const url of urls) {
      for (const name of ["limit", "start", "cursor"]) {
        expect(url.searchParams.has(name), `${url.pathname} sends ${name}`).toBe(false)
      }
    }
  })
})
