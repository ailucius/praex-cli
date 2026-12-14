import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import type { Configuration } from "electron-builder"

const execFileAsync = promisify(execFile)
const packageDir = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(packageDir, "../..")
const signScript = path.join(rootDir, "script", "sign-windows.ps1")

// Windows code signing goes through Azure Trusted Signing (script/sign-windows.ps1). The script
// signs only when the endpoint, the account name and the certificate profile are all set, so the
// same three decide here whether a Windows build counts as signed. Sign-in credentials alone
// (AZURE_CLIENT_ID and the like) do not: the script would leave that build unsigned.
const hasAzureWinSign = Boolean(
  process.env.AZURE_TRUSTED_SIGNING_ENDPOINT &&
    process.env.AZURE_TRUSTED_SIGNING_ACCOUNT_NAME &&
    process.env.AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE,
)

// An unsigned build is still a valid build for testers.
async function signWindows(configuration: { path: string }) {
  if (process.platform !== "win32") return
  if (process.env.GITHUB_ACTIONS !== "true") return
  if (!hasAzureWinSign) return

  await execFileAsync(
    "pwsh",
    ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", signScript, configuration.path],
    { cwd: rootDir },
  )
}

const channel = (() => {
  const raw = process.env.OPENCODE_CHANNEL
  if (raw === "dev" || raw === "beta" || raw === "prod") return raw
  return "dev"
})()

const APP_IDS = {
  dev: "ai.praex.desktop.dev",
  beta: "ai.praex.desktop.beta",
  prod: "ai.praex.desktop",
} as const

// Where electron-updater looks for latest-linux.yml / latest-mac.yml / latest.yml and the
// artifacts they point at. Static files only: praex.ai serves /dl/* straight from GCS.
const UPDATE_URL = "https://praex.ai/dl/desktop"

// macOS notarization enables automatically when either App Store Connect API key credentials
// or Apple ID + app-specific password + team ID credentials are present. Without a full set,
// electron-builder keeps notarization off so unsigned builds complete cleanly without warnings.
const hasAppleApiKey = Boolean(
  process.env.APPLE_API_KEY && process.env.APPLE_API_KEY_ID && process.env.APPLE_API_ISSUER,
)
const hasAppleIdCredentials = Boolean(
  process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID,
)
const notarize = hasAppleApiKey || hasAppleIdCredentials

// Without an Apple certificate the app is signed ad hoc, so the bundle is sealed. A downloaded
// app with no bundle signature at all is reported as "damaged" on Apple Silicon, with no way to
// open it; an ad-hoc one gets the normal "Open Anyway" path in System Settings. Hardened runtime
// only matters for notarization, so it stays off until there is a certificate.
const macCert = Boolean(process.env.CSC_LINK || process.env.CSC_NAME)

// A Windows Authenticode certificate comes in WIN_CSC_LINK. CSC_LINK is the macOS certificate;
// electron-builder falls back to it on Windows, so it never counts as a Windows one here.
const hasWinAuthenticode = Boolean(process.env.WIN_CSC_LINK)
const winCert = hasAzureWinSign || hasWinAuthenticode

// The macOS native helper (packages/desktop/native) is only built on macOS runners.
const nativeDir = path.join(packageDir, "native")

