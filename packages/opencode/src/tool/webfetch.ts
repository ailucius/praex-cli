import { lookup } from "node:dns/promises"
import { isIP } from "node:net"
import { Effect, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { Parser } from "htmlparser2"
import * as Tool from "./tool"
import TurndownService from "turndown"
import DESCRIPTION from "./webfetch.txt"
import { isImageAttachment, sniffAttachmentMime } from "@/util/media"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { TRUNCATION_DIR } from "./truncation-dir"
import { ToolID } from "./schema"

const MAX_RESPONSE_SIZE = 5 * 1024 * 1024 // 5MB
const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const DEFAULT_TIMEOUT = 30 * 1000 // 30 seconds
const MAX_TIMEOUT = 120 * 1000 // 2 minutes

export const Parameters = Schema.Struct({
  url: Schema.String.annotate({ description: "The URL to fetch content from" }),
  format: Schema.Literals(["text", "markdown", "html"])
    .annotate({
      description: "The format to return the content in (text, markdown, or html). Defaults to markdown.",
      default: "markdown",
    })
    .pipe(Schema.withDecodingDefault(Effect.succeed("markdown" as const))),
  timeout: Schema.optional(Schema.Number).annotate({ description: "Optional timeout in seconds (max 120)" }),
})

/**
 * What "Allow always" saves for a fetched URL: its site, so approving one page does not allow every URL
 * (5 Dec, port of upstream opencode #66000; it used to save "*"). Rules match the URL as written, so the site is
 * kept as written, with and without a path. The site ends where URL parsing ends it, including at a backslash,
 * which fetch() reads as a slash. A URL with credentials or whitespace in its site (`https://opencode.ai@evil.com`
 * goes to evil.com) saves only itself. Rules read `*` and `?` as wildcards, so a site with either gets no pattern,
 * and neither does an unusual URL with either: then "Allow always" is not offered.
 */
export function allowAlwaysPatterns(url: string): string[] {
  const origin = /^https?:\/\/[^/\\?#@\s*]+(?=[/\\?#]|$)/i.exec(url)?.[0]
  if (origin) return [origin, `${origin}/*`]
  return /[*?]/.test(url) ? [] : [url]
}

const METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "fd00:ec2::254",
])

const AWS_IMDS_V6 = (0xfd00n << 112n) | (0x0ec2n << 96n) | 0x0254n
const NAT64_WELL_KNOWN_PREFIX = (0x0064n << 80n) | (0xff9bn << 64n)

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]!.replace(/\.+$/, "")
}

function parseIpv4(ip: string): number | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return undefined
  const a = Number(m[1])
  const b = Number(m[2])
  const c = Number(m[3])
  const d = Number(m[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return undefined
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0
}

function parseIpv6(raw: string): bigint | undefined {
  const ip = normalizeHost(raw)
  if (!ip.includes(":")) return undefined
  const halves = ip.split("::")
  if (halves.length > 2) return undefined

  const parseSide = (side: string, allowEmbeddedV4: boolean): number[] | undefined => {
    if (!side) return []
    const parts = side.split(":")
    const groups: number[] = []
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      if (allowEmbeddedV4 && i === parts.length - 1 && part.includes(".")) {
        const v4 = parseIpv4(part)
        if (v4 === undefined) return undefined
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(part)) return undefined
        groups.push(Number.parseInt(part, 16))
      }
    }
    return groups
  }

  let groups: number[]
  if (halves.length === 2) {
    const left = parseSide(halves[0]!, false)
    const right = parseSide(halves[1]!, true)
    if (!left || !right) return undefined
    const missing = 8 - left.length - right.length
    if (missing < 1) return undefined
    groups = [...left, ...new Array<number>(missing).fill(0), ...right]
  } else {
    const all = parseSide(halves[0]!, true)
    if (!all || all.length !== 8) return undefined
    groups = all
  }

  let value = 0n
  for (const g of groups) {
    value = (value << 16n) | BigInt(g)
  }
  return value
}

function embeddedIpv4FromIpv6(v6: bigint): number | undefined {
  const hi96 = v6 >> 32n
  if (hi96 === 0xffffn || hi96 === NAT64_WELL_KNOWN_PREFIX) {
    return Number(v6 & 0xffffffffn)
  }
  return undefined
}

