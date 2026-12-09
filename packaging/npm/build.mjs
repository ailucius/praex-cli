#!/usr/bin/env node
// Builds the npm packages for one praex GitHub release and, only with --publish,
// publishes them. Without --publish it is a dry run: it downloads and verifies
// the release assets, writes the packages, packs them, and runs
// `npm publish --dry-run` on each tarball. Nothing leaves this machine.
//
//   node packaging/npm/build.mjs v0.1.41                 # dry run
//   node packaging/npm/build.mjs v0.1.41 --smoke         # dry run + local install test
//   node packaging/npm/build.mjs v0.1.41 --publish       # real publish (needs npm login)
//
// Options:
//   --out DIR        output directory (default packaging/npm/dist)
//   --assets DIR     use release assets already downloaded to DIR
//   --repo OWNER/R   GitHub repo with the release (default ailucius/praex-cli)
//   --npm-tag TAG    npm dist-tag for --publish (default latest)
//   --otp CODE       one-time password for npm 2FA, passed to npm publish
//   --smoke          install the packed tarballs into a temp prefix and run `praex --version`
//
// Layout: one package per platform (praex-<os>-<arch>, holding bin/praex, or bin/praex.exe for
// praex-windows-x64, unpacked from the release's zip) plus
// the main package `@praex/cli` (npm refused the bare name `praex` as too similar to `rax`), which lists them as optionalDependencies so npm
// installs only the one matching the machine. No postinstall script, no
// download at install time.

import { createHash } from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../..")

// Release asset name -> npm package. Platforms without an asset in the
// release's SHA256SUMS are skipped, so new ones turn on by themselves once a
// release ships them.
export const PLATFORMS = [
  { asset: "praex-linux-x64.tar.gz", pkg: "praex-linux-x64", os: "linux", cpu: "x64", label: "Linux x64" },
  { asset: "praex-linux-arm64.tar.gz", pkg: "praex-linux-arm64", os: "linux", cpu: "arm64", label: "Linux arm64" },
  { asset: "praex-darwin-x64.tar.gz", pkg: "praex-darwin-x64", os: "darwin", cpu: "x64", label: "macOS Intel" },
  { asset: "praex-darwin-arm64.tar.gz", pkg: "praex-darwin-arm64", os: "darwin", cpu: "arm64", label: "macOS Apple Silicon" },
  { asset: "praex-windows-x64.zip", pkg: "praex-windows-x64", os: "win32", cpu: "x64", label: "Windows x64" },
]

const DESCRIPTION = "Praex, the open source AI coding agent for your terminal."
const LEGAL_FILES = ["LICENSE", "THIRD-PARTY-NOTICES.md"]

function parseArgs(argv) {
  const args = { out: path.join(here, "dist"), repo: "ailucius/praex-cli", npmTag: "latest", publish: false, smoke: false }
  const rest = [...argv]
  while (rest.length) {
    const a = rest.shift()
    if (a === "--publish") args.publish = true
    else if (a === "--smoke") args.smoke = true
    else if (a === "--out") args.out = path.resolve(rest.shift())
    else if (a === "--assets") args.assets = path.resolve(rest.shift())
    else if (a === "--repo") args.repo = rest.shift()
    else if (a === "--npm-tag") args.npmTag = rest.shift()
    else if (a === "--otp") args.otp = rest.shift()
    else if (a === "-h" || a === "--help") args.help = true
    else if (!args.tag) args.tag = a
    else throw new Error(`unknown argument: ${a}`)
  }
  return args
}

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

function run(cmd, argv, opts = {}) {
  console.log(`$ ${cmd} ${argv.join(" ")}`)
  return execFileSync(cmd, argv, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", ...opts })
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: "follow" })
  if (!res.ok) throw new Error(`download failed: ${url} (HTTP ${res.status})`)
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()))
}

function parseSums(text) {
  const sums = new Map()
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/i)
    if (!m) continue
    const prev = sums.get(m[2])
    if (prev && prev !== m[1].toLowerCase()) throw new Error(`SHA256SUMS lists two different hashes for ${m[2]}`)
    sums.set(m[2], m[1].toLowerCase())
  }
  return sums
}

