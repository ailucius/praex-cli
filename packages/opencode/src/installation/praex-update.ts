import path from "path"
import os from "os"
import fs from "fs/promises"
import { inflateRawSync } from "zlib"
import { createHash, randomBytes } from "crypto"
import { InstallationLocal } from "@opencode-ai/core/installation/version"

// Praex release channel. praex.ai serves /dl/* straight from GCS, so a release
// is live the moment release.sh uploads it - no site deploy involved.
// PRAEX_DL_BASE overrides the channel for tests and future beta tracks.
const BASE_URL = process.env["PRAEX_DL_BASE"] || "https://praex.ai/dl"

export interface Manifest {
  version: string
  /** checksum of the release archive for THIS platform */
  sha256: string
  /** archive filename for THIS platform */
  asset: string
}

// Platforms we publish a binary for. Keyed by `${process.platform}-${process.arch}`.
export const ASSETS: Record<string, string> = {
  "linux-x64": "praex-linux-x64.tar.gz",
  "darwin-arm64": "praex-darwin-arm64.tar.gz",
  "darwin-x64": "praex-darwin-x64.tar.gz",
  "win32-x64": "praex-windows-x64.zip",
}

const LEGACY_ASSET = "praex-linux-x64.tar.gz"

function platformKey(platform: string = process.platform, arch: string = process.arch) {
  return `${platform}-${arch}`
}

/** The release archive this platform installs, or undefined when none ships. */
export function assetFor(platform: string = process.platform, arch: string = process.arch) {
  const key = platformKey(platform, arch)
  return Object.hasOwn(ASSETS, key) ? ASSETS[key] : undefined
}

/** latest.json keys its platform map by the archive's name: praex-windows-x64.zip -> windows-x64. */
export function manifestKey(asset: string) {
  return asset.replace(/^praex-/, "").replace(/\.(tar\.gz|zip)$/, "")
}

/** The program's file name inside a release archive. */
export function binaryName(platform: string = process.platform) {
  return platform === "win32" ? "praex.exe" : "praex"
}

export function supported() {
  // Local/source builds run under bun itself - overwriting process.execPath
  // there would clobber the bun binary, never the praex install.
  if (InstallationLocal) return false
  return assetFor() !== undefined
}

/** The release this platform should install, read from a parsed latest.json. */
export function parseManifest(
  json: unknown,
  platform: string = process.platform,
  arch: string = process.arch,
): Manifest | undefined {
  if (!json || typeof json !== "object") return undefined
  const { version, sha256, platforms } = json as Record<string, unknown>
  if (typeof version !== "string") return undefined

  const asset = assetFor(platform, arch)
  if (!asset) return undefined

  // Preferred shape: a per-platform map. Falls back to the flat top-level
  // sha256 (which is, and must stay, linux-x64) so a client reading a
  // manifest published before multi-platform releases still updates.
  const map = platforms && typeof platforms === "object" ? (platforms as Record<string, unknown>) : undefined
  const key = manifestKey(asset)
  const entry = map && Object.hasOwn(map, key) ? map[key] : undefined
  if (entry && typeof entry === "object") {
    const sum = (entry as Record<string, unknown>)["sha256"]
    const named = (entry as Record<string, unknown>)["asset"]
    // an entry that names a different file is a broken manifest, not a release for this platform
    if (typeof sum === "string" && (named === undefined || named === asset)) {
      return { version: version.replace(/^v/, ""), sha256: sum.toLowerCase(), asset }
    }
  }
  if (asset === LEGACY_ASSET && typeof sha256 === "string") {
    return { version: version.replace(/^v/, ""), sha256: sha256.toLowerCase(), asset }
  }
  return undefined
}

export async function fetchManifest(): Promise<Manifest | undefined> {
  const res = await fetch(`${BASE_URL}/latest.json`, {
    signal: AbortSignal.timeout(10_000),
    headers: { "cache-control": "no-cache" },
  }).catch(() => undefined)
  if (!res?.ok) return undefined
  const json: unknown = await res.json().catch(() => undefined)
  return parseManifest(json)
}

/** Throws unless the bytes match the manifest's sha256. */
export function checkDigest(bytes: Uint8Array, sha256: string) {
  const sum = createHash("sha256").update(bytes).digest("hex")
  if (sum !== sha256.toLowerCase()) throw new Error("checksum mismatch, refusing to install")
}