function isRestrictedIpv4(v4: number): boolean {
  // 0.0.0.0/8 (unspecified/current network)
  if (v4 >>> 24 === 0) return true
  // 169.254.0.0/16 (link-local & AWS/GCP/Azure IMDS)
  if (v4 >>> 16 === 0xa9fe) return true
  // 100.64.0.0/10 (CGNAT & Alibaba Cloud metadata 100.100.100.200)
  if (((v4 & 0xffc00000) >>> 0) === 0x64400000) return true
  return false
}

function isLoopbackIpv4(v4: number): boolean {
  return v4 >>> 24 === 127
}

function isPrivateOrLoopbackIpv4(v4: number): boolean {
  if (isRestrictedIpv4(v4) || isLoopbackIpv4(v4)) return true
  // 10.0.0.0/8
  if (v4 >>> 24 === 10) return true
  // 172.16.0.0/12
  if (((v4 & 0xfff00000) >>> 0) === 0xac100000) return true
  // 192.168.0.0/16
  if (v4 >>> 16 === 0xc0a8) return true
  return false
}

function isLinkLocalOrMetadataIp(ip: string): boolean {
  const host = normalizeHost(ip)
  const v4 = parseIpv4(host)
  if (v4 !== undefined) return isRestrictedIpv4(v4)
  const v6 = parseIpv6(host)
  if (v6 === undefined) return false
  // ::/128 (unspecified)
  if (v6 === 0n) return true
  // fd00:ec2::254 (AWS IPv6 IMDS)
  if (v6 === AWS_IMDS_V6) return true
  // fe80::/10 (link-local)
  if (v6 >> 118n === 0x3fan) return true
  // ::ffff:0:0/96 (and NAT64) mapped IPv4
  const mapped = embeddedIpv4FromIpv6(v6)
  if (mapped !== undefined) return isRestrictedIpv4(mapped)
  return false
}

function isLoopbackHost(host: string): boolean {
  const norm = normalizeHost(host)
  if (norm === "localhost" || norm.endsWith(".localhost")) return true
  const v4 = parseIpv4(norm)
  if (v4 !== undefined) return isLoopbackIpv4(v4)
  const v6 = parseIpv6(norm)
  if (v6 === undefined) return false
  if (v6 === 1n) return true
  const mapped = embeddedIpv4FromIpv6(v6)
  return mapped !== undefined ? isLoopbackIpv4(mapped) : false
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  const host = normalizeHost(ip)
  const v4 = parseIpv4(host)
  if (v4 !== undefined) return isPrivateOrLoopbackIpv4(v4)
  const v6 = parseIpv6(host)
  if (v6 === undefined) return false
  if (isLinkLocalOrMetadataIp(host)) return true
  // ::1/128 (loopback)
  if (v6 === 1n) return true
  // fc00::/7 (ULA)
  if (v6 >> 121n === 0x7en) return true
  // ::ffff:0:0/96 (and NAT64) mapped IPv4
  const mapped = embeddedIpv4FromIpv6(v6)
  if (mapped !== undefined) return isPrivateOrLoopbackIpv4(mapped)
  return false
}

function isPrivateOrLoopbackHost(host: string): boolean {
  const norm = normalizeHost(host)
  if (norm === "localhost" || norm.endsWith(".localhost")) return true
  return isPrivateOrLoopbackIp(norm)
}

/**
 * Block cloud metadata/link-local SSRF unconditionally, block public-to-private/loopback redirect transitions,
 * and block public hostnames resolving to private/loopback IPs (DNS rebinding).
 */
export async function assertSafeFetchTarget(rawUrl: string, opts?: { fromUrl?: string }): Promise<void> {
  const parsed = new URL(rawUrl)
  const host = normalizeHost(parsed.hostname)
  if (METADATA_HOSTS.has(host) || isLinkLocalOrMetadataIp(host)) {
    throw new Error(`Blocked fetch to restricted metadata/link-local address: ${host}`)
  }
  if (opts?.fromUrl) {
    const fromHost = normalizeHost(new URL(opts.fromUrl).hostname)
    if (!isLoopbackHost(fromHost) && host !== fromHost && isPrivateOrLoopbackHost(host)) {
      throw new Error(`Blocked fetch: redirect from ${fromHost} to private/loopback address ${host}`)
    }
  }
  if (host === "localhost" || host.endsWith(".localhost") || isIP(host)) return
  try {
    const records = await lookup(host, { all: true })
    for (const r of records) {
      if (isPrivateOrLoopbackIp(r.address)) {
        throw new Error(`Blocked fetch: ${host} resolved to private/internal IP ${r.address}`)
      }
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("Blocked fetch")) throw e
  }
}

