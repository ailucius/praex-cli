import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import {
  applyResponseHeaders,
  CONTENT_TYPE_OPTIONS_HEADER,
  CSP_HEADER,
  DOCUMENT_POLICY_HEADER,
  isLocalSidecarUrl,
  isolationHeaders,
  JS_CALL_STACKS_DOCUMENT_POLICY,
  rendererCsp,
  THEME_PRELOAD_SCRIPT_HASH,
} from "./renderer-headers"

describe("renderer response headers", () => {
  test("recognizes only loopback http(s) URLs as local sidecars", () => {
    expect(isLocalSidecarUrl("http://127.0.0.1:19643/session")).toBe(true)
    expect(isLocalSidecarUrl("http://localhost:4096/global/health")).toBe(true)
    expect(isLocalSidecarUrl("http://[::1]:4096/event")).toBe(true)
    expect(isLocalSidecarUrl("https://api.praex.ai/v1/chat")).toBe(false)
    expect(isLocalSidecarUrl("https://127.0.0.1.evil.example/foo")).toBe(false)
    expect(isLocalSidecarUrl("oc://renderer/index.html")).toBe(false)
    expect(isLocalSidecarUrl("file:///etc/passwd")).toBe(false)
  })

  test("only the Pilot page and its speech files are isolated, so speech recognition can use several threads", () => {
    const page = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless" }
    const script = { "Cross-Origin-Embedder-Policy": "credentialless" }
    expect(isolationHeaders("oc://renderer/index.html?pilot=1")).toEqual(page)
    expect(isolationHeaders("oc://renderer/assets/voice-worker-BvX1.js")).toEqual(script)
    expect(isolationHeaders("oc://renderer/assets/speech-worker-Cq2.js")).toEqual(script)
    expect(isolationHeaders("oc://renderer/assets/ort-wasm-simd-threaded-C2x.mjs")).toEqual(script)
    expect(isolationHeaders("oc://renderer/index.html")).toEqual({})
    expect(isolationHeaders("oc://renderer/assets/main-A1.js")).toEqual({})
    expect(isolationHeaders("https://example.com/index.html?pilot=1")).toEqual({})

    const headers: Record<string, string[]> = {}
    applyResponseHeaders("oc://renderer/index.html?pilot=1", headers, undefined)
    expect(headers["Cross-Origin-Embedder-Policy"]).toEqual(["credentialless"])
  })

  test("scopes CORS headers strictly to local sidecar responses and uses renderer origin", () => {
    const sidecarHeaders: Record<string, string[]> = {}
    applyResponseHeaders("http://127.0.0.1:19643/session", sidecarHeaders, undefined)
    expect(sidecarHeaders["Access-Control-Allow-Origin"]).toEqual(["oc://renderer"])
    expect(sidecarHeaders["Access-Control-Allow-Headers"]).toEqual(["*, Authorization"])
    expect(sidecarHeaders["Access-Control-Allow-Credentials"]).toEqual(["true"])

    const externalHeaders: Record<string, string[]> = {}
    applyResponseHeaders("https://api.praex.ai/v1/models", externalHeaders, undefined)
    expect(externalHeaders["Access-Control-Allow-Origin"]).toBeUndefined()
    expect(externalHeaders["Access-Control-Allow-Headers"]).toBeUndefined()
  })

  test("adds strict CSP and Document-Policy on renderer HTML documents without unsafe-inline in prod", () => {
    const prodHeaders: Record<string, string[]> = {}
    applyResponseHeaders("oc://renderer/index.html", prodHeaders, undefined)
    expect(prodHeaders[DOCUMENT_POLICY_HEADER]).toEqual([JS_CALL_STACKS_DOCUMENT_POLICY])
    expect(prodHeaders[CONTENT_TYPE_OPTIONS_HEADER]).toEqual(["nosniff"])
    expect(prodHeaders[CSP_HEADER]?.[0]).toContain(`script-src 'self' 'wasm-unsafe-eval' '${THEME_PRELOAD_SCRIPT_HASH}'`)
    expect(prodHeaders[CSP_HEADER]?.[0]).not.toContain("script-src 'self' 'unsafe-inline'")
    expect(prodHeaders[CSP_HEADER]?.[0]).not.toContain("http://[::1]:*")
    expect(prodHeaders[CSP_HEADER]?.[0]).toContain("object-src 'none'")
    expect(prodHeaders[CSP_HEADER]?.[0]).toContain("frame-ancestors 'none'")
    expect(prodHeaders["Access-Control-Allow-Origin"]).toBeUndefined()

    const preloadPath = fileURLToPath(new URL("../../../app/public/oc-theme-preload.js", import.meta.url))
    const preloadSource = readFileSync(preloadPath, "utf8").replaceAll("\r\n", "\n")
    const expectedHash = `sha256-${createHash("sha256").update(preloadSource, "utf8").digest("base64")}`
    expect(THEME_PRELOAD_SCRIPT_HASH).toBe(expectedHash)

    const devUrl = "http://localhost:5173/"
    const devHeaders: Record<string, string[]> = {}
    applyResponseHeaders("http://localhost:5173/index.html", devHeaders, devUrl)
    expect(devHeaders[CSP_HEADER]?.[0]).toBe(rendererCsp(devUrl))
    expect(devHeaders[CSP_HEADER]?.[0]).toContain("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'")
    // Dev renderer itself should not receive sidecar CORS headers
    expect(devHeaders["Access-Control-Allow-Origin"]).toBeUndefined()
  })
})