/**
 * The bytes of one file in a zip archive: stored or deflated, not encrypted, not zip64 (a release
 * binary is far below 4 GB). Read through the central directory, so archives written with data
 * descriptors work too. Throws when the file is missing or its CRC-32 or size do not match.
 * In process on purpose: Windows has no `unzip`, and `tar` there may be a Git Bash GNU tar that
 * cannot read zip files.
 */
export function extractZipEntry(zip: Uint8Array, name: string): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  const u16 = (at: number) => view.getUint16(at, true)
  const u32 = (at: number) => view.getUint32(at, true)
  // End of central directory record: 22 bytes, then a comment of up to 64 KiB.
  let eocd = -1
  for (let i = zip.length - 22; i >= 0 && i >= zip.length - 22 - 0xffff; i--) {
    if (u32(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error("the release archive is not a zip file")
  const count = u16(eocd + 10)
  let at = u32(eocd + 16)
  if (count === 0xffff || at === 0xffffffff) throw new Error("zip64 archives are not supported")
  const decoder = new TextDecoder()
  for (let n = 0; n < count; n++) {
    if (at + 46 > zip.length || u32(at) !== 0x02014b50) throw new Error("the zip archive is damaged")
    const flags = u16(at + 8)
    const method = u16(at + 10)
    const crc = u32(at + 16)
    const packed = u32(at + 20)
    const size = u32(at + 24)
    const nameLength = u16(at + 28)
    const local = u32(at + 42)
    const entry = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength))
    at += 46 + nameLength + u16(at + 30) + u16(at + 32)
    if (entry !== name) continue
    if (packed === 0xffffffff || size === 0xffffffff || local === 0xffffffff)
      throw new Error("zip64 archives are not supported")
    if (flags & 1) throw new Error("encrypted zip entries are not supported")
    if (local + 30 > zip.length || u32(local) !== 0x04034b50) throw new Error("the zip archive is damaged")
    const start = local + 30 + u16(local + 26) + u16(local + 28)
    const data = zip.subarray(start, start + packed)
    if (data.length !== packed) throw new Error("the zip archive is truncated")
    let out: Uint8Array
    if (method === 0) out = data
    else if (method === 8) out = new Uint8Array(inflateRawSync(data))
    else throw new Error(`unsupported zip compression method ${method}`)
    if (out.length !== size || Bun.hash.crc32(out) !== crc) throw new Error(`${name} in the zip archive is damaged`)
    return out
  }
  throw new Error(`the release archive has no ${name}`)
}

/**
 * Unpack a verified release archive into `dir` and return the path of the program inside it.
 * Zip (Windows) is read in process; tar.gz goes through the system tar like before.
 */
export async function unpack(bytes: Uint8Array, asset: string, dir: string, platform: string = process.platform) {
  const name = binaryName(platform)
  const binary = path.join(dir, name)
  if (asset.endsWith(".zip")) {
    await fs.writeFile(binary, extractZipEntry(bytes, name))
    return binary
  }
  const tarball = path.join(dir, "praex.tar.gz")
  await Bun.write(tarball, bytes)
  const untar = Bun.spawn({ cmd: ["tar", "xzf", tarball, "-C", dir], stdout: "ignore", stderr: "ignore" })
  if ((await untar.exited) !== 0) throw new Error("failed to extract release tarball")
  return binary
}

/** The file operations the swap needs; tests pass a fake with Windows' rules for a running exe. */
export interface SwapFs {
  copyFile(from: string, to: string): Promise<void>
  chmod(file: string, mode: number): Promise<void>
  rename(from: string, to: string): Promise<void>
  rm(file: string, opts: { force: boolean }): Promise<void>
  readdir(dir: string): Promise<string[]>
}

const nodeFs: SwapFs = {
  copyFile: (from, to) => fs.copyFile(from, to),
  chmod: (file, mode) => fs.chmod(file, mode),
  rename: (from, to) => fs.rename(from, to),
  rm: (file, opts) => fs.rm(file, opts),
  readdir: (dir) => fs.readdir(dir),
}

export interface SwapOptions {
  platform?: string
  fs?: SwapFs
  /** pause between attempts of a Windows move (default 100 ms; tests pass 0) */
  retryDelayMs?: number
}

/** A name for the replaced exe that no other praex process uses: `praex.exe.<pid>-<hex>.old`. */
function oldName(dest: string) {
  return `${dest}.${process.pid}-${randomBytes(4).toString("hex")}.old`
}

