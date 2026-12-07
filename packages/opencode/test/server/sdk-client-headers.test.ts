import { describe, expect, test } from "bun:test"
import { createOpencodeClient as createV1Client } from "@opencode-ai/sdk/client"
import { createOpencodeClient as createV2Client } from "@opencode-ai/sdk/v2"

// The client must keep the caller's headers in every form `headers` accepts, whether or not it adds
// its own routing headers for `directory` or `experimental_workspaceID`.
const forms = {
  object: () => ({ "x-custom": "kept" }),
  Headers: () => new Headers({ "x-custom": "kept" }),
  "array of pairs": (): [string, string][] => [["x-custom", "kept"]],
}

const routings = {
  "no routing": {},
  directory: { directory: "/tmp/sdk headers" },
  workspace: { experimental_workspaceID: "wrk_sdk_headers" },
} satisfies Record<string, { directory?: string; experimental_workspaceID?: string }>

// Records each request instead of sending it; the .invalid host is never contacted.
function capture() {
  const requests: Request[] = []
  const fetch = Object.assign(
    async (request: RequestInfo | URL, init?: RequestInit) => {
      const recorded = request instanceof Request ? request : new Request(request, init)
      requests.push(recorded)
      const body = recorded.method === "GET" ? "[]" : "{}"
      return new Response(body, { headers: { "content-type": "application/json" } })
    },
    { preconnect: globalThis.fetch.preconnect },
  ) satisfies typeof globalThis.fetch
  return { requests, fetch }
}

function expectRouted(request: Request, routing: { directory?: string; experimental_workspaceID?: string }) {
  const url = new URL(request.url)
  expect(request.headers.get("x-custom")).toBe("kept")
  expect(request.headers.get("0")).toBeNull()
  expect(url.searchParams.get("directory")).toBe(routing.directory ?? null)
  expect(url.searchParams.get("workspace")).toBe(routing.experimental_workspaceID ?? null)
}

// Requests other than GET and HEAD keep the routing values as headers (the query rewrite is GET only),
// so they must arrive next to the caller's own header.
function expectRoutingHeaders(request: Request, routing: { directory?: string; experimental_workspaceID?: string }) {
  expect(request.method).toBe("POST")
  expect(request.headers.get("x-custom")).toBe("kept")
  expect(request.headers.get("0")).toBeNull()
  expect(request.headers.get("x-opencode-directory")).toBe(
    routing.directory === undefined ? null : encodeURIComponent(routing.directory),
  )
  expect(request.headers.get("x-opencode-workspace")).toBe(routing.experimental_workspaceID ?? null)
}

describe("sdk client headers", () => {
  for (const [form, headers] of Object.entries(forms)) {
    for (const [name, routing] of Object.entries(routings)) {
      test(`v2 keeps ${form} headers with ${name}`, async () => {
        const { requests, fetch } = capture()
        const client = createV2Client({ baseUrl: "http://sdk-headers.invalid", fetch, headers: headers(), ...routing })
        await client.session.list()
        expect(requests).toHaveLength(1)
        expectRouted(requests[0], routing)
      })
    }

    for (const [name, routing] of Object.entries({ "no routing": {}, directory: routings.directory })) {
      test(`v1 keeps ${form} headers with ${name}`, async () => {
        const { requests, fetch } = capture()
        const client = createV1Client({ baseUrl: "http://sdk-headers.invalid", fetch, headers: headers(), ...routing })
        await client.session.list()
        expect(requests).toHaveLength(1)
        expectRouted(requests[0], routing)
      })
    }

    test(`v2 POST keeps ${form} headers next to the directory and workspace headers`, async () => {
      const { requests, fetch } = capture()
      const routing = { ...routings.directory, ...routings.workspace }
      const client = createV2Client({ baseUrl: "http://sdk-headers.invalid", fetch, headers: headers(), ...routing })
      await client.session.create()
      expect(requests).toHaveLength(1)
      expectRoutingHeaders(requests[0], routing)
    })

    test(`v1 POST keeps ${form} headers next to the directory header`, async () => {
      const { requests, fetch } = capture()
      const routing = routings.directory
      const client = createV1Client({ baseUrl: "http://sdk-headers.invalid", fetch, headers: headers(), ...routing })
      await client.session.create()
      expect(requests).toHaveLength(1)
      expectRoutingHeaders(requests[0], routing)
    })
  }
})
