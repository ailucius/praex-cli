// node --test packaging/npm/build.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  PLATFORMS,
  buildMain,
  buildPlatform,
  mainReadme,
  platformFailure,
  platformSentence,
  publishPlatforms,
  publishStep,
  tarballUrl,
  waitForTarballs,
} from "./build.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const has = (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0

function clock() {
  let t = 0
  return { now: () => t, sleep: async (ms) => void (t += ms) }
}

test("tarball URLs for plain and scoped names", () => {
  assert.equal(
    tarballUrl("praex-linux-x64", "0.1.63"),
    "https://registry.npmjs.org/praex-linux-x64/-/praex-linux-x64-0.1.63.tgz",
  )
  assert.equal(tarballUrl("@praex/cli", "0.1.63"), "https://registry.npmjs.org/@praex/cli/-/cli-0.1.63.tgz")
})

test("waits until every tarball downloads", async () => {
  const c = clock()
  const seen = []
  // linux appears after three checks, the Macs at once
  let linuxChecks = 0
  const fetchImpl = async (url, init) => {
    seen.push(init.method)
    if (url.includes("praex-linux-x64")) return { ok: ++linuxChecks >= 3 }
    return { ok: true }
  }
  await waitForTarballs(["praex-linux-x64", "praex-darwin-x64"], "0.1.63", { fetchImpl, ...c, everyMs: 20_000 })
  assert.equal(linuxChecks, 3)
  assert.equal(c.now(), 40_000)
  assert.ok(seen.every((m) => m === "HEAD"))
})

test("fails after the timeout and names what is missing", async () => {
  const c = clock()
  const fetchImpl = async (url) => ({ ok: !url.includes("praex-linux-x64") })
  await assert.rejects(
    waitForTarballs(["praex-linux-x64", "praex-darwin-arm64"], "0.1.63", {
      fetchImpl,
      ...c,
      timeoutMs: 60_000,
      everyMs: 20_000,
    }),
    /praex-linux-x64; @praex\/cli was NOT published/,
  )
})

test("a network error counts as not there yet", async () => {
  const c = clock()
  let calls = 0
  const fetchImpl = async () => {
    if (++calls === 1) throw new Error("ECONNRESET")
    return { ok: true }
  }
  await waitForTarballs(["praex-darwin-arm64"], "0.1.63", { fetchImpl, ...c })
  assert.equal(calls, 2)
})

test("a version already on npm is skipped in the dry run and the real run", () => {
  assert.equal(publishStep(false, true), "skip")
  assert.equal(publishStep(true, true), "skip")
  assert.equal(publishStep(false, false), "dry-run")
  assert.equal(publishStep(true, false), "publish")
})

// ---- a platform package npm refuses ----

const E404 = "npm error code E404\nnpm error 404 Not Found - PUT https://registry.npmjs.org/praex-windows-x64 - Not found\n"
const E403 = "npm error code E403\nnpm error 403 403 Forbidden - PUT https://registry.npmjs.org/praex-linux-x64\n"

test("a new package name refused with E404 or E403 is a warning; anything else is an error", () => {
  assert.equal(platformFailure(E404, false), "warn")
  assert.equal(platformFailure(E403, false), "warn")
  // a package npm already has: its trusted publisher is set, so a refusal is a real problem
  assert.equal(platformFailure(E404, true), "error")
  assert.equal(platformFailure(E403, true), "error")
  // other failures stop the run even for a new name
  assert.equal(platformFailure("npm error code ETIMEDOUT\n", false), "error")
  assert.equal(platformFailure("npm error code E500\n", false), "error")
})

const byPkg = (name) => PLATFORMS.find((p) => p.pkg === name)