/**
 * The `.old` names this updater (`<exe>.<pid>-<8 hex>.old`) and install.ps1 (`<exe>.<8 hex>.old`)
 * write. Only these are ever removed, so a backup a user made by hand (praex.exe.old) is kept.
 */
export function isGeneratedOld(name: string, exe = "praex.exe") {
  const base = exe.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`^${base}\\.(\\d+-)?[0-9a-f]{8}\\.old$`, "i").test(name)
}

/** Windows codes for a file another process holds for a moment (an antivirus scanner opening a new exe). */
const BUSY = new Set(["EPERM", "EBUSY", "EACCES"])
const ATTEMPTS = 10

/** Rename, retried up to 10 times while the file is busy. Any other error, or the 10th, is thrown. */
async function moveWithRetry(io: SwapFs, from: string, to: string, delayMs: number) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await io.rename(from, to)
    } catch (err) {
      if (attempt >= ATTEMPTS || !BUSY.has((err as NodeJS.ErrnoException)?.code ?? "")) throw err
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}

/** Words only the error of a swap that could neither finish nor undo carries (replaceRunning). */
const STRANDED = "could not be moved back"

/**
 * For an update that failed in the background: the error toast when it left no praex.exe in place (a Windows swap that
 * could neither finish nor undo), so that a new terminal could not start praex and the user must rename the `.old` file.
 * The error may arrive wrapped (an UpgradeFailedError keeps its message). Undefined for every other failure: those stay
 * quiet, and the next start tries again.
 */
export function strandedToast(err: unknown) {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  if (!message.includes(STRANDED)) return undefined
  return {
    title: "Update could not finish",
    message: message.charAt(0).toUpperCase() + message.slice(1),
    variant: "error" as const,
    duration: 120_000,
  }
}

/**
 * Windows: a running exe cannot be overwritten or deleted, but it can be renamed. Move the current
 * one aside under a unique `.old` name, then move the new one in; each move is retried for about a
 * second while something holds the file. If the new one cannot be moved in, the old one goes back.
 * If that fails too, the error names the `.old` path so the user can rename it to praex.exe. The
 * `.old` file is never deleted here (it may be the running program); cleanupOldBinaries removes it
 * on a later start. Returns the `.old` path, or undefined when there was nothing to move aside.
 */
export async function replaceRunning(staged: string, dest: string, io: SwapFs = nodeFs, retryDelayMs = 100) {
  const old = oldName(dest)
  const moved = await moveWithRetry(io, dest, old, retryDelayMs).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err?.code === "ENOENT") return false
      throw err
    },
  )
  try {
    await moveWithRetry(io, staged, dest, retryDelayMs)
  } catch (err) {
    if (moved) {
      const restored = await moveWithRetry(io, old, dest, retryDelayMs).then(
        () => true,
        () => false,
      )
      if (!restored) {
        const reason = err instanceof Error ? err.message : String(err)
        throw new Error(
          `the new ${path.basename(dest)} could not be moved in (${reason}), and the previous one ${STRANDED}. ` +
            `It is at ${old}: rename it to ${path.basename(dest)}.`,
        )
      }
    }
    throw err
  }
  return moved ? old : undefined
}

/**
 * Remove the `.old` copies a Windows update or install.ps1 left beside `exe` (only the names they
 * generate). One still running in another terminal cannot be deleted; it stays until a later start.
 * Never throws. Returns how many went.
 */
export async function cleanupOldBinaries(exe: string = process.execPath, opts: SwapOptions = {}) {
  if ((opts.platform ?? process.platform) !== "win32") return 0
  const io = opts.fs ?? nodeFs
  const dir = path.dirname(exe)
  const names = await io.readdir(dir).catch(() => [] as string[])
  let removed = 0
  for (const name of names) {
    if (!isGeneratedOld(name, path.basename(exe))) continue
    if (
      await io.rm(path.join(dir, name), { force: true }).then(
        () => true,
        () => false,
      )
    )
      removed++
  }
  return removed
}

/**
 * Copy `binary` next to `dest` under a name no other praex process uses, then move it over
 * `dest`. Two terminals updating at once each stage their own file (10-20 audit F5: a shared
 * staged name let one process rename or delete another's half-written copy); the last rename
 * wins and both are complete binaries. The staged file is removed if anything fails.
 * On Windows the running exe is moved aside first (replaceRunning).
 */
