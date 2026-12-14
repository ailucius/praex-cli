import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import { resolveRendererAssetPath } from "./renderer-origin"

describe("resolveRendererAssetPath", () => {
  const rendererRoot = resolve("/opt/Praex/resources/app.asar/out/renderer")
  const webUiRoot = resolve("/opt/Praex/resources/web-ui")

  test("serves files present in the primary renderer root first", () => {
    const expected = resolve(rendererRoot, "assets/main-abc.js")
    const result = resolveRendererAssetPath(
      "/assets/main-abc.js",
      [rendererRoot, webUiRoot],
      (file) => file === expected || file === resolve(webUiRoot, "assets/main-abc.js"),
    )
    expect(result).toEqual({ file: expected })
  })

  test("falls back to packaged web-ui for deduplicated static assets", () => {
    const expected = resolve(webUiRoot, "assets/Inter.ttf")
    const result = resolveRendererAssetPath(
      "/assets/Inter.ttf",
      [rendererRoot, webUiRoot],
      (file) => file === expected,
    )
    expect(result).toEqual({ file: expected })
  })

  test("never falls back to web-ui for HTML documents", () => {
    const webHtml = resolve(webUiRoot, "index.html")
    const result = resolveRendererAssetPath(
      "/index.html",
      [rendererRoot, webUiRoot],
      (file) => file === webHtml,
    )
    expect(result).toEqual({ file: resolve(rendererRoot, "index.html") })
  })

  test("rejects path traversal, NUL bytes, and malformed encodings before fallback", () => {
    let checkedFallback = false
    const exists = (file: string) => {
      if (file.startsWith(webUiRoot)) checkedFallback = true
      return true
    }

    expect("rejected" in resolveRendererAssetPath("/../secrets.txt", [rendererRoot, webUiRoot], exists)).toBe(true)
    expect("rejected" in resolveRendererAssetPath("/%2e%2e/secrets.txt", [rendererRoot, webUiRoot], exists)).toBe(true)
    expect("rejected" in resolveRendererAssetPath("/assets/../../pkg.json", [rendererRoot, webUiRoot], exists)).toBe(
      true,
    )
    expect("rejected" in resolveRendererAssetPath("/assets/font\0.ttf", [rendererRoot, webUiRoot], exists)).toBe(true)
    expect("rejected" in resolveRendererAssetPath("/%E0%A4%A", [rendererRoot, webUiRoot], exists)).toBe(true)
    expect(checkedFallback).toBe(false)
  })
})