test("a new platform npm refuses is left out, the warning shows at once; the others and @praex/cli go out without it", () => {
  const events = []
  const list = [byPkg("praex-linux-x64"), byPkg("praex-windows-x64"), byPkg("praex-darwin-arm64"), byPkg("praex-darwin-x64")]
  const { available, warnings } = publishPlatforms(list, "0.1.80", {
    publishOne: (p) => {
      events.push(`publish ${p.pkg}`)
      return p.pkg === "praex-windows-x64" ? { ok: false, output: E404 } : { ok: true, output: "" }
    },
    everPublished: (name) => name !== "praex-windows-x64",
    warn: (w) => events.push(`warn ${w.split(" ")[0]}`),
  })
  // the warning comes right after the failure, before the next platform
  assert.deepEqual(events, [
    "publish praex-linux-x64",
    "publish praex-windows-x64",
    "warn praex-windows-x64@0.1.80",
    "publish praex-darwin-arm64",
    "publish praex-darwin-x64",
  ])
  assert.deepEqual(available.map((p) => p.pkg), ["praex-linux-x64", "praex-darwin-arm64", "praex-darwin-x64"])
  assert.equal(warnings.length, 1)
  assert.equal(
    warnings[0],
    "praex-windows-x64@0.1.80 was not published (E404: a new npm package; publish it once by hand and add the trusted publisher). " +
      "@praex/cli 0.1.80 goes out without Windows x64; Windows x64 reaches npm with the next release (rerunning this one will not add it to 0.1.80).",
  )

  // and @praex/cli built from what went out lists only those, and its README claims only those
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "praex-npm-avail-"))
  try {
    const dir = buildMain(ARGS, "0.1.80", available, tmp)
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
    assert.deepEqual(Object.keys(pkg.optionalDependencies), ["praex-linux-x64", "praex-darwin-arm64", "praex-darwin-x64"])
    const readme = fs.readFileSync(path.join(dir, "README.md"), "utf8")
    assert.match(readme, /^npm installs one prebuilt binary for your machine: Linux x64, macOS Apple Silicon and macOS Intel\. Node 18/m)
    assert.doesNotMatch(readme.match(/^npm installs[^\n]*/m)[0], /Windows/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("@praex/cli is never published without Linux x64 and a macOS build", () => {
  const ok = () => ({ ok: true, output: "" })
  const refused = (names) => (p) => (names.includes(p.pkg) ? { ok: false, output: E404 } : { ok: true, output: "" })
  const never = () => false
  const quiet = () => {}
  // Linux x64 refused (as a new name)
  assert.throws(
    () =>
      publishPlatforms([byPkg("praex-linux-x64"), byPkg("praex-darwin-arm64"), byPkg("praex-windows-x64")], "0.1.80", {
        publishOne: refused(["praex-linux-x64"]),
        everPublished: never,
        warn: quiet,
      }),
    /^Error: @praex\/cli 0\.1\.80 was NOT published: npm has no praex-linux-x64 at this version \(published: praex-darwin-arm64, praex-windows-x64\)$/,
  )
  // both macOS builds refused
  assert.throws(
    () =>
      publishPlatforms([byPkg("praex-linux-x64"), byPkg("praex-darwin-arm64"), byPkg("praex-darwin-x64")], "0.1.80", {
        publishOne: refused(["praex-darwin-arm64", "praex-darwin-x64"]),
        everPublished: never,
        warn: quiet,
      }),
    /npm has no macOS package at this version \(published: praex-linux-x64\)/,
  )
  // a release without Linux at all
  assert.throws(
    () => publishPlatforms([byPkg("praex-darwin-arm64")], "0.1.80", { publishOne: ok, everPublished: never, warn: quiet }),
    /npm has no praex-linux-x64 at this version/,
  )
  // Linux x64 and one macOS build is enough
  const { available } = publishPlatforms([byPkg("praex-linux-x64"), byPkg("praex-darwin-x64")], "0.1.80", {
    publishOne: ok,
    everPublished: never,
    warn: quiet,
  })
  assert.deepEqual(available.map((p) => p.pkg), ["praex-linux-x64", "praex-darwin-x64"])
})

test("the README names exactly the platforms @praex/cli lists", () => {
  const all = [byPkg("praex-linux-x64"), byPkg("praex-darwin-arm64"), byPkg("praex-darwin-x64"), byPkg("praex-windows-x64")]
  assert.equal(
    platformSentence(all),
    "npm installs one prebuilt binary for your machine: Linux x64, macOS Apple Silicon, macOS Intel and Windows x64. ",
  )
  assert.match(mainReadme(all), /: Linux x64, macOS Apple Silicon, macOS Intel and Windows x64\. Node 18 or newer/)
  // the source README must keep the sentence the build rewrites
  assert.throws(() => mainReadme(all, "# @praex/cli\n\nno platform sentence here\n"), /lost its 'npm installs one prebuilt binary' sentence/)
})

test("a platform npm already has failing stops the run before @praex/cli", () => {
  assert.throws(
    () =>
      publishPlatforms([byPkg("praex-linux-x64"), byPkg("praex-windows-x64")], "0.1.80", {
        publishOne: (p) => (p.pkg === "praex-linux-x64" ? { ok: false, output: E403 } : { ok: true, output: "" }),
        everPublished: () => true,
      }),
    /npm publish failed for praex-linux-x64@0\.1\.80/,
  )
})

test("versions already on npm count as there; nothing publishable at all is an error", () => {
  const { available, warnings } = publishPlatforms([byPkg("praex-linux-x64"), byPkg("praex-darwin-arm64")], "0.1.80", {
    publishOne: () => ({ ok: true, output: "" }), // publish() reports a skipped (already published) version as ok
    everPublished: () => true,
  })
  assert.equal(available.length, 2)
  assert.deepEqual(warnings, [])
  assert.throws(
    () =>
      publishPlatforms([byPkg("praex-windows-x64")], "0.1.80", {
        publishOne: () => ({ ok: false, output: E404 }),
        everPublished: () => false,
        warn: () => {},
      }),
    /@praex\/cli 0\.1\.80 was NOT published: npm has no praex-linux-x64 and no macOS package at this version \(published: none\)/,
  )
})

// ---- Windows: the release zip becomes praex-windows-x64, and the launcher runs praex.exe ----

const WIN = PLATFORMS.find((p) => p.pkg === "praex-windows-x64")
const ARGS = { repo: "ailucius/praex-cli" }

// A zip the way release.sh writes it (python zipfile, the file at the root).
function writeZip(zip, name, bytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "praex-npm-zipsrc-"))
  try {
    fs.writeFileSync(path.join(dir, name), bytes)
    execFileSync("python3", [
      "-I",
      "-c",
      "import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED); z.write(sys.argv[2], sys.argv[3]); z.close()",
      zip,
      path.join(dir, name),
      name,
    ])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test("the windows entry maps praex-windows-x64.zip to the win32 x64 package", () => {
  assert.deepEqual(
    { asset: WIN.asset, pkg: WIN.pkg, os: WIN.os, cpu: WIN.cpu },
    { asset: "praex-windows-x64.zip", pkg: "praex-windows-x64", os: "win32", cpu: "x64" },
  )
})

test("the windows zip is packaged as praex-windows-x64 with bin/praex.exe", { skip: !has("python3") || !has("unzip") }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "praex-npm-win-"))
  try {
    const exe = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(50_000, 1)])
    const zip = path.join(tmp, WIN.asset)
    writeZip(zip, "praex.exe", exe)
    const dir = buildPlatform(ARGS, "0.0.0-test", { ...WIN, file: zip }, path.join(tmp, "packages"))
    assert.ok(fs.readFileSync(path.join(dir, "bin", "praex.exe")).equals(exe))
    assert.equal(fs.existsSync(path.join(dir, "bin", "praex")), false)
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
    assert.equal(pkg.name, "praex-windows-x64")
    assert.deepEqual(pkg.os, ["win32"])
    assert.deepEqual(pkg.cpu, ["x64"])
    assert.equal(pkg.libc, undefined)
    for (const f of ["LICENSE", "THIRD-PARTY-NOTICES.md", "README.md"]) assert.ok(fs.existsSync(path.join(dir, f)), f)
    // what npm would put in the tarball
    const packed = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))
    const files = packed[0].files.map((f) => f.path).sort()
    assert.ok(files.includes("bin/praex.exe"), files.join(", "))

    // a zip without praex.exe at its root is refused
    const wrong = path.join(tmp, "wrong.zip")
    writeZip(wrong, "opencode.exe", exe)
    assert.throws(
      () => buildPlatform(ARGS, "0.0.0-test", { ...WIN, file: wrong }, path.join(tmp, "packages")),
      /does not contain praex\.exe/,
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("@praex/cli lists praex-windows-x64 as an optional dependency when the release has it", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "praex-npm-main-"))
  try {
    const linux = PLATFORMS.find((p) => p.pkg === "praex-linux-x64")
    const dir = buildMain(ARGS, "0.0.0-test", [linux, WIN], tmp)
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
    assert.deepEqual(pkg.optionalDependencies, { "praex-linux-x64": "0.0.0-test", "praex-windows-x64": "0.0.0-test" })
    assert.deepEqual(pkg.bin, { praex: "bin/praex" })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// An installed layout: node_modules/@praex/cli (the launcher) next to one platform package whose
// binary is a small script that reports what it was started with. FAKE_PLATFORM makes the launcher
// believe it runs on that platform (a preload sets process.platform and process.arch).
function installLayout(platformPkg, exeName, script) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "praex-npm-launch-"))
  const main = path.join(root, "node_modules", "@praex", "cli")
  fs.mkdirSync(path.join(main, "bin"), { recursive: true })
  fs.copyFileSync(path.join(here, "launcher", "praex"), path.join(main, "bin", "praex"))
  fs.writeFileSync(
    path.join(main, "package.json"),
    JSON.stringify({ name: "@praex/cli", version: "0.0.0-test", optionalDependencies: { [platformPkg]: "0.0.0-test" } }),
  )
  const plat = path.join(root, "node_modules", platformPkg)
  fs.mkdirSync(path.join(plat, "bin"), { recursive: true })
  fs.writeFileSync(path.join(plat, "package.json"), JSON.stringify({ name: platformPkg, version: "0.0.0-test" }))
  fs.writeFileSync(path.join(plat, "bin", exeName), script)
  fs.chmodSync(path.join(plat, "bin", exeName), 0o755)
  const preload = path.join(root, "fake-platform.cjs")
  fs.writeFileSync(
    preload,
    'const [p, a] = process.env.FAKE_PLATFORM.split("-"); Object.defineProperty(process, "platform", { value: p }); Object.defineProperty(process, "arch", { value: a })\n',
  )
  return { root, launcher: path.join(main, "bin", "praex"), preload }
}