const getBase = (appId: string): Configuration => ({
  artifactName: "praex-desktop-${os}-${arch}.${ext}",
  directories: {
    output: "dist",
    buildResources: "resources",
  },
  // Linux launchers are .desktop files, so this is the desktop file name,
  // not just the app id: "ai.praex.desktop" becomes "ai.praex.desktop.desktop".
  extraMetadata: {
    desktopName: `${appId}.desktop`,
  },
  // Packaged icons live in extraResources/icons (windows.ts and index.ts read process.resourcesPath/icons),
  // so resources/**/* is omitted from app.asar. Duplicated static public fonts, web-only files, and legacy
  // KaTeX .ttf/.woff fallbacks (Electron's Chromium always uses .woff2) live once in extraResources/web-ui
  // and resolve via the oc://renderer fallback (src/main/renderer-origin.ts) when requested.
  files: [
    "out/**/*",
    "!**/*.map",
    "!**/*.d.ts",
    "!node_modules/**/*.ts",
    "!out/renderer/_headers",
    "!out/renderer/oc-theme-preload.js",
    "!out/renderer/site.webmanifest",
    "!out/renderer/web-app-manifest-*.png",
    "!out/renderer/social-share*.png",
    "!out/renderer/apple-touch-icon*.png",
    "!out/renderer/favicon.ico",
    "!out/renderer/favicon.svg",
    "!out/renderer/favicon-96x96.png",
    "!out/renderer/assets/JetBrainsMonoNerdFontMono-Regular.woff2",
    "!out/renderer/assets/Inter.ttf",
    "!out/renderer/assets/hanken-grotesk*.woff2",
    "!out/renderer/assets/marcellus*.woff2",
    "!out/renderer/assets/geist-mono.woff2",
    "!out/renderer/assets/KaTeX_*.ttf",
    "!out/renderer/assets/KaTeX_*.woff",
  ],
  extraResources: [
    { from: "resources/icons", to: "icons" },
    // Stage 2 item 14 part C (6 Dec): the web build of the app (scripts/prebuild.ts builds it), which the local server
    // serves to a phone on Remote Control. Read from <resources>/web-ui (src/main/index.ts webUIDir); no source maps.
    { from: "../app/dist/", to: "web-ui/", filter: ["**/*", "!**/*.map"] },
    ...(existsSync(nativeDir)
      ? [
          {
            from: "native/",
            to: "native/",
            filter: ["index.js", "index.d.ts", "build/Release/mac_window.node", "swift-build/**"],
          },
        ]
      : []),
  ],
  mac: {
    category: "public.app-category.developer-tools",
    // Electron 44 and newer need macOS 13. This goes into Info.plist (LSMinimumSystemVersion), so
    // an older Mac says the app needs macOS 13 instead of failing to start. It is not written to
    // latest-mac.yml: electron-updater compares its minimumSystemVersion with the Darwin kernel
    // version (22.0.0 for macOS 13), and that line has to be added when the manifest is published.
    minimumSystemVersion: "13.0",
    icon: `resources/icons/icon.icns`,
    identity: macCert ? undefined : "-",
    hardenedRuntime: macCert,
    gatekeeperAssess: false,
    entitlements: "resources/entitlements.plist",
    entitlementsInherit: "resources/entitlements.plist",
    notarize,
    target: ["dmg", "zip"],
  },
  dmg: {
    sign: false,
  },
  // "praex://" is the app's own scheme. "opencode://" is OpenCode's: claiming it would send
  // OpenCode's links to Praex on machines that have both (old links still parse if passed in).
  protocols: {
    name: "Praex",
    schemes: ["praex"],
  },
  win: {
    icon: `resources/icons/icon.ico`,
    // With only WIN_CSC_LINK, electron-builder signs with that certificate itself. In every other
    // case the hook below is in charge, so a macOS CSC_LINK is never used to sign a Windows build.
    ...(hasWinAuthenticode && !hasAzureWinSign
      ? {}
      : {
          signtoolOptions: {
            sign: signWindows,
          },
        }),
    target: ["nsis"],
    // On only for a signed build (Azure Trusted Signing or WIN_CSC_LINK); unsigned tester builds
    // keep it off so the updater does not reject them. The updater compares against a publisher
    // name that electron-builder reads from a local certificate. Azure signing has none, so until
    // signtoolOptions.publisherName is set to the certificate's name this checks nothing there.
    verifyUpdateCodeSignature: winCert,
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    installerIcon: `resources/icons/icon.ico`,
    installerHeaderIcon: `resources/icons/icon.ico`,
  },
  linux: {
    icon: `resources/icons`,
    category: "Development",
    executableName: appId,
    synopsis: "Praex desktop",
    description: "Praex: a private AI coding assistant with its own models, on your desktop.",
    desktop: {
      entry: {
        // Match the installed .desktop file and hicolor icon basename so
        // Linux shells can associate the running Electron window with its launcher.
        StartupWMClass: appId,
      },
    },
    target: ["AppImage", "deb", "rpm"],
  },
})

function getConfig() {
  const appId = APP_IDS[channel]
  const base = getBase(appId)

  switch (channel) {
    case "dev": {
      return {
        ...base,
        appId,
        productName: "Praex Dev",
        rpm: { packageName: "praex-desktop-dev" },
      }
    }
    case "beta": {
      return {
        ...base,
        appId,
        productName: "Praex Beta",
        protocols: { name: "Praex Beta", schemes: ["praex"] },
        publish: { provider: "generic", url: `${UPDATE_URL}/beta`, channel: "latest" },
        rpm: { packageName: "praex-desktop-beta" },
      }
    }
    case "prod": {
      return {
        ...base,
        appId,
        productName: "Praex",
        publish: { provider: "generic", url: UPDATE_URL, channel: "latest" },
        deb: { packageName: "praex-desktop" },
        rpm: { packageName: "praex-desktop" },
      }
    }
  }
}

export default getConfig()
