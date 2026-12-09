// Windows release check for a Windows CI runner (not a bun test file: it changes this user's PATH and
// %LOCALAPPDATA%\Praex). Both parts fetch from a local release channel (latest.json and the zip, in the
// format release.sh publishes) served by this process:
//   1. a live `praex upgrade --force` while the same praex.exe runs `praex serve`: the new exe runs, one .old
//      is left (the running build, moved aside, not deleted), the server keeps answering, and the next start
//      removes the .old once the server is gone;
//   2. install.ps1 under Windows PowerShell 5.1 (`irm | iex`): the install, the HKCU PATH entry (written
//      once, REG_EXPAND_SZ), and a second install over the first while the installed praex.exe runs.
//
//   bun test/installation/windows-live.ts --old <praex.exe> --new <newer praex.exe> --installer <install.ps1>
import { createHash } from "crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, copyFileSync } from "fs"
import fs from "fs/promises"
import net from "net"
import os from "os"
import path from "path"
import { isGeneratedOld } from "../../src/installation/praex-update"

function arg(name: string) {
  const i = process.argv.indexOf(name)
  if (i < 0 || !process.argv[i + 1]) throw new Error(`missing ${name}`)
  return path.resolve(process.argv[i + 1])
}
const OLD = arg("--old")
const NEW = arg("--new")
const INSTALLER = arg("--installer")
if (process.platform !== "win32") throw new Error("this check runs on Windows only")

const TASKKILL = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe")
const REG = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe")
const ansi = /\x1b\[[0-9;?]*[A-Za-z]/g

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex")
const olds = (dir: string) => readdirSync(dir).filter((n) => isGeneratedOld(n))

function check(cond: unknown, what: string, detail?: string) {
  if (!cond) {
    console.error(`  FAIL: ${what}`)
    if (detail) console.error(detail.replace(ansi, "").replace(/^/gm, "    "))
    process.exit(1)
  }
  console.log(`  ok: ${what}`)
}

// Async on purpose: the channel is served from this process, so a blocking spawn would hang it.
async function run(cmd: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn(cmd, { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", stdin: "ignore" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out: (out + err).replace(ansi, "") }
}
const versionOf = async (exe: string) => (await run([exe, "--version"])).out.trim().split(/\r?\n/).at(-1) ?? ""

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const s = net.createServer()
    s.once("error", reject)
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })
}

async function health(port: number, timeoutMs = 2000) {
  return fetch(`http://127.0.0.1:${port}/global/health`, { signal: AbortSignal.timeout(timeoutMs) })
    .then((r) => r.status)
    .catch(() => 0)
}

// `praex serve` from `exe`; resolves once /global/health answers 200.
async function serve(exe: string) {
  const port = await freePort()
  const proc = Bun.spawn([exe, "serve", "--port", String(port)], {
    env: { ...process.env, PRAEX_DISABLE_AUTOUPDATE: "1" },
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
  })
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline && (await health(port)) !== 200) {
    if (proc.exitCode !== null) break
    await Bun.sleep(300)
  }
  return { proc, port }
}

async function stop(proc: ReturnType<typeof Bun.spawn>) {
  await run([TASKKILL, "/T", "/F", "/PID", String(proc.pid)])
  await proc.exited
}

// A start of `exe` after the processes that held the .old are gone. Windows can keep an image file open for a
// moment after its process ends, so up to five starts, a second apart; prints how many it took.
async function nextStartRemovesOld(exe: string) {
  const dir = path.dirname(exe)
  for (let i = 1; i <= 5; i++) {
    await Bun.sleep(1000)
    await versionOf(exe)
    if (olds(dir).length === 0) return i
  }
  return 0
}

async function userPath() {
  const r = await run([REG, "query", "HKCU\\Environment", "/v", "Path"])
  const m = r.out.match(/^\s*Path\s+(REG_\w+)\s+(.*)$/im)
  return { kind: m?.[1] ?? "", entries: (m?.[2] ?? "").split(";").map((e) => e.trim()).filter(Boolean) }
}