const REPORT = '#!/bin/sh\necho "$(basename "$0") $* autoupdate=$PRAEX_DISABLE_AUTOUPDATE"\nexit 7\n'

test("on Windows the launcher finds praex-windows-x64 and runs bin/praex.exe with the arguments", { skip: process.platform === "win32" }, () => {
  const l = installLayout("praex-windows-x64", "praex.exe", REPORT)
  try {
    const env = { ...process.env, FAKE_PLATFORM: "win32-x64" }
    delete env.PRAEX_DISABLE_AUTOUPDATE
    delete env.OPENCODE_DISABLE_AUTOUPDATE
    delete env.PRAEX_BIN_PATH
    const r = spawnSync(process.execPath, ["-r", l.preload, l.launcher, "--version", "a b"], { env, encoding: "utf8" })
    assert.equal(r.stdout.trim(), "praex.exe --version a b autoupdate=1")
    assert.equal(r.status, 7)

    // Windows on Arm has no npm build: a clear message, not a crash
    const arm = spawnSync(process.execPath, ["-r", l.preload, l.launcher], { env: { ...env, FAKE_PLATFORM: "win32-arm64" }, encoding: "utf8" })
    assert.equal(arm.status, 1)
    assert.match(arm.stderr, /no npm build for win32-arm64/)
  } finally {
    fs.rmSync(l.root, { recursive: true, force: true })
  }
})

