import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Configuration } from "electron-builder"

const packageDir = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(packageDir, "../..")

const channels = [
  { channel: "dev", appId: "ai.praex.desktop.dev", productName: "Praex Dev" },
  { channel: "beta", appId: "ai.praex.desktop.beta", productName: "Praex Beta" },
  { channel: "prod", appId: "ai.praex.desktop", productName: "Praex" },
] as const

async function load(channel: string, tag: string) {
  const previous = process.env.OPENCODE_CHANNEL
  process.env.OPENCODE_CHANNEL = channel
  const module = await import(`./electron-builder.config.ts?${tag}=${channel}`)
  if (previous === undefined) delete process.env.OPENCODE_CHANNEL
  else process.env.OPENCODE_CHANNEL = previous
  return module.default as Configuration
}

for (const channel of channels) {
  test(`uses one Linux desktop identity for ${channel.channel}`, async () => {
    const config = await load(channel.channel, "channel")
    expect(config.appId).toBe(channel.appId)
    expect(config.productName).toBe(channel.productName)
    expect(config.extraMetadata?.desktopName).toBe(`${channel.appId}.desktop`)
    expect(config.linux?.executableName).toBe(channel.appId)
    expect(config.linux?.desktop?.entry?.StartupWMClass).toBe(channel.appId)
  })
}

test("prod updates come from praex.ai static files, never GitHub", async () => {
  const config = await load("prod", "publish")
  expect(config.publish).toEqual({ provider: "generic", url: "https://praex.ai/dl/desktop", channel: "latest" })
  expect(config.artifactName).toBe("praex-desktop-${os}-${arch}.${ext}")
  expect(config.protocols).toEqual({ name: "Praex", schemes: ["praex"] })
  expect(config.deb?.fpm).toBeUndefined()
})

test("macOS builds declare the macOS 13 minimum that Electron 44 and newer need", async () => {
  const config = await load("prod", "macmin")
  expect(config.mac?.minimumSystemVersion).toBe("13.0")
})

test("dev builds never publish", async () => {
  const config = await load("dev", "nopublish")
  expect(config.publish).toBeUndefined()
})

test("ships the web build of the app for Remote Control, without source maps", async () => {
  const config = await load("prod", "webui")
  expect(config.extraResources).toContainEqual({ from: "../app/dist/", to: "web-ui/", filter: ["**/*", "!**/*.map"] })
})

test("ships packaged icons once in extraResources and deduplicates static assets from app.asar", async () => {
  const config = await load("prod", "asar-trim")
  expect(config.extraResources).toContainEqual({ from: "resources/icons", to: "icons" })
  const files = Array.isArray(config.files) ? config.files : []
  expect(files).not.toContain("resources/**/*")
  expect(files).toContain("!**/*.map")
  expect(files).toContain("!**/*.d.ts")
  expect(files).toContain("!node_modules/**/*.ts")
  expect(files).toContain("!out/renderer/assets/JetBrainsMonoNerdFontMono-Regular.woff2")
  expect(files).toContain("!out/renderer/assets/Inter.ttf")
  expect(files).toContain("!out/renderer/assets/KaTeX_*.ttf")
  expect(files).toContain("!out/renderer/assets/KaTeX_*.woff")
  expect(files).toContain("!out/renderer/_headers")
  expect(files).toContain("!out/renderer/oc-theme-preload.js")
})

test("desktop server bundle disables linked sourcemaps by default and minifies via electron-vite", () => {
  const buildNode = readFileSync(path.join(rootDir, "packages/opencode/script/build-node.ts"), "utf8")
  const viteCfg = readFileSync(path.join(rootDir, "packages/desktop/electron.vite.config.ts"), "utf8")
  expect(buildNode).toContain("minify: false")
  expect(buildNode).toContain('sourcemap: process.env.PRAEX_SOURCEMAPS === "1" ? "linked" : "none"')
  expect(viteCfg).toContain("minify: true")
})