// ---- the local release channel ----
const root = await fs.mkdtemp(path.join(os.tmpdir(), "praex-live-"))
const oldVersion = await versionOf(OLD)
const newVersion = await versionOf(NEW)
console.log(`old build: ${oldVersion}, new build: ${newVersion}`)
check(oldVersion && newVersion && oldVersion !== newVersion, "two builds with different versions")

const dl = path.join(root, "dl")
mkdirSync(dl)
const zip = path.join(dl, "praex-windows-x64.zip")
// the release's own format (release.sh): python zipfile, deflated, praex.exe at the root
const zipped = await run([
  "python",
  "-I",
  "-c",
  "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z: z.write(sys.argv[2], 'praex.exe')",
  zip,
  NEW,
])
check(zipped.code === 0, "release zip written (python zipfile, deflated)", zipped.out)
// latest.json naming the zip with its real checksum, or a wrong one
const publish = (sha = sha256(zip)) =>
  writeFileSync(
    path.join(dl, "latest.json"),
    JSON.stringify({
      version: newVersion,
      sha256: "0".repeat(64),
      platforms: { "windows-x64": { asset: "praex-windows-x64.zip", sha256: sha } },
    }),
  )
const WRONG = "1".repeat(64)
publish()
const channel = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const p = new URL(req.url).pathname
    if (p === "/install.ps1") return new Response(Bun.file(INSTALLER), { headers: { "content-type": "text/plain; charset=utf-8" } })
    if (p === "/dl/latest.json") return new Response(Bun.file(path.join(dl, "latest.json")), { headers: { "content-type": "application/json" } })
    if (p === "/dl/praex-windows-x64.zip") return new Response(Bun.file(zip), { headers: { "content-type": "application/zip" } })
    return new Response("not found", { status: 404 })
  },
})
const base = `http://127.0.0.1:${channel.port}`
console.log(`channel: ${base} (latest.json says ${newVersion})`)

// ---- 1. live upgrade over a running praex.exe ----
console.log("\n== praex upgrade while praex serve runs from the same exe ==")
const bin = path.join(root, "live", "bin")
mkdirSync(bin, { recursive: true })
const exe = path.join(bin, "praex.exe")
copyFileSync(OLD, exe)
const live = await serve(exe)
check((await health(live.port)) === 200, `praex ${oldVersion} serve answers /global/health (pid ${live.proc.pid})`)

// a wrong checksum in latest.json: the upgrade refuses and nothing in the folder changes
publish(WRONG)
const refused = await run([exe, "upgrade", "--force"], { PRAEX_DL_BASE: `${base}/dl` })
check(refused.code !== 0, `with a wrong checksum praex upgrade exits ${refused.code}`, refused.out)
check(refused.out.includes("checksum mismatch"), "it says checksum mismatch", refused.out)
check(readdirSync(bin).join(",") === "praex.exe" && (await versionOf(exe)) === oldVersion, `praex.exe is still ${oldVersion}, nothing else in the folder`, readdirSync(bin).join("\n"))
publish()

const up = await run([exe, "upgrade", "--force"], { PRAEX_DL_BASE: `${base}/dl` })
for (const line of up.out.split(/\r?\n/).filter((l) => /Updat|Restart|fail|error/i.test(l))) console.log(`  | ${line.trim()}`)
check(up.code === 0, "praex upgrade --force exited 0", up.out)
check(up.out.includes(`Updated to v${newVersion}`), `it says Updated to v${newVersion}`, up.out)
check((await versionOf(exe)) === newVersion, `praex.exe now runs as ${newVersion}`)
const aside = olds(bin)
check(aside.length === 1, `one .old beside it: ${aside.join(", ")}`, readdirSync(bin).join("\n"))
check(sha256(path.join(bin, aside[0])) === sha256(OLD), "the .old is the previous build, moved aside while it ran, not deleted")
check(live.proc.exitCode === null && (await health(live.port)) === 200, "the running server (the previous build) still answers")
await stop(live.proc)
const tries = await nextStartRemovesOld(exe)
check(tries > 0, `the next start removed the .old once the server was gone (start ${tries})`, readdirSync(bin).join("\n"))
check(readdirSync(bin).join(",") === "praex.exe", "only praex.exe is left in the folder", readdirSync(bin).join("\n"))

