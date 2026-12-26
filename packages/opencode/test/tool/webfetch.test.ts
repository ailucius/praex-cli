import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import { Agent } from "../../src/agent/agent"
import { Truncate } from "@/tool/truncate"
import { WebFetchTool, allowAlwaysPatterns, assertSafeFetchTarget } from "../../src/tool/webfetch"
import { SessionID, MessageID } from "../../src/session/schema"
import { Tool } from "@/tool/tool"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(FetchHttpClient.layer, Truncate.defaultLayer, Agent.defaultLayer))

const ctx = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_message"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

const withFetch = <A, E, R>(
  fetch: (req: Request) => Response | Promise<Response>,
  fn: (url: URL) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => Bun.serve({ port: 0, fetch })),
    (server) => fn(server.url),
    (server) => Effect.sync(() => server.stop(true)),
  )

const exec = Effect.fn("WebFetchToolTest.exec")(function* (args: Tool.InferParameters<typeof WebFetchTool>) {
  const info = yield* WebFetchTool
  const tool = yield* info.init()
  return yield* tool.execute(args, ctx)
})

describe("tool.webfetch", () => {
  // 26 Dec: a PDF came back as 27,000 tokens of raw bytes, and the page the user asked about was never read.
  for (const [name, type] of [
    ["paper.pdf", "application/pdf"],
    ["unlabelled", "application/octet-stream"],
  ] as const)
    it.instance(`saves a PDF to a file instead of printing its bytes (${type})`, () =>
      Effect.gen(function* () {
        const bytes = new Uint8Array([...Buffer.from("%PDF-1.3\n%"), 0, 255, 254, 1, 2, 3, ...new Array(5000).fill(200)])
        yield* withFetch(
          () => new Response(bytes, { status: 200, headers: { "content-type": type } }),
          (url) =>
            Effect.gen(function* () {
              const result = yield* exec({ url: new URL("/" + name, url).toString(), format: "markdown" })
              expect(result.output.length).toBeLessThan(600)
              expect(result.output).not.toContain("%PDF")
              const file = /saved to (\S+\.pdf)/.exec(result.output)?.[1]
              expect(file).toBeDefined()
              const saved = yield* Effect.promise(() => Bun.file(file!).bytes())
              expect(Buffer.compare(Buffer.from(saved), Buffer.from(bytes))).toBe(0)
              yield* Effect.promise(() => Bun.file(file!).delete())
            }),
        )
      }),
    )

  it.instance("other binary files are named, not printed; text with odd characters still comes through", () =>
    Effect.gen(function* () {
      yield* withFetch(
        (req) =>
          req.url.endsWith("zip")
            ? new Response(new Uint8Array([80, 75, 3, 4, 0, 0, 0, 200, 201]), { headers: { "content-type": "application/zip" } })
            : new Response("naïve café 日本語", { headers: { "content-type": "application/octet-stream" } }),
        (url) =>
          Effect.gen(function* () {
            const zip = yield* exec({ url: new URL("/a.zip", url).toString(), format: "text" })
            expect(zip.output).toContain("not text")
            const file = /saved to (\S+)/.exec(zip.output)?.[1]
            yield* Effect.promise(() => Bun.file(file!.replace(/[.,]$/, "")).delete())
            const text = yield* exec({ url: new URL("/a.txt", url).toString(), format: "text" })
            expect(text.output).toBe("naïve café 日本語")
          }),
      )
    }),
  )

  it.instance("returns image responses as file attachments", () =>
    Effect.gen(function* () {
      const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
      yield* withFetch(
        () => new Response(bytes, { status: 200, headers: { "content-type": "IMAGE/PNG; charset=binary" } }),
        (url) =>
          Effect.gen(function* () {
            const result = yield* exec({ url: new URL("/image.png", url).toString(), format: "markdown" })
            expect(result.output).toBe("Image fetched successfully")
            expect(result.attachments).toBeDefined()
            expect(result.attachments?.length).toBe(1)
            expect(result.attachments?.[0].type).toBe("file")
            expect(result.attachments?.[0].mime).toBe("image/png")
            expect(result.attachments?.[0].url.startsWith("data:image/png;base64,")).toBe(true)
            expect(result.attachments?.[0]).not.toHaveProperty("id")
            expect(result.attachments?.[0]).not.toHaveProperty("sessionID")
            expect(result.attachments?.[0]).not.toHaveProperty("messageID")
          }),
      )
    }),
  )

  it.instance("keeps svg as text output", () =>
    withFetch(
      () =>
        new Response('<svg xmlns="http://www.w3.org/2000/svg"><text>hello</text></svg>', {
          status: 200,
          headers: { "content-type": "image/svg+xml; charset=UTF-8" },
        }),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: new URL("/image.svg", url).toString(), format: "html" })
          expect(result.output).toContain("<svg")
          expect(result.attachments).toBeUndefined()
        }),
    ),
  )

  it.instance("keeps text responses as text output", () =>
    withFetch(
      () =>
        new Response("hello from webfetch", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: new URL("/file.txt", url).toString(), format: "text" })
          expect(result.output).toBe("hello from webfetch")
          expect(result.attachments).toBeUndefined()
        }),
    ),
  )

  it.instance("extracts text from html without scripts or styles", () =>
    withFetch(
      () =>
        new Response(
          "<html><head><style>.hidden{}</style><script>alert('x')</script></head><body>Hello <b>world</b></body></html>",
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        ),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: new URL("/page.html", url).toString(), format: "text" })
          expect(result.output).toBe("Hello world")
          expect(result.attachments).toBeUndefined()
        }),
    ),
  )

  // 5 Dec: "Allow always" on a web fetch saved webfetch "*", so approving one page allowed fetches to every URL
  // (a way out for anything a prompt injection wants to send). It now saves the site. Port of upstream #66000.
  it.instance("Allow always saves the site of the URL, not every URL", () =>
    withFetch(
      () => new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }),
      (url) =>
        Effect.gen(function* () {
          const asked: Array<{ permission: string; patterns: string[]; always: string[] }> = []
          const info = yield* WebFetchTool
          const tool = yield* info.init()
          yield* tool.execute(
            { url: new URL("/docs/page?q=1", url).toString(), format: "text" },
            { ...ctx, ask: (input: any) => Effect.sync(() => void asked.push(input)) },
          )
          expect(asked).toHaveLength(1)
          expect(asked[0].permission).toBe("webfetch")
          expect(asked[0].always).toEqual([url.origin, `${url.origin}/*`])
        }),
    ),
  )

  it.instance("follows safe HTTP redirects manually", () =>
    withFetch(
      (req) => {
        const pathname = new URL(req.url).pathname
        if (pathname === "/start") {
          return new Response(null, { status: 302, headers: { location: "/final" } })
        }
        return new Response("redirected ok", { status: 200, headers: { "content-type": "text/plain" } })
      },
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: new URL("/start", url).toString(), format: "text" })
          expect(result.output).toBe("redirected ok")
        }),
    ),
  )

  it.instance("blocks redirects targeting cloud metadata / SSRF addresses", () =>
    withFetch(
      () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
      (url) =>
        Effect.gen(function* () {
          const exit = yield* exec({ url: new URL("/ssrf", url).toString(), format: "text" }).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("Blocked fetch")
        }),
    ),
  )

  it.instance("blocks redirects to non-HTTP schemes", () =>
    withFetch(
      () => new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } }),
      (url) =>
        Effect.gen(function* () {
          const exit = yield* exec({ url: new URL("/scheme", url).toString(), format: "text" }).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("Blocked redirect")
        }),
    ),
  )

  it.instance("stops after exceeding the maximum of 5 redirect hops", () =>
    withFetch(
      (req) => {
        const hop = Number(new URL(req.url).pathname.replace("/hop/", "")) || 0
        return new Response(null, { status: 302, headers: { location: `/hop/${hop + 1}` } })
      },
      (url) =>
        Effect.gen(function* () {
          const exit = yield* exec({ url: new URL("/hop/0", url).toString(), format: "text" }).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("Too many redirects")
        }),
    ),
  )

  it.instance("aborts streaming responses that exceed the 5MB cap without Content-Length", () =>
    withFetch(
      () => {
        const chunk = new Uint8Array(256 * 1024).fill(65)
        let sent = 0
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= 30) {
              controller.close()
              return
            }
            sent++
            controller.enqueue(chunk)
          },
        })
        return new Response(body, { status: 200, headers: { "content-type": "text/plain" } })
      },
      (url) =>
        Effect.gen(function* () {
          const exit = yield* exec({ url: new URL("/stream-large", url).toString(), format: "text" }).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("Response too large")
        }),
    ),
  )
})