export const WebFetchTool = Tool.define(
  "webfetch",
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          if (!params.url.startsWith("http://") && !params.url.startsWith("https://")) {
            throw new Error("URL must start with http:// or https://")
          }
          yield* Effect.tryPromise({
            try: () => assertSafeFetchTarget(params.url),
            catch: (err) => (err instanceof Error ? err : new Error(String(err))),
          })

          yield* ctx.ask({
            permission: "webfetch",
            patterns: [params.url],
            always: allowAlwaysPatterns(params.url),
            metadata: {
              url: params.url,
              format: params.format,
              timeout: params.timeout,
            },
          })

          const timeout = Math.min((params.timeout ?? DEFAULT_TIMEOUT / 1000) * 1000, MAX_TIMEOUT)

          // Build Accept header based on requested format with q parameters for fallbacks
          let acceptHeader = "*/*"
          switch (params.format) {
            case "markdown":
              acceptHeader = "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1"
              break
            case "text":
              acceptHeader = "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1"
              break
            case "html":
              acceptHeader =
                "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1"
              break
            default:
              acceptHeader =
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8"
          }
          const headers = {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
            Accept: acceptHeader,
            "Accept-Language": "en-US,en;q=0.9",
          }

          const fetchOnce = (url: string, hdrs: Record<string, string>) =>
            http
              .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(hdrs)))
              .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }))

          const fetchAndRead = Effect.gen(function* () {
            let currentUrl = params.url
            let response: HttpClientResponse.HttpClientResponse | undefined
            for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
              let res = yield* fetchOnce(currentUrl, headers)
              // Retry with honest UA if blocked by Cloudflare bot detection (TLS fingerprint mismatch)
              if (res.status === 403 && res.headers["cf-mitigated"] === "challenge") {
                res = yield* fetchOnce(currentUrl, { ...headers, "User-Agent": "opencode" })
              }
              if (REDIRECT_STATUSES.has(res.status)) {
                const location = res.headers["location"]
                if (!location) {
                  return yield* Effect.fail(new Error(`Redirect response (${res.status}) missing Location header`))
                }
                if (hop >= MAX_REDIRECTS) {
                  return yield* Effect.fail(new Error(`Too many redirects (exceeded maximum of ${MAX_REDIRECTS})`))
                }
                let nextUrl: string
                try {
                  nextUrl = new URL(location, currentUrl).toString()
                } catch {
                  return yield* Effect.fail(new Error(`Invalid redirect Location URL: ${location}`))
                }
                if (!nextUrl.startsWith("http://") && !nextUrl.startsWith("https://")) {
                  return yield* Effect.fail(new Error(`Blocked redirect to non-HTTP URL: ${nextUrl}`))
                }
                yield* Effect.tryPromise({
                  try: () => assertSafeFetchTarget(nextUrl, { fromUrl: currentUrl }),
                  catch: (err) => (err instanceof Error ? err : new Error(String(err))),
                })
                currentUrl = nextUrl
                continue
              }
              response = yield* HttpClientResponse.filterStatusOk(res)
              break
            }
            if (!response) {
              return yield* Effect.fail(new Error(`Too many redirects (exceeded maximum of ${MAX_REDIRECTS})`))
            }

            // Reject oversized responses up front when Content-Length is declared
            const contentLength = response.headers["content-length"]
            if (contentLength && parseInt(contentLength, 10) > MAX_RESPONSE_SIZE) {
              return yield* Effect.fail(new Error("Response too large (exceeds 5MB limit)"))
            }

            // Stream response bytes with a hard cap so chunked/unbounded bodies cannot OOM the process
            const chunks: Uint8Array[] = []
            let total = 0
            yield* Stream.runForEach(response.stream, (chunk) =>
              Effect.suspend(() => {
                total += chunk.byteLength
                if (total > MAX_RESPONSE_SIZE) {
                  return Effect.fail(new Error("Response too large (exceeds 5MB limit)"))
                }
                chunks.push(chunk)
                return Effect.void
              }),
            ).pipe(
              Effect.catchIf(
                (err): err is HttpClientError.HttpClientError =>
                  HttpClientError.isHttpClientError(err) && err.reason._tag === "EmptyBodyError",
                () => Effect.void,
              ),
            )
            const bytes = new Uint8Array(total)
            let offset = 0
            for (const chunk of chunks) {
              bytes.set(chunk, offset)
              offset += chunk.byteLength
            }
            return { response, bytes }
          })

          const { response, bytes } = yield* fetchAndRead.pipe(
            Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.die(new Error("Request timed out")) }),
          )

          const contentType = response.headers["content-type"] || ""
          const mime = contentType.split(";")[0]?.trim().toLowerCase() || ""
          const title = `${params.url} (${contentType})`

          if (isImageAttachment(mime)) {
            const base64Content = Buffer.from(bytes).toString("base64")
            return {
              title,
              output: "Image fetched successfully",
              metadata: {},
              attachments: [
                {
                  type: "file" as const,
                  mime,
                  url: `data:${mime};base64,${base64Content}`,
                },
              ],
            }
          }

          // 26 Dec: a PDF came back as 27,000 tokens of raw bytes. A file that is not text is saved, and its path returned.
          if (isBinary(bytes)) {
            const pdf = sniffAttachmentMime(bytes, mime) === "application/pdf"
            const ending = pdf ? ".pdf" : (/\.[a-z0-9]{1,8}$/i.exec(new URL(params.url).pathname)?.[0] ?? ".bin")
            const file = path.join(TRUNCATION_DIR, ToolID.ascending() + ending)
            yield* Effect.promise(async () => {
              await mkdir(TRUNCATION_DIR, { recursive: true })
              await writeFile(file, bytes)
            })
            const size = `${Math.max(1, Math.round(bytes.byteLength / 1024))} KB`
            return {
              title,
              output: pdf
                ? `This page is a PDF (${size}), saved to ${file}\nIts text is not shown here. To read it, turn it into text with a tool on this machine, for example: pdftotext -layout "${file}" -\nIf no such tool is installed, look for an HTML version of the page.`
                : `This is a ${mime || "binary"} file (${size}), not text. It was saved to ${file}`,
              metadata: {},
            }
          }

          const content = new TextDecoder().decode(bytes)

          // Handle content based on requested format and actual content type
          switch (params.format) {
            case "markdown":
              if (contentType.includes("text/html")) {
                const markdown = convertHTMLToMarkdown(content)
                return {
                  output: markdown,
                  title,
                  metadata: {},
                }
              }
              return { output: content, title, metadata: {} }

            case "text":
              if (contentType.includes("text/html")) {
                return { output: extractTextFromHTML(content), title, metadata: {} }
              }
              return { output: content, title, metadata: {} }

            case "html":
              return { output: content, title, metadata: {} }

            default:
              return { output: content, title, metadata: {} }
          }
        }).pipe(Effect.orDie),
    }
  }),
)

// A PDF, or a NUL byte near the start of something that is not UTF-16 text.
function isBinary(bytes: Uint8Array) {
  if (sniffAttachmentMime(bytes, "") === "application/pdf") return true
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return false
  return bytes.subarray(0, 8192).includes(0)
}

function extractTextFromHTML(html: string) {
  let text = ""
  let skipDepth = 0

  const parser = new Parser({
    onopentag(name) {
      if (skipDepth > 0 || ["script", "style", "noscript", "iframe", "object", "embed"].includes(name)) {
        skipDepth++
      }
    },
    ontext(input) {
      if (skipDepth === 0) text += input
    },
    onclosetag() {
      if (skipDepth > 0) skipDepth--
    },
  })

  parser.write(html)
  parser.end()

  return text.trim()
}

function convertHTMLToMarkdown(html: string): string {
  const turndownService = new TurndownService({
    headingStyle: "atx",
    hr: "---",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
  })
  turndownService.remove(["script", "style", "meta", "link"])
  return turndownService.turndown(html)
}
