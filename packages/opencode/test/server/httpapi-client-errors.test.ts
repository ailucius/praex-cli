import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Exit, JsonSchema, Schema, SchemaRepresentation } from "effect"
import { HttpApi, OpenApi } from "effect/unstable/httpapi"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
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
type OpenApiSpec = {
  readonly paths: Record<string, Record<string, { readonly responses?: Record<string, OpenApiResponse> }>>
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

describe("declared client errors in the OpenAPI document", () => {
  const spec = OpenApi.fromApi(PublicApi) as OpenApiSpec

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
