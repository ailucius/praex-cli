#!/usr/bin/env bun

import { Script } from "@opencode-ai/script"
import path from "path"
import { fileURLToPath } from "url"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const dir = path.resolve(__dirname, "..")

process.chdir(dir)

const generated = await import("./generate.ts")

await Bun.build({
  target: "node",
  entrypoints: ["./src/node.ts"],
  outdir: "./dist/node",
  format: "esm",
  // Leave minification to electron-vite's main.build.minify (Bun pre-minification folds string
  // literals containing `import ... from 'undici';`, which trips electron-vite's vite:esm-shim regex).
  minify: false,
  sourcemap: process.env.PRAEX_SOURCEMAPS === "1" ? "linked" : "none",
  external: ["jsonc-parser", "@lydell/node-pty"],
  define: {
    OPENCODE_MODELS_DEV: generated.modelsData,
    OPENCODE_CHANNEL: `'${Script.channel}'`,
    // 12-06: the desktop passes its own version so its server reports it (Settings > Servers showed "vlocal", user
    // agents said praex/prod/local). A variable of its own: OPENCODE_VERSION would also change Script.channel when no
    // channel is set, and the channel names the database file.
    ...(process.env.PRAEX_SIDECAR_VERSION ? { OPENCODE_VERSION: JSON.stringify(process.env.PRAEX_SIDECAR_VERSION) } : {}),
  },
  files: {
    "opencode-web-ui.gen.ts": "",
  },
})

console.log("Build complete")
