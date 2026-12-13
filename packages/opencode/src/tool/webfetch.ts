import { lookup } from "node:dns/promises"
import { isIP } from "node:net"
import { Effect, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import { Parser } from "htmlparser2"
import * as Tool from "./tool"
import TurndownService from "turndown"
import DESCRIPTION from "./webfetch.txt"
import { isImageAttachment } from "@/util/media"

const MAX_RESPONSE_SIZE = 5 * 1024 * 1024 // 5MB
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

const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "metadata", "169.254.169.254", "169.254.170.2", "100.100.100.200", "fd00:ec2::254"])

function isLinkLocalOrMetadataIp(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/^::ffff:/, "")
  if (lower === "0.0.0.0" || lower === "::" || lower === "fd00:ec2::254") return true
  if (lower.startsWith("169.254.") || lower.startsWith("fe80:") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return true
  return false
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/^::ffff:/, "")
  if (isLinkLocalOrMetadataIp(lower)) return true
  if (lower === "::1" || lower.startsWith("127.") || lower.startsWith("10.") || lower.startsWith("192.168.") || lower.startsWith("fc") || lower.startsWith("fd")) return true
  const m172 = /^172\.(\d+)\./.exec(lower)
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true
  const m100 = /^100\.(\d+)\./.exec(lower)
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true
  return false
}

/** Block cloud metadata/link-local SSRF unconditionally and block public hostnames resolving to private/loopback IPs (DNS rebinding). */
export async function assertSafeFetchTarget(rawUrl: string): Promise<void> {
  const parsed = new URL(rawUrl)
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (METADATA_HOSTS.has(host) || isLinkLocalOrMetadataIp(host)) {
    throw new Error(`Blocked fetch to restricted metadata/link-local address: ${host}`)
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || isIP(host)) return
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
    const httpOk = HttpClient.filterStatusOk(http)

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

          const request = HttpClientRequest.get(params.url).pipe(HttpClientRequest.setHeaders(headers))

          // Retry with honest UA if blocked by Cloudflare bot detection (TLS fingerprint mismatch)
          const response = yield* httpOk.execute(request).pipe(
            Effect.catchIf(
              (err) =>
                err.reason._tag === "StatusCodeError" &&
                err.reason.response.status === 403 &&
                err.reason.response.headers["cf-mitigated"] === "challenge",
              () =>
                httpOk.execute(
                  HttpClientRequest.get(params.url).pipe(
                    HttpClientRequest.setHeaders({ ...headers, "User-Agent": "opencode" }),
                  ),
                ),
            ),
            Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.die(new Error("Request timed out")) }),
          )

          // Check content length
          const contentLength = response.headers["content-length"]
          if (contentLength && parseInt(contentLength) > MAX_RESPONSE_SIZE) {
            throw new Error("Response too large (exceeds 5MB limit)")
          }

          const arrayBuffer = yield* response.arrayBuffer
          if (arrayBuffer.byteLength > MAX_RESPONSE_SIZE) {
            throw new Error("Response too large (exceeds 5MB limit)")
          }

          const contentType = response.headers["content-type"] || ""
          const mime = contentType.split(";")[0]?.trim().toLowerCase() || ""
          const title = `${params.url} (${contentType})`

          if (isImageAttachment(mime)) {
            const base64Content = Buffer.from(arrayBuffer).toString("base64")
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

          const content = new TextDecoder().decode(arrayBuffer)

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
