import { afterEach, describe, expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"
import { Exit, Schema } from "effect"
import { HttpApi, OpenApi } from "effect/unstable/httpapi"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { Server } from "../../src/server/server"
import { PublicApi } from "../../src/server/routes/instance/httpapi/public"
import { FilePaths } from "../../src/server/routes/instance/httpapi/groups/file"
import * as Query from "../../src/server/routes/instance/httpapi/groups/query"
import { WorkspaceRoutingMiddleware } from "../../src/server/routes/instance/httpapi/middleware/workspace-routing"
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

  test("GET /file/content still answers empty text for a missing file", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })

    const response = await get(`${FilePaths.content}?path=missing.txt`, tmp.path)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ type: "text", content: "" })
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

  // A route that declares its own 400 keeps a union, where the public document leaves the
  // InvalidRequestError arm unrenamed; either name stands for the declared routing 400.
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
        ...(noBadRequest || badRequest.includes("BadRequestError") || badRequest.includes("InvalidRequestError")
          ? []
          : [`${route} 400`]),
        ...(responseComponents(responses?.["404"]).includes("NotFoundError") ? [] : [`${route} 404`]),
      ]
    })
    expect(missing).toEqual([])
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