async function loadWithEnv(channel: string, tag: string, overrides: Record<string, string | undefined>) {
  const keys = [
    "OPENCODE_CHANNEL",
    "AZURE_CLIENT_ID",
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_SIGNING_ENDPOINT",
    "AZURE_TRUSTED_SIGNING_ENDPOINT",
    "AZURE_TRUSTED_SIGNING_ACCOUNT_NAME",
    "AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE",
    "CSC_LINK",
    "CSC_NAME",
    "WIN_CSC_LINK",
    "APPLE_API_KEY",
    "APPLE_API_KEY_ID",
    "APPLE_API_ISSUER",
    "APPLE_ID",
    "APPLE_APP_SPECIFIC_PASSWORD",
    "APPLE_TEAM_ID",
  ] as const
  const saved = new Map<string, string | undefined>()
  for (const key of keys) {
    saved.set(key, process.env[key])
    delete process.env[key]
  }
  process.env.OPENCODE_CHANNEL = channel
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    const module = await import(`./electron-builder.config.ts?${tag}=${channel}`)
    return module.default as Configuration
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const azureSigning = {
  AZURE_TRUSTED_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net",
  AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "account",
  AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE: "profile",
}

test("verifies Windows update signatures only when the Windows build is really signed", async () => {
  const unsigned = await loadWithEnv("prod", "winsign-off", {})
  expect(unsigned.win?.verifyUpdateCodeSignature).toBe(false)
  expect(typeof unsigned.win?.signtoolOptions?.sign).toBe("function")

  const azure = await loadWithEnv("prod", "winsign-azure", azureSigning)
  expect(azure.win?.verifyUpdateCodeSignature).toBe(true)
  expect(typeof azure.win?.signtoolOptions?.sign).toBe("function")

  const winCert = await loadWithEnv("prod", "winsign-win-csc", { WIN_CSC_LINK: "base64-cert-payload" })
  expect(winCert.win?.verifyUpdateCodeSignature).toBe(true)
  expect(winCert.win?.signtoolOptions).toBeUndefined()

  const both = await loadWithEnv("prod", "winsign-both", { ...azureSigning, WIN_CSC_LINK: "base64-cert-payload" })
  expect(both.win?.verifyUpdateCodeSignature).toBe(true)
  expect(typeof both.win?.signtoolOptions?.sign).toBe("function")
})

test("Azure sign-in secrets or a partial signing set leave the Windows build unsigned and unverified", async () => {
  // script/sign-windows.ps1 skips signing unless endpoint, account and profile are all set.
  const cases: Record<string, Record<string, string>> = {
    "client-only": { AZURE_CLIENT_ID: "id", AZURE_TENANT_ID: "tenant", AZURE_CLIENT_SECRET: "secret" },
    "endpoint-only": { AZURE_TRUSTED_SIGNING_ENDPOINT: azureSigning.AZURE_TRUSTED_SIGNING_ENDPOINT },
    "no-profile": {
      AZURE_TRUSTED_SIGNING_ENDPOINT: azureSigning.AZURE_TRUSTED_SIGNING_ENDPOINT,
      AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: azureSigning.AZURE_TRUSTED_SIGNING_ACCOUNT_NAME,
    },
  }
  for (const [name, env] of Object.entries(cases)) {
    const config = await loadWithEnv("prod", `winsign-partial-${name}`, env)
    expect(config.win?.verifyUpdateCodeSignature).toBe(false)
    expect(typeof config.win?.signtoolOptions?.sign).toBe("function")
  }
})

test("the macOS certificate in CSC_LINK never signs or verifies the Windows build", async () => {
  // electron-builder falls back to CSC_LINK on Windows. The hook stays in place so it is not used.
  const macOnly = await loadWithEnv("prod", "winsign-mac-csc", {
    CSC_LINK: "base64-apple-cert",
    CSC_NAME: "Developer ID Application: Example",
  })
  expect(macOnly.win?.verifyUpdateCodeSignature).toBe(false)
  expect(typeof macOnly.win?.signtoolOptions?.sign).toBe("function")
  expect(macOnly.mac?.identity).toBeUndefined()
  expect(macOnly.mac?.hardenedRuntime).toBe(true)
})

test("the desktop workflow keeps each certificate on its own OS and feeds the signing script", () => {
  const workflow = readFileSync(path.join(rootDir, ".github/workflows/desktop.yml"), "utf8")
  expect(workflow).not.toContain("CSC_LINK: ${{ secrets.CSC_LINK }}")
  expect(workflow).not.toContain("CSC_KEY_PASSWORD: ${{ secrets.CSC_KEY_PASSWORD }}")
  expect(workflow).toContain("CSC_LINK: ${{ runner.os == 'macOS' && secrets.CSC_LINK || '' }}")
  expect(workflow).toContain("WIN_CSC_LINK: ${{ runner.os == 'Windows' && secrets.WIN_CSC_LINK || '' }}")
  // notarytool takes the API key as a file path.
  expect(workflow).toContain('export APPLE_API_KEY="$key"')

  // The workflow has no Azure login step, so the script must accept the service principal from
  // the environment, and must read the three names the workflow and the config agree on.
  const script = readFileSync(path.join(rootDir, "script/sign-windows.ps1"), "utf8")
  expect(script).toMatch(/ExcludeEnvironmentCredential\s*=\s*\$false/)
  for (const name of Object.keys(azureSigning)) {
    expect(script).toContain(`$env:${name}`)
    expect(workflow).toContain(`${name}: \${{`)
  }
  for (const name of ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET"]) {
    expect(workflow).toContain(`${name}: \${{ secrets.${name} }}`)
  }
})

test("gates macOS notarization cleanly on complete Apple credentials while keeping unsigned builds working", async () => {
  const unsigned = await loadWithEnv("prod", "mac-unsigned", {})
  expect(unsigned.mac?.notarize).toBe(false)
  expect(unsigned.mac?.identity).toBe("-")
  expect(unsigned.mac?.hardenedRuntime).toBe(false)

  const partialAppleId = await loadWithEnv("prod", "mac-partial-apple-id", {
    APPLE_ID: "dev@praex.ai",
    APPLE_TEAM_ID: "TEAM123456",
  })
  expect(partialAppleId.mac?.notarize).toBe(false)

  const fullAppleId = await loadWithEnv("prod", "mac-full-apple-id", {
    CSC_LINK: "base64-mac-cert",
    APPLE_ID: "dev@praex.ai",
    APPLE_APP_SPECIFIC_PASSWORD: "abcd-efgh-ijkl-mnop",
    APPLE_TEAM_ID: "TEAM123456",
  })
  expect(fullAppleId.mac?.notarize).toBe(true)
  expect(fullAppleId.mac?.identity).toBeUndefined()
  expect(fullAppleId.mac?.hardenedRuntime).toBe(true)

  const fullApiKey = await loadWithEnv("prod", "mac-full-api-key", {
    APPLE_API_KEY: "/path/to/AuthKey.p8",
    APPLE_API_KEY_ID: "KEY123",
    APPLE_API_ISSUER: "issuer-uuid",
  })
  expect(fullApiKey.mac?.notarize).toBe(true)
})

test("desktop.yml passes every signing and notarization env var read by electron-builder and sign-windows.ps1", () => {
  const workflow = readFileSync(path.join(rootDir, ".github/workflows/desktop.yml"), "utf8")
  const signScript = readFileSync(path.join(rootDir, "script/sign-windows.ps1"), "utf8")

  // Job-level env must not hardcode CSC_IDENTITY_AUTO_DISCOVERY to false; Package sets it dynamically.
  const jobEnvSection = workflow.slice(workflow.indexOf("    env:\n"), workflow.indexOf("    steps:\n"))
  expect(jobEnvSection).not.toContain("CSC_IDENTITY_AUTO_DISCOVERY")

  const buildStepStart = workflow.indexOf("- name: Build\n")
  const packageStepStart = workflow.indexOf("- name: Package\n")
  const postPackageStart = workflow.indexOf("- name: The web app for Remote Control is packaged\n")
  expect(buildStepStart).toBeGreaterThan(0)
  expect(packageStepStart).toBeGreaterThan(buildStepStart)
  expect(postPackageStart).toBeGreaterThan(packageStepStart)

  const buildStep = workflow.slice(buildStepStart, packageStepStart)
  // The macOS certificate reaches macOS runners only (see the certificate test above).
  expect(buildStep).toContain("CSC_LINK: ${{ runner.os == 'macOS' && secrets.CSC_LINK || '' }}")
  expect(buildStep).toContain("CSC_NAME: ${{ runner.os == 'macOS' && secrets.CSC_NAME || '' }}")

  const packageStep = workflow.slice(packageStepStart, postPackageStart)
  expect(packageStep).toContain(
    "CSC_IDENTITY_AUTO_DISCOVERY: ${{ (secrets.CSC_LINK != '' || secrets.CSC_NAME != '') && 'true' || 'false' }}",
  )

  for (const name of [
    "CSC_LINK",
    "CSC_KEY_PASSWORD",
    "CSC_NAME",
    "WIN_CSC_LINK",
    "WIN_CSC_KEY_PASSWORD",
    "APPLE_API_KEY",
    "APPLE_API_KEY_ID",
    "APPLE_API_ISSUER",
    "APPLE_ID",
    "APPLE_APP_SPECIFIC_PASSWORD",
    "APPLE_TEAM_ID",
    "AZURE_CLIENT_ID",
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_SIGNING_ENDPOINT",
    "AZURE_TRUSTED_SIGNING_ENDPOINT",
    "AZURE_TRUSTED_SIGNING_ACCOUNT_NAME",
    "AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE",
  ]) {
    expect(packageStep).toContain(`${name}:`)
  }

  // Every AZURE_TRUSTED_SIGNING_* env var read by script/sign-windows.ps1 must be wired in Package.
  for (const match of signScript.matchAll(/\$env:(AZURE_TRUSTED_SIGNING_[A-Z0-9_]+)/g)) {
    expect(packageStep).toContain(`${match[1]}:`)
  }
  // Empty GitHub secret env vars must be unset so electron-builder does not treat CSC_LINK="" as cwd.
  expect(packageStep).toContain('unset "$v"')
})