async function fetchAssets(args, version) {
  const dir = args.assets ?? path.join(args.out, "assets", `v${version}`)
  fs.mkdirSync(dir, { recursive: true })
  const base = `https://github.com/${args.repo}/releases/download/${args.tag}`
  const sumsFile = path.join(dir, "SHA256SUMS")
  if (!args.assets) await download(`${base}/SHA256SUMS`, sumsFile)
  const sums = parseSums(fs.readFileSync(sumsFile, "utf8"))

  const found = []
  for (const p of PLATFORMS) {
    const expected = sums.get(p.asset)
    if (!expected) {
      console.log(`skip ${p.pkg}: ${p.asset} is not in this release`)
      continue
    }
    const file = path.join(dir, p.asset)
    if (!fs.existsSync(file) || sha256(file) !== expected) {
      if (args.assets) throw new Error(`${file} is missing or does not match SHA256SUMS`)
      console.log(`download ${p.asset}`)
      await download(`${base}/${p.asset}`, file)
    }
    const actual = sha256(file)
    if (actual !== expected) throw new Error(`checksum mismatch for ${p.asset}: got ${actual}, SHA256SUMS says ${expected}`)
    console.log(`ok ${p.asset} sha256 ${actual}`)
    found.push({ ...p, file, sha256: actual })
  }
  if (!found.length) throw new Error("no usable assets in this release")
  return found
}

function extract(p, destBin) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "praex-npm-"))
  try {
    if (p.asset.endsWith(".zip")) run("unzip", ["-q", "-o", p.file, "-d", tmp])
    else run("tar", ["-xzf", p.file, "-C", tmp])
    const name = p.os === "win32" ? "praex.exe" : "praex"
    const src = path.join(tmp, name)
    if (!fs.existsSync(src)) throw new Error(`${p.asset} does not contain ${name} at its root`)
    fs.mkdirSync(path.dirname(destBin), { recursive: true })
    fs.copyFileSync(src, destBin)
    fs.chmodSync(destBin, 0o755)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

function copyLegal(dir) {
  for (const f of LEGAL_FILES) {
    const src = path.join(root, f)
    if (!fs.existsSync(src)) throw new Error(`${src} is missing; the OpenCode MIT attribution must ship in every package`)
    fs.copyFileSync(src, path.join(dir, f))
  }
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n")
}

function common(args, version) {
  return {
    version,
    license: "MIT",
    homepage: "https://praex.ai",
    repository: { type: "git", url: `git+https://github.com/${args.repo}.git` },
    bugs: { url: `https://github.com/${args.repo}/issues` },
  }
}

export function buildPlatform(args, version, p, pkgRoot) {
  const dir = path.join(pkgRoot, p.pkg)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  extract(p, path.join(dir, "bin", p.os === "win32" ? "praex.exe" : "praex"))
  copyLegal(dir)
  fs.writeFileSync(
    path.join(dir, "README.md"),
    [
      `# ${p.pkg}`,
      "",
      `The praex binary for ${p.label}. Do not install this package directly. Install \`@praex/cli\` instead:`,
      "",
      "```bash",
      "npm install -g @praex/cli",
      "```",
      "",
      "See https://praex.ai and the [@praex/cli package](https://www.npmjs.com/package/@praex/cli).",
      "",
    ].join("\n"),
  )
  writeJson(path.join(dir, "package.json"), {
    name: p.pkg,
    description: `The praex binary for ${p.label}. Install @praex/cli instead of this one.`,
    ...common(args, version),
    os: [p.os],
    cpu: [p.cpu],
    ...(p.os === "linux" ? { libc: ["glibc"] } : {}),
    files: ["bin/", "LICENSE", "THIRD-PARTY-NOTICES.md", "README.md"],
    preferUnplugged: true,
  })
  return dir
}

// The README's platform sentence, from the platforms this @praex/cli lists (never one npm does not have).
const PLATFORM_SENTENCE = /^npm installs one prebuilt binary for your machine: [^\n]*?\. /m
export function platformSentence(platforms) {
  const labels = platforms.map((p) => p.label)
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels.join("")
  return `npm installs one prebuilt binary for your machine: ${list}. `
}
export function mainReadme(platforms, text = fs.readFileSync(path.join(here, "README.md"), "utf8")) {
  if (!PLATFORM_SENTENCE.test(text)) throw new Error("packaging/npm/README.md lost its 'npm installs one prebuilt binary' sentence")
  return text.replace(PLATFORM_SENTENCE, platformSentence(platforms))
}

export function buildMain(args, version, platforms, pkgRoot) {
  const dir = path.join(pkgRoot, "praex")
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true })
  fs.copyFileSync(path.join(here, "launcher", "praex"), path.join(dir, "bin", "praex"))
  fs.chmodSync(path.join(dir, "bin", "praex"), 0o755)
  fs.writeFileSync(path.join(dir, "README.md"), mainReadme(platforms))
  copyLegal(dir)
  writeJson(path.join(dir, "package.json"), {
    name: "@praex/cli",
    description: DESCRIPTION,
    ...common(args, version),
    keywords: ["praex", "ai", "coding-agent", "cli", "terminal", "llm"],
    bin: { praex: "bin/praex" },
    files: ["bin/", "LICENSE", "THIRD-PARTY-NOTICES.md", "README.md"],
    engines: { node: ">=18" },
    optionalDependencies: Object.fromEntries(platforms.map((p) => [p.pkg, version])),
  })
  return dir
}