// Windows delivers Ctrl+C to every process on the console, praex.exe included, so the launcher must not
// kill praex.exe on SIGINT (child.kill there is an abrupt TerminateProcess) and must not exit before it.
// On Linux and macOS it forwards the signal as before. The script notes a forwarded SIGINT (a
// Linux test cannot show Windows' abrupt kill, but it can show whether the launcher sent anything).
const SLOW = '#!/bin/sh\ntrap "echo forwarded" INT\nsleep 1\necho finished\nexit 3\n'

function interrupted(fake) {
  const l = installLayout(fake.startsWith("win32") ? "praex-windows-x64" : "praex-linux-x64", fake.startsWith("win32") ? "praex.exe" : "praex", SLOW)
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-r", l.preload, l.launcher], { env: { ...process.env, FAKE_PLATFORM: fake }, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    child.stdout.on("data", (d) => (out += d))
    setTimeout(() => child.kill("SIGINT"), 300)
    child.on("exit", (code, signal) => {
      fs.rmSync(l.root, { recursive: true, force: true })
      resolve({ out: out.trim(), code, signal })
    })
  })
}

test("on Windows the launcher sends praex.exe nothing on Ctrl+C and exits with its own code", { skip: process.platform === "win32" }, async () => {
  assert.deepEqual(await interrupted("win32-x64"), { out: "finished", code: 3, signal: null })
})

test("on Linux the launcher still forwards SIGINT to praex and waits for its exit code", { skip: process.platform === "win32" }, async () => {
  assert.deepEqual(await interrupted("linux-x64"), { out: "forwarded\nfinished", code: 3, signal: null })
})