describe("tool.webfetch allowAlwaysPatterns", () => {
  test("saves the site as written, with and without a path", () => {
    expect(allowAlwaysPatterns("https://opencode.ai/docs/x?y#z")).toEqual(["https://opencode.ai", "https://opencode.ai/*"])
    expect(allowAlwaysPatterns("HTTPS://OpenCode.ai:8443")).toEqual(["HTTPS://OpenCode.ai:8443", "HTTPS://OpenCode.ai:8443/*"])
    expect(allowAlwaysPatterns("http://localhost:3000?x=1")).toEqual(["http://localhost:3000", "http://localhost:3000/*"])
  })

  test("a backslash ends the site, as URL parsers end it", () => {
    // fetch() reads the backslash as a slash, so this goes to evil.com
    expect(allowAlwaysPatterns("https://evil.com\\@opencode.ai/x")).toEqual(["https://evil.com", "https://evil.com/*"])
  })

  test("a URL whose site is not plain saves only itself", () => {
    for (const url of ["https://opencode.ai@evil.com/x", "https://opencode.ai\t.evil.com/", "ftp://opencode.ai/x"])
      expect(allowAlwaysPatterns(url)).toEqual([url])
  })

  test("wildcards in an unusual URL save nothing, so Allow always is not offered", () => {
    for (const url of ["https://*/x", "https://*.com/x", "https://opencode.ai@evil.com/x?y"])
      expect(allowAlwaysPatterns(url)).toEqual([])
  })

  test("blocks cloud metadata and link-local SSRF targets", async () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.google.internal./computeMetadata/v1/",
      "http://metadata.goog./",
      "http://metadata./",
      "http://metadata.goog/",
      "http://0.0.0.0/",
      "http://0.1.2.3/",
      "http://100.64.0.1/",
      "http://100.100.100.200/latest/meta-data/",
      "http://[::]/",
      "http://[0:0:0:0:0:0:0:0]/",
      "http://[fe80::1]/",
      "http://[febf:ffff::1]/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://[fd00:0ec2:0:0:0:0:0:0254]/latest/meta-data/",
      // IPv4-mapped IPv6 forms (normalized by URL parser to hex groups ::ffff:a9fe:a9fe etc.)
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
      "http://[0:0:0:0:0:ffff:a9fe:a9fe]/latest/meta-data/",
      "http://[::ffff:0.0.0.0]/",
      "http://[::ffff:0:1]/",
      "http://[::ffff:100.64.0.1]/",
      "http://[::ffff:100.100.100.200]/",
    ]) {
      await expect(assertSafeFetchTarget(url)).rejects.toThrow("Blocked fetch")
    }
  })

  test("blocks redirect transitions from public/non-loopback hosts to loopback, RFC1918, and ULA targets", async () => {
    const publicOrigin = "https://public.example.com/start"
    for (const target of [
      "http://127.0.0.1:8080/admin",
      "http://127.255.255.254/",
      "http://localhost:3000/secret",
      "http://localhost./secret",
      "http://api.localhost:3000/",
      "http://[::1]:8080/",
      "http://[::ffff:127.0.0.1]:8080/",
      "http://[::ffff:7f00:1]/",
      "http://10.0.0.1/internal",
      "http://[::ffff:10.0.0.1]/",
      "http://172.16.0.1/internal",
      "http://172.31.255.254/internal",
      "http://192.168.1.1/router",
      "http://[::ffff:192.168.1.1]/",
      "http://[fc00::1]/internal",
      "http://[fd12:3456:789a::1]/internal",
    ]) {
      await expect(assertSafeFetchTarget(target, { fromUrl: publicOrigin })).rejects.toThrow("Blocked fetch")
    }

    // Non-loopback private host cannot pivot to localhost either
    await expect(
      assertSafeFetchTarget("http://127.0.0.1:8080/", { fromUrl: "http://192.168.1.10/start" }),
    ).rejects.toThrow("Blocked fetch")

    // Loopback-to-loopback redirects remain allowed for local dev servers
    await expect(
      assertSafeFetchTarget("http://127.0.0.1:3000/final", { fromUrl: "http://127.0.0.1:3000/start" }),
    ).resolves.toBeUndefined()
    await expect(
      assertSafeFetchTarget("http://localhost:3000/final", { fromUrl: "http://localhost:3000/start" }),
    ).resolves.toBeUndefined()

    // Direct local fetches to loopback/RFC1918 remain allowed
    await expect(assertSafeFetchTarget("http://127.0.0.1:3000/")).resolves.toBeUndefined()
    await expect(assertSafeFetchTarget("http://[::1]:3000/")).resolves.toBeUndefined()
    await expect(assertSafeFetchTarget("http://192.168.1.50/")).resolves.toBeUndefined()
  })
})