function pack(dir, dest) {
  const out = run("npm", ["pack", "--json", "--pack-destination", dest], { cwd: dir })
  const info = JSON.parse(out)[0]
  const missing = LEGAL_FILES.filter((f) => !info.files.some((x) => x.path === f))
  if (missing.length) throw new Error(`${info.name} tarball is missing ${missing.join(", ")}`)
  console.log(`packed ${info.filename} (${(info.size / 1e6).toFixed(1)} MB, ${info.files.length} files, LICENSE + notices included)`)
  return path.join(dest, info.filename)
}

function isPublished(name, version) {
  const r = spawnSync("npm", ["view", `${name}@${version}`, "version"], { encoding: "utf8" })
  return r.status === 0 && r.stdout.trim() === version
}

// What to do with one tarball. A version already on npm is skipped in both runs: npm refuses even a dry
// run over a published version, so without the skip a rerun after a partial publish stops at the dry
// run and never reaches the packages still missing.
export function publishStep(publishing, published) {
  if (published) return "skip"
  return publishing ? "publish" : "dry-run"
}

// Publishes (or dry-runs) one tarball. Returns { ok, output }; npm's output is shown as it is.
function publish(args, tarball, name, version) {
  const step = publishStep(args.publish, isPublished(name, version))
  if (step === "skip") {
    console.log(`already on npm: ${name}@${version}, skipping`)
    return { ok: true, output: "" }
  }
  const argv = ["publish", tarball, "--access", "public", "--tag", args.npmTag]
  if (step === "dry-run") argv.push("--dry-run")
  if (args.otp) argv.push("--otp", args.otp)
  console.log(`$ npm ${argv.join(" ").replace(/--otp \S+/, "--otp ***")}`)
  const r = spawnSync("npm", argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  process.stdout.write(r.stdout ?? "")
  process.stderr.write(r.stderr ?? "")
  return { ok: r.status === 0, output: `${r.stdout ?? ""}\n${r.stderr ?? ""}` }
}

// Whether npm has ever had this package. Only a clear E404 says no; anything else (a network error)
// counts as yes, so an unclear answer never turns a real failure into a warning.
function everPublished(name) {
  const r = spawnSync("npm", ["view", name, "name"], { encoding: "utf8" })
  if (r.status === 0) return true
  return !/\bE404\b/.test(`${r.stdout ?? ""}${r.stderr ?? ""}`)
}

// What a platform package's failed publish means. npm trusted publishing is set per package, once the package
// exists, so a platform name npm never had (praex-windows-x64 on its first release) gets E404 or E403 until it is
// published once by hand and given the trusted publisher. That is a warning: the other platforms and @praex/cli
// still go out, and @praex/cli lists only the platforms npm has. Any other failure, or a failure of a package npm
// already has, stops the run (it would otherwise ship @praex/cli without a platform its users had).
export function platformFailure(output, published) {
  return !published && /\bE40[34]\b/.test(output) ? "warn" : "error"
}

export function printWarning(w) {
  console.log(process.env.GITHUB_ACTIONS ? `::warning title=npm publish::${w}` : `WARNING: ${w}`)
}

// The platforms @praex/cli never goes out without: Linux x64 and at least one macOS build.
export function coreMissing(available) {
  const names = new Set(available.map((p) => p.pkg))
  const missing = []
  if (!names.has("praex-linux-x64")) missing.push("praex-linux-x64")
  if (!names.has("praex-darwin-arm64") && !names.has("praex-darwin-x64")) missing.push("macOS package")
  return missing
}

// Publishes every platform package. Returns the platforms @praex/cli may list and the warnings, each also shown
// the moment it happens. Throws, so @praex/cli is not published, unless Linux x64 and a macOS build are among them.
// deps: { publishOne(p) -> { ok, output }, everPublished(name) -> boolean, warn?(text) }
export function publishPlatforms(platforms, version, deps) {
  const warn = deps.warn ?? printWarning
  const available = []
  const warnings = []
  for (const p of platforms) {
    const r = deps.publishOne(p)
    if (r.ok) {
      available.push(p)
      continue
    }
    if (platformFailure(r.output, deps.everPublished(p.pkg)) === "warn") {
      const why = (r.output.match(/npm (?:error|ERR!) (?:code )?(E40[34])/) ?? [])[1] ?? "E404/E403"
      const w =
        `${p.pkg}@${version} was not published (${why}: a new npm package; publish it once by hand and add the ` +
        `trusted publisher). @praex/cli ${version} goes out without ${p.label}; ${p.label} reaches npm with the next ` +
        `release (rerunning this one will not add it to ${version}).`
      warnings.push(w)
      warn(w)
      continue
    }
    throw new Error(`npm publish failed for ${p.pkg}@${version}`)
  }
  const missing = coreMissing(available)
  if (missing.length)
    throw new Error(
      `@praex/cli ${version} was NOT published: npm has no ${missing.join(" and no ")} at this version ` +
        `(published: ${available.map((p) => p.pkg).join(", ") || "none"})`,
    )
  return { available, warnings }
}

// The registry lists a new version (and serves the small @praex/cli tarball) minutes before the
// large platform tarballs can be downloaded; npm then skips the optional platform package without
// an error and the install cannot run (seen for praex-linux-x64 0.1.63). So @praex/cli is published
// only once every platform tarball downloads. On timeout this fails and @praex/cli stays on the
// previous version; rerun the workflow and the platform packages are skipped as already published.
export function tarballUrl(name, version) {
  return `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`
}

export async function waitForTarballs(names, version, opts = {}) {
  const { timeoutMs = 30 * 60_000, everyMs = 20_000, fetchImpl = fetch, now = Date.now, sleep } = opts
  const pause = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const start = now()
  const waiting = new Set(names)
  while (waiting.size) {
    for (const name of [...waiting]) {
      const res = await fetchImpl(tarballUrl(name, version), { method: "HEAD" }).catch(() => undefined)
      if (res?.ok) {
        waiting.delete(name)
        console.log(`on the registry: ${name}@${version} (${Math.round((now() - start) / 1000)} s)`)
      }
    }
    if (!waiting.size) return
    if (now() - start >= timeoutMs) {
      throw new Error(
        `platform tarballs not downloadable after ${Math.round(timeoutMs / 60_000)} min: ${[...waiting].join(", ")}; ` +
          `@praex/cli was NOT published. Rerun this workflow to finish.`,
      )
    }
    await pause(everyMs)
  }
}

function smoke(tarballs, version) {
  const host = PLATFORMS.find((p) => p.os === process.platform && p.cpu === process.arch)
  const hostTgz = host && tarballs.find((t) => path.basename(t).startsWith(`${host.pkg}-${version}`))
  if (!hostTgz) {
    console.log(`smoke: no package for ${process.platform}-${process.arch} in this release, skipping`)
    return
  }
  const mainTgz = tarballs.find((t) => path.basename(t) === `praex-cli-${version}.tgz`)
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), "praex-smoke-"))
  try {
    // Install the two local tarballs the way `npm install -g @praex/cli` would, into
    // a throwaway prefix. Other platform packages are not on the registry yet,
    // and npm skips them because their os/cpu do not match this machine.
    run("npm", ["install", "-g", "--prefix", prefix, "--no-audit", "--no-fund", mainTgz, hostTgz], { stdio: "inherit" })
    const bin = path.join(prefix, process.platform === "win32" ? "praex.cmd" : "bin/praex")
    const got = execFileSync(bin, ["--version"], { encoding: "utf8" }).trim()
    console.log(`smoke: ${bin} --version -> ${got}`)
    if (got !== version) throw new Error(`smoke: expected ${version}, got ${got}`)
  } finally {
    fs.rmSync(prefix, { recursive: true, force: true })
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.tag) {
    console.log("usage: node packaging/npm/build.mjs <tag> [--publish] [--smoke] [--out DIR] [--assets DIR] [--repo OWNER/REPO] [--npm-tag TAG] [--otp CODE]")
    process.exit(args.help ? 0 : 1)
  }
  const version = args.tag.replace(/^v/, "")
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`not a semver tag: ${args.tag}`)
  if (args.publish && version.includes("-") && args.npmTag === "latest") {
    throw new Error("prerelease versions need an explicit --npm-tag (for example next)")
  }

  console.log(`praex npm packages for ${args.tag} from ${args.repo} (${args.publish ? "PUBLISH" : "dry run"})`)
  const platforms = await fetchAssets(args, version)
  const pkgRoot = path.join(args.out, "packages")
  const tgzDir = path.join(args.out, "tarballs")
  fs.rmSync(tgzDir, { recursive: true, force: true })
  fs.mkdirSync(tgzDir, { recursive: true })

  const tarballs = []
  for (const p of platforms) tarballs.push(pack(buildPlatform(args, version, p, pkgRoot), tgzDir))
  const mainTgz = pack(buildMain(args, version, platforms, pkgRoot), tgzDir)
  tarballs.push(mainTgz)

  if (args.smoke) smoke(tarballs, version)

  // Platform packages first, so `@praex/cli` never points at versions that are not on npm yet.
  const { available, warnings } = publishPlatforms(platforms, version, {
    publishOne: (p) => publish(args, tarballs[platforms.indexOf(p)], p.pkg, version),
    everPublished,
  })
  if (args.publish) await waitForTarballs(available.map((p) => p.pkg), version)
  // @praex/cli lists only the platform packages npm has at this version.
  let main = mainTgz
  if (available.length !== platforms.length) {
    console.log(`@praex/cli ${version} lists ${available.map((p) => p.pkg).join(", ")} only`)
    main = pack(buildMain(args, version, available, pkgRoot), tgzDir)
  }
  const r = publish(args, main, "@praex/cli", version)
  if (!r.ok) throw new Error(`npm publish failed for @praex/cli@${version}`)

  if (warnings.length) console.log(`${warnings.length} warning(s), shown above:`)
  for (const w of warnings) printWarning(w)
  console.log(args.publish ? `published @praex/cli@${version}` : `dry run done; tarballs in ${tgzDir}; nothing was published`)
}

// Run only as a script, so the test file can import the helpers.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`error: ${err.message}`)
    process.exit(1)
  })
}