// ---- 2. install.ps1 under Windows PowerShell 5.1 ----
console.log("\n== install.ps1 under Windows PowerShell 5.1 (irm | iex) ==")
const local = process.env.LOCALAPPDATA
check(local, "LOCALAPPDATA is set")
const dir = path.join(local!, "Praex", "bin")
check(!existsSync(dir), `no earlier install in ${dir}`)
const want = dir.toLowerCase()
const listed = (entries: string[]) => entries.filter((e) => e.replace(/\\+$/, "").toLowerCase() === want).length
check(listed((await userPath()).entries) === 0, "the user PATH does not list it yet")

const ps = (command: string) =>
  run(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command], { PRAEX_BASE_URL: base })

// a wrong checksum in latest.json: the installer stops and installs nothing
publish(WRONG)
const mismatch = await ps(`irm ${base}/install.ps1 | iex`)
check(mismatch.code !== 0, `with a wrong checksum install.ps1 exits ${mismatch.code}`, mismatch.out)
check(mismatch.out.includes("checksum mismatch for praex-windows-x64.zip. Nothing was installed."), "it says checksum mismatch, nothing installed", mismatch.out)
check(!existsSync(path.join(dir, "praex.exe")), `no praex.exe in ${dir}`)
check(listed((await userPath()).entries) === 0, "the user PATH was not touched")
publish()

const first = await ps(`'PowerShell ' + $PSVersionTable.PSVersion.ToString(); irm ${base}/install.ps1 | iex`)
for (const line of first.out.split(/\r?\n/).filter((l) => l.trim())) console.log(`  | ${line.trim()}`)
check(first.code === 0, "the first install exited 0", first.out)
check(/PowerShell 5\.1\./.test(first.out), "it ran under Windows PowerShell 5.1")
check(first.out.includes(`Installed: ${dir}\\praex.exe (${newVersion})`), `installed ${newVersion} to ${dir}`)
check(first.out.includes(`Added ${dir} to your user PATH.`), "it says it added the folder to the user PATH")
const afterFirst = await userPath()
check(afterFirst.kind === "REG_EXPAND_SZ", `HKCU\\Environment Path is ${afterFirst.kind}`)
check(listed(afterFirst.entries) === 1, "the user PATH lists the folder once")
check((await versionOf(path.join(dir, "praex.exe"))) === newVersion, "the installed praex.exe runs")

const running = await serve(path.join(dir, "praex.exe"))
check((await health(running.port)) === 200, "the installed praex.exe serve runs during the second install")
const second = await ps(`irm ${base}/install.ps1 | iex`)
for (const line of second.out.split(/\r?\n/).filter((l) => l.trim())) console.log(`  | ${line.trim()}`)
check(second.code === 0, "the second install over the first exited 0", second.out)
check(!second.out.includes("Added "), "it did not add the folder to PATH again")
check(listed((await userPath()).entries) === 1, "the user PATH still lists it once")
check(olds(dir).length === 1, `the running praex.exe was moved aside, not deleted: ${olds(dir).join(", ")}`)
check(running.proc.exitCode === null && (await health(running.port)) === 200, "the server it replaced still answers")
await stop(running.proc)
const tries2 = await nextStartRemovesOld(path.join(dir, "praex.exe"))
check(tries2 > 0, `the next start removed the .old (start ${tries2})`, readdirSync(dir).join("\n"))

channel.stop(true)
console.log("\nWINDOWS LIVE CHECK PASSED")
process.exit(0)
