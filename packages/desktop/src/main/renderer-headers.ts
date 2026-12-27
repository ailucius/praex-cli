import { isRendererUrl, RENDERER_HOST, RENDERER_PROTOCOL } from "./renderer-origin"

export const DOCUMENT_POLICY_HEADER = "Document-Policy"
export const JS_CALL_STACKS_DOCUMENT_POLICY = "include-js-call-stacks-in-crash-reports"
export const CSP_HEADER = "Content-Security-Policy"
export const CONTENT_TYPE_OPTIONS_HEADER = "X-Content-Type-Options"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

/** True only for HTTP(S) responses from a local loopback sidecar. */
export function isLocalSidecarUrl(value?: string | null): boolean {
  if (!value || !URL.canParse(value)) return false
  const url = new URL(value)
  if (url.protocol !== "http:" && url.protocol !== "https:") return false
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
}

export function rendererOrigin(devUrl = process.env.ELECTRON_RENDERER_URL): string {
  if (devUrl && URL.canParse(devUrl)) return new URL(devUrl).origin
  return `${RENDERER_PROTOCOL}://${RENDERER_HOST}`
}

export const THEME_PRELOAD_SCRIPT_HASH = "sha256-OUr6p/6mjb5xbREGgVcWDAxL2hRHOqZbLJmRmxQsbs8="

/**
 * Sensible Electron renderer Content Security Policy:
 * - Blocks remote scripts, plugins, base-uri hijacking, and framing
 * - Allows 'wasm-unsafe-eval' for Shiki WASM syntax highlighting
 * - Allows only the exact SHA-256 hash of the inlined oc-theme-preload.js script in prod
 * - Allows 'unsafe-inline' scripts ONLY when running against Vite's dev server for HMR
 */
export function rendererCsp(devUrl = process.env.ELECTRON_RENDERER_URL): string {
  const scriptSrc = devUrl
    ? "'self' 'unsafe-inline' 'wasm-unsafe-eval'"
    : `'self' 'wasm-unsafe-eval' '${THEME_PRELOAD_SCRIPT_HASH}'`
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:*",
    "font-src 'self' data:",
    "media-src 'self' data: blob: http://127.0.0.1:* http://localhost:*",
    "worker-src 'self' blob:",
    "connect-src 'self' http: https: ws: wss: data: blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ")
}

/**
 * Cross-origin isolation for the Pilot page and the files of its speech recognition only: Chromium allows threads in
 * WebAssembly on isolated pages, and with one thread the larger speech model takes three times as long. The other
 * windows stay as they are.
 */
export function isolationHeaders(url: string, devUrl = process.env.ELECTRON_RENDERER_URL): Record<string, string> {
  if (!isRendererUrl(url, false, devUrl)) return {}
  const { pathname, searchParams } = new URL(url)
  const page = pathname.endsWith(".html") && searchParams.get("pilot") === "1"
  if (!page && !/\/((voice|speech)-worker|ort-wasm)[^/]*$/.test(pathname)) return {}
  return {
    ...(page ? { "Cross-Origin-Opener-Policy": "same-origin" } : {}),
    "Cross-Origin-Embedder-Policy": "credentialless",
  }
}

export function upsertHeader(headers: Record<string, any>, name: string, value: string[]) {
  const target = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      headers[key] = value
      return
    }
  }
  headers[name] = value
}

/**
 * Applies response headers for webRequest.onHeadersReceived:
 * - CORS headers are injected strictly for local loopback sidecar responses (never external origins)
 * - CSP, X-Content-Type-Options, and Document-Policy are injected on renderer HTML documents
 */
export function applyResponseHeaders(
  url: string,
  headers: Record<string, any>,
  devUrl = process.env.ELECTRON_RENDERER_URL,
) {
  const renderer = isRendererUrl(url, false, devUrl)
  if (isLocalSidecarUrl(url) && !renderer) {
    upsertHeader(headers, "Access-Control-Allow-Origin", [rendererOrigin(devUrl)])
    upsertHeader(headers, "Access-Control-Allow-Headers", ["*, Authorization"])
    upsertHeader(headers, "Access-Control-Allow-Credentials", ["true"])
  }
  if (isRendererUrl(url, true, devUrl)) {
    upsertHeader(headers, DOCUMENT_POLICY_HEADER, [JS_CALL_STACKS_DOCUMENT_POLICY])
    upsertHeader(headers, CSP_HEADER, [rendererCsp(devUrl)])
    upsertHeader(headers, CONTENT_TYPE_OPTIONS_HEADER, ["nosniff"])
  }
  for (const [name, value] of Object.entries(isolationHeaders(url, devUrl))) upsertHeader(headers, name, [value])
}
