import { describe, expect, test } from "bun:test"

const configPath = "../vite.config.ts"

async function loadViteConfig(tag: string, overrides: Record<string, string | undefined>) {
  const keys = ["PRAEX_SOURCEMAPS", "SENTRY_AUTH_TOKEN", "SENTRY_ORG", "SENTRY_PROJECT"] as const
  const saved = new Map<string, string | undefined>()
  for (const key of keys) {
    saved.set(key, process.env[key])
    delete process.env[key]
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    const mod = (await import(`${configPath}?${tag}=1`)) as { default: { build?: { sourcemap?: boolean } } }
    return mod.default
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe("app vite build sourcemaps", () => {
  test("defaults build.sourcemap to false when no sourcemap or Sentry env is set", async () => {
    const config = await loadViteConfig("default-off", {})
    expect(config.build?.sourcemap).toBe(false)
  })

  test("enables build.sourcemap when PRAEX_SOURCEMAPS=1", async () => {
    const config = await loadViteConfig("praex-sourcemaps-on", { PRAEX_SOURCEMAPS: "1" })
    expect(config.build?.sourcemap).toBe(true)
  })

  test("enables build.sourcemap when SENTRY_AUTH_TOKEN is set", async () => {
    const config = await loadViteConfig("sentry-token-on", { SENTRY_AUTH_TOKEN: "test-token" })
    expect(config.build?.sourcemap).toBe(true)
  })
})