export async function swapInto(binary: string, dest: string, opts: SwapOptions = {}) {
  const io = opts.fs ?? nodeFs
  const staged = path.join(path.dirname(dest), `.praex-update-${process.pid}-${randomBytes(6).toString("hex")}`)
  try {
    await io.copyFile(binary, staged)
    await io.chmod(staged, 0o755)
    if ((opts.platform ?? process.platform) === "win32") await replaceRunning(staged, dest, io, opts.retryDelayMs)
    else await io.rename(staged, dest)
  } finally {
    await io.rm(staged, { force: true }).catch(() => {})
  }
}

type DownloadFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>

/**
 * Download a release archive, continuing from the byte it stopped at when the connection is cut.
 * One request used to carry the whole archive under a 5 minute limit, and the site ends a request at about the
 * same point, so a connection slower than about 2 Mbit/s never got the 73 MB archive and every retry began at zero.
 * Each attempt now has its own time limit and asks only for what is missing (`Range: bytes=<have>-`). A server
 * that answers with the whole file is read from the start again. Three attempts in a row that bring no bytes end
 * it. The caller checks the digest of what comes back.
 */
export async function download(
  url: string,
  opts: { fetch?: DownloadFetch; attemptMs?: number; maxAttempts?: number; maxStalls?: number } = {},
): Promise<Uint8Array> {
  const get: DownloadFetch = opts.fetch ?? ((u, init) => fetch(u, init))
  const attemptMs = opts.attemptMs ?? 240_000
  const maxAttempts = opts.maxAttempts ?? 40
  const maxStalls = opts.maxStalls ?? 3
  let parts: Uint8Array[] = []
  let have = 0
  let stalls = 0
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const before = have
    const res = await get(url, {
      headers: have > 0 ? { range: `bytes=${have}-` } : undefined,
      signal: AbortSignal.timeout(attemptMs),
    }).catch(() => undefined)
    // An answer that is not the file ends it at once, on the first request and on a later one.
    if (res && res.status !== 200 && res.status !== 206) throw new Error(`download failed (HTTP ${res.status})`)
    if (res) {
      if (res.status === 200 && have > 0) {
        // the whole file again: what was kept is dropped
        parts = []
        have = 0
      }
      if (res.status === 206) {
        const start = Number(/^bytes (\d+)-/.exec(res.headers.get("content-range") ?? "")?.[1] ?? Number.NaN)
        if (start !== have) throw new Error(`download failed (asked for byte ${have}, the server sent from ${start})`)
      }
      const reader = res.body?.getReader()
      const done = await (async () => {
        if (!reader) return false
        while (true) {
          const next = await reader.read()
          if (next.done) return true
          parts.push(next.value)
          have += next.value.length
        }
      })().catch(() => false)
      if (done) {
        const out = new Uint8Array(have)
        let at = 0
        for (const part of parts) {
          out.set(part, at)
          at += part.length
        }
        return out
      }
    }
    stalls = have > before ? 0 : stalls + 1
    if (stalls >= maxStalls) break
  }
  throw new Error(`download failed (the connection kept dropping; ${have} bytes arrived)`)
}

/**
 * Download the latest release, verify its checksum against the manifest, and
 * replace the installed binary. On Linux and macOS the running process keeps its
 * old inode; on Windows the running exe is renamed aside first. Either way the
 * new version applies on next launch. Returns the installed version.
 */
export async function apply(manifest?: Manifest): Promise<string> {
  if (!supported()) throw new Error(`praex self-update does not ship a binary for ${platformKey()}`)
  const m = manifest ?? (await fetchManifest())
  if (!m) throw new Error("could not reach the praex release channel")

  const dest = process.execPath
  const destDir = path.dirname(dest)
  const writable = await fs
    .access(destDir, fs.constants.W_OK)
    .then(() => true)
    .catch(() => false)
  if (!writable) throw new Error(`no write access to ${destDir}`)

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "praex-update-"))
  try {
    const bytes = await download(`${BASE_URL}/${m.asset}`)
    checkDigest(bytes, m.sha256)

    const binary = await unpack(bytes, m.asset, tmp)

    // Stage next to the destination so the final rename stays on one filesystem
    // and is atomic even while another praex process is running.
    await swapInto(binary, dest)
    return m.version
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}
