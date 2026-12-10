import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { deflateRawSync } from "node:zlib"
import { Effect, Schema } from "effect"
import { GlobalBus } from "../../src/bus/global"
import { reportFailure } from "../../src/cli/upgrade"
import { UpgradeFailedError } from "../../src/installation"
import { TuiEvent } from "../../src/server/tui-event"
import { errorMessage } from "../../src/util/error"
import {
  assetFor,
  binaryName,
  cleanupOldBinaries,
  extractZipEntry,
  isGeneratedOld,
  manifestKey,
  parseManifest,
  replaceRunning,
  strandedToast,
  swapInto,
  unpack,
  type SwapFs,
} from "../../src/installation/praex-update"

// ---- a zip writer for the tests, with its own CRC-32 (not the one the code under test uses) ----

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(bytes: Uint8Array) {
  let c = 0xffffffff
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function makeZip(files: { name: string; data: Uint8Array; method?: 0 | 8 }[], comment = "") {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const f of files) {
    const method = f.method ?? 8
    const packed = method === 8 ? deflateRawSync(f.data) : Buffer.from(f.data)
    const name = Buffer.from(f.name)
    const crc = crc32(f.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(f.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(packed.length, 20)
    central.writeUInt32LE(f.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, packed)
    centrals.push(central, name)
    offset += local.length + name.length + packed.length
  }
  const dir = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(Buffer.byteLength(comment), 20)
  return new Uint8Array(Buffer.concat([...locals, dir, end, Buffer.from(comment)]))
}

// a fake exe: compressible, with every byte value in it
const EXE = new Uint8Array(Buffer.concat([Buffer.from("MZ"), Buffer.alloc(300_000, 7), Buffer.from(Array.from({ length: 256 }, (_, i) => i))]))

// ---- a fake file system with Windows' rules for a running exe ----
// A locked file is a running image: it cannot be overwritten, deleted or replaced, but it can be
// renamed, and the lock moves with it (the process keeps running from the new name).
// Paths are kept with forward slashes: on Windows the code under test joins with backslashes.
const slash = (p: string) => p.replaceAll("\\", "/")

class WindowsFs implements SwapFs {
  files = new Map<string, { data: string; locked: boolean }>()
  /** fail a move of a staged update (".praex-update-*") onto this path, like a scanner holding the file */
  failRenameTo?: string
  /** further faults: a move that matches fails with `code`, `times` times (Infinity: always) */
  faults: { match: (from: string, to: string) => boolean; code: string; times: number }[] = []
  calls: string[] = []
  constructor(entries: Record<string, string>, locked: string[] = []) {
    for (const [p, data] of Object.entries(entries)) this.files.set(p, { data, locked: locked.includes(p) })
    // every method sees forward-slash paths, whatever the platform's path module produced
    const raw = { copyFile: this.copyFile, chmod: this.chmod, rename: this.rename, rm: this.rm, readdir: this.readdir }
    this.copyFile = (from, to) => raw.copyFile.call(this, slash(from), slash(to))
    this.chmod = (file, mode) => raw.chmod.call(this, slash(file), mode)
    this.rename = (from, to) => raw.rename.call(this, slash(from), slash(to))
    this.rm = (file, opts) => raw.rm.call(this, slash(file), opts)
    this.readdir = (dir) => raw.readdir.call(this, slash(dir))
  }
  private err(code: string, op: string, p: string) {
    return Object.assign(new Error(`${code}: ${op} '${p}'`), { code })
  }
  async copyFile(from: string, to: string) {
    this.calls.push(`copy ${path.basename(from)} -> ${path.basename(to)}`)
    const src = this.files.get(from)
    if (!src) throw this.err("ENOENT", "copyfile", from)
    if (this.files.get(to)?.locked) throw this.err("EBUSY", "copyfile", to)
    this.files.set(to, { data: src.data, locked: false })
  }
  async chmod(file: string, _mode?: number) {
    if (!this.files.has(file)) throw this.err("ENOENT", "chmod", file)
  }
  async rename(from: string, to: string) {
    this.calls.push(`rename ${path.basename(from)} -> ${path.basename(to)}`)
    const src = this.files.get(from)
    if (!src) throw this.err("ENOENT", "rename", from)
    if (to === this.failRenameTo && path.basename(from).startsWith(".praex-update"))
      throw this.err("EACCES", "rename", to)
    const fault = this.faults.find((f) => f.times > 0 && f.match(from, to))
    if (fault) {
      fault.times--
      throw this.err(fault.code, "rename", to)
    }
    if (this.files.get(to)?.locked) throw this.err("EPERM", "rename", to)
    this.files.delete(from)
    this.files.set(to, src)
  }
  async rm(file: string, opts: { force: boolean }) {
    const f = this.files.get(file)
    if (!f) {
      if (opts.force) return
      throw this.err("ENOENT", "unlink", file)
    }
    if (f.locked) throw this.err("EPERM", "unlink", file)
    this.files.delete(file)
  }
  async readdir(dir: string) {
    return [...this.files.keys()].filter((p) => path.posix.dirname(p) === dir).map((p) => path.posix.basename(p))
  }
  names(dir: string) {
    return [...this.files.keys()].filter((p) => path.posix.dirname(p) === slash(dir)).map((p) => path.posix.basename(p)).sort()
  }
}

const BIN = "/Users/me/AppData/Local/Praex/bin"
const EXE_PATH = `${BIN}/praex.exe`
const NEW = "/Temp/praex-update-1/praex.exe"

describe("praex self-update on Windows: assets and manifest", () => {
  test("win32-x64 installs the windows zip; the other platforms keep their tarballs", () => {
    expect(assetFor("win32", "x64")).toBe("praex-windows-x64.zip")
    expect(assetFor("linux", "x64")).toBe("praex-linux-x64.tar.gz")
    expect(assetFor("darwin", "arm64")).toBe("praex-darwin-arm64.tar.gz")
    expect(assetFor("darwin", "x64")).toBe("praex-darwin-x64.tar.gz")
    expect(assetFor("win32", "arm64")).toBeUndefined()
    expect(assetFor("linux", "arm64")).toBeUndefined()
    expect(assetFor("constructor", "")).toBeUndefined()
  })

  test("the manifest key is the archive name without prefix and extension", () => {
    expect(manifestKey("praex-windows-x64.zip")).toBe("windows-x64")
    expect(manifestKey("praex-linux-x64.tar.gz")).toBe("linux-x64")
    expect(manifestKey("praex-darwin-arm64.tar.gz")).toBe("darwin-arm64")
    expect(binaryName("win32")).toBe("praex.exe")
    expect(binaryName("linux")).toBe("praex")
    expect(binaryName("darwin")).toBe("praex")
  })

  const linuxSum = "a".repeat(64)
  const winSum = "B".repeat(64)
  const manifest = {
    version: "v0.1.80",
    sha256: linuxSum,
    platforms: {
      "linux-x64": { asset: "praex-linux-x64.tar.gz", sha256: linuxSum },
      "windows-x64": { asset: "praex-windows-x64.zip", sha256: winSum },
    },
  }

  test("Windows reads its own entry from latest.json", () => {
    expect(parseManifest(manifest, "win32", "x64")).toEqual({
      version: "0.1.80",
      sha256: "b".repeat(64),
      asset: "praex-windows-x64.zip",
    })
    expect(parseManifest(manifest, "linux", "x64")?.asset).toBe("praex-linux-x64.tar.gz")
  })

  test("Windows never falls back to the legacy top-level checksum, which is the linux one", () => {
    expect(parseManifest({ version: "0.1.80", sha256: linuxSum }, "win32", "x64")).toBeUndefined()
    expect(parseManifest({ version: "0.1.80", sha256: linuxSum, platforms: {} }, "win32", "x64")).toBeUndefined()
    // linux still reads a manifest from before multi-platform releases
    expect(parseManifest({ version: "0.1.5", sha256: linuxSum }, "linux", "x64")?.sha256).toBe(linuxSum)
  })

  test("an entry that names a different file is refused", () => {
    const bad = { version: "0.1.80", platforms: { "windows-x64": { asset: "praex-linux-x64.tar.gz", sha256: winSum } } }
    expect(parseManifest(bad, "win32", "x64")).toBeUndefined()
    expect(parseManifest({ version: 1 }, "win32", "x64")).toBeUndefined()
    expect(parseManifest(null, "win32", "x64")).toBeUndefined()
  })
})

describe("praex self-update on Windows: zip extraction", () => {
  test("a deflated praex.exe comes out byte for byte", () => {
    const zip = makeZip([{ name: "praex.exe", data: EXE }])
    expect(zip.length).toBeLessThan(EXE.length / 10)
    expect(Buffer.from(extractZipEntry(zip, "praex.exe")).equals(Buffer.from(EXE))).toBe(true)
  })

  test("a stored entry, other files around it and an archive comment", () => {
    const zip = makeZip(
      [
        { name: "README.txt", data: new TextEncoder().encode("hello") },
        { name: "praex.exe", data: EXE, method: 0 },
        { name: "sub/praex.exe", data: new TextEncoder().encode("not this one") },
      ],
      "built by release.sh",
    )
    expect(Buffer.from(extractZipEntry(zip, "praex.exe")).equals(Buffer.from(EXE))).toBe(true)
    expect(new TextDecoder().decode(extractZipEntry(zip, "README.txt"))).toBe("hello")
  })

  test("a missing entry, a damaged entry and a file that is not a zip all fail", () => {
    const zip = makeZip([{ name: "opencode.exe", data: EXE }])
    expect(() => extractZipEntry(zip, "praex.exe")).toThrow("has no praex.exe")

    const stored = makeZip([{ name: "praex.exe", data: EXE, method: 0 }])
    stored[30 + "praex.exe".length + 1000] ^= 0xff // one flipped byte inside the stored exe
    expect(() => extractZipEntry(stored, "praex.exe")).toThrow("damaged")

    expect(() => extractZipEntry(new TextEncoder().encode("MZ not a zip at all, just bytes"), "praex.exe")).toThrow(
      "not a zip file",
    )
    expect(() => extractZipEntry(zip.subarray(0, zip.length - 30), "praex.exe")).toThrow()
  })

  for (const tool of [
    { name: "zip (Info-ZIP)", cmd: (zip: string, dir: string) => ["zip", "-q", "-j", "-9", zip, path.join(dir, "praex.exe")] },
    {
      name: "python zipfile (what release.sh uses)",
      cmd: (zip: string, dir: string) => [
        "python3",
        "-I",
        "-c",
        "import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED, compresslevel=9); z.write(sys.argv[2], 'praex.exe'); z.close()",
        zip,
        path.join(dir, "praex.exe"),
      ],
    },
  ]) {
    test.skipIf(!Bun.which(tool.cmd("", "")[0]))(`reads an archive written by ${tool.name}`, async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "praex-zip-"))
      try {
        await fs.writeFile(path.join(dir, "praex.exe"), EXE)
        const zip = path.join(dir, "praex-windows-x64.zip")
        const r = Bun.spawnSync(tool.cmd(zip, dir))
        expect(r.exitCode).toBe(0)
        const bytes = new Uint8Array(await fs.readFile(zip))
        expect(Buffer.from(extractZipEntry(bytes, "praex.exe")).equals(Buffer.from(EXE))).toBe(true)

        // and the whole unpack step the updater runs on Windows
        const out = await fs.mkdtemp(path.join(os.tmpdir(), "praex-unpack-"))
        const binary = await unpack(bytes, "praex-windows-x64.zip", out, "win32")
        expect(path.basename(binary)).toBe("praex.exe")
        expect(Buffer.from(await fs.readFile(binary)).equals(Buffer.from(EXE))).toBe(true)
        await fs.rm(out, { recursive: true, force: true })
      } finally {
        await fs.rm(dir, { recursive: true, force: true })
      }
    })
  }
})

describe("praex self-update on Windows: replacing the running exe", () => {
  test("the fake file system enforces the rule: a running exe cannot be overwritten or deleted", async () => {
    const io = new WindowsFs({ [EXE_PATH]: "v1", [NEW]: "v2" }, [EXE_PATH])
    await expect(io.rename(NEW, EXE_PATH)).rejects.toMatchObject({ code: "EPERM" })
    await expect(io.rm(EXE_PATH, { force: true })).rejects.toMatchObject({ code: "EPERM" })
    await expect(io.copyFile(NEW, EXE_PATH)).rejects.toMatchObject({ code: "EBUSY" })
  })

  test("the posix swap fails on Windows rules; the Windows swap moves the running exe aside and installs", async () => {
    const posix = new WindowsFs({ [EXE_PATH]: "v1", [NEW]: "v2" }, [EXE_PATH])
    await expect(swapInto(NEW, EXE_PATH, { platform: "linux", fs: posix })).rejects.toMatchObject({ code: "EPERM" })
    expect(posix.files.get(EXE_PATH)?.data).toBe("v1")

    const io = new WindowsFs({ [EXE_PATH]: "v1", [NEW]: "v2" }, [EXE_PATH])
    await swapInto(NEW, EXE_PATH, { platform: "win32", fs: io })
    expect(io.files.get(EXE_PATH)).toEqual({ data: "v2", locked: false })
    const names = io.names(BIN)
    const old = names.filter((n) => n.endsWith(".old"))
    expect(old).toHaveLength(1)
    expect(old[0]).toMatch(/^praex\.exe\.\d+-[0-9a-f]{8}\.old$/)
    // the running program now lives under the .old name and was never deleted
    expect(io.files.get(`${BIN}/${old[0]}`)).toEqual({ data: "v1", locked: true })
    // nothing staged is left behind
    expect(names.filter((n) => n.startsWith(".praex-update"))).toEqual([])
    expect(names).toEqual(["praex.exe", old[0]].sort())
  })

  test("two updates in a row each leave their own .old and the newest build wins", async () => {
    const io = new WindowsFs({ [EXE_PATH]: "v1", [NEW]: "v2", "/Temp/v3/praex.exe": "v3" }, [EXE_PATH])
    await swapInto(NEW, EXE_PATH, { platform: "win32", fs: io })
    await swapInto("/Temp/v3/praex.exe", EXE_PATH, { platform: "win32", fs: io })
    expect(io.files.get(EXE_PATH)?.data).toBe("v3")
    expect(io.names(BIN).filter((n) => n.endsWith(".old"))).toHaveLength(2)
  })

  test("when the new exe cannot be moved in, it is tried 10 times, then the old one goes back and nothing is left over", async () => {
    const io = new WindowsFs({ [EXE_PATH]: "v1", [NEW]: "v2" }, [EXE_PATH])
    io.failRenameTo = EXE_PATH
    await expect(swapInto(NEW, EXE_PATH, { platform: "win32", fs: io, retryDelayMs: 0 })).rejects.toMatchObject({
      code: "EACCES",
    })
    expect(io.calls.filter((c) => c.startsWith("rename .praex-update")).length).toBe(10)
    expect(io.files.get(EXE_PATH)).toEqual({ data: "v1", locked: true })
    expect(io.names(BIN)).toEqual(["praex.exe"])
  })

  test("a scanner holding the files for a moment: each move is retried and the update goes through", async () => {
    const io = new WindowsFs({ [EXE_PATH]: "v1", [NEW]: "v2" }, [EXE_PATH])
    io.faults.push(
      { match: (from) => from === EXE_PATH, code: "EBUSY", times: 2 },
      { match: (from, to) => to === EXE_PATH, code: "EPERM", times: 3 },
    )
    const started = Date.now()
    await swapInto(NEW, EXE_PATH, { platform: "win32", fs: io, retryDelayMs: 5 })
    expect(Date.now() - started).toBeGreaterThanOrEqual(20)
    expect(io.files.get(EXE_PATH)).toEqual({ data: "v2", locked: false })
    // 2 busy + 1 good for moving the old one aside, 3 busy + 1 good for moving the new one in
    expect(io.calls.filter((c) => c.startsWith("rename praex.exe -> ") && c.endsWith(".old")).length).toBe(3)
    expect(io.calls.filter((c) => c.startsWith("rename .praex-update")).length).toBe(4)
  })

  test("when the new exe cannot be moved in and the old one cannot go back, the error says where it is", async () => {
    const io = new WindowsFs({ [EXE_PATH]: "v1", [NEW]: "v2" }, [EXE_PATH])
    io.failRenameTo = EXE_PATH
    io.faults.push({ match: (from, to) => from.endsWith(".old") && to === EXE_PATH, code: "EACCES", times: Infinity })
    const err = await swapInto(NEW, EXE_PATH, { platform: "win32", fs: io, retryDelayMs: 0 }).then(
      () => undefined,
      (e: Error) => e,
    )
    expect(err?.message).toMatch(
      /^the new praex\.exe could not be moved in \(EACCES: rename '.*praex\.exe'\), and the previous one could not be moved back\. It is at .*\/praex\.exe\.\d+-[0-9a-f]{8}\.old: rename it to praex\.exe\.$/,
    )
    const old = io.names(BIN).filter((n) => n.endsWith(".old"))
    expect(old).toHaveLength(1)
    expect(err?.message).toContain(`${BIN}/${old[0]}`)
    // nothing was lost: the previous build is intact under that name, and the move back was tried 10 times
    expect(io.files.get(`${BIN}/${old[0]}`)).toEqual({ data: "v1", locked: true })
    expect(io.calls.filter((c) => c === `rename ${old[0]} -> praex.exe`).length).toBe(10)
    expect(io.files.has(EXE_PATH)).toBe(false)
  })

  test("strandedToast: a swap that left no praex.exe in place gives an error toast naming the .old file, also once wrapped; other failures give none", async () => {
    const io = new WindowsFs({ [EXE_PATH]: "v1", [NEW]: "v2" }, [EXE_PATH])
    io.failRenameTo = EXE_PATH
    io.faults.push({ match: (from, to) => from.endsWith(".old") && to === EXE_PATH, code: "EACCES", times: Infinity })
    const stranded = await swapInto(NEW, EXE_PATH, { platform: "win32", fs: io, retryDelayMs: 0 }).then(
      () => undefined,
      (e: Error) => e,
    )
    const old = io.names(BIN).find((n) => n.endsWith(".old"))!
    // as the background update gets it: wrapped by Installation.upgrade, then rejected by the runtime
    const wrapped = await Effect.runPromise(
      Effect.tryPromise({
        try: () => Promise.reject(stranded),
        catch: (e) => new UpgradeFailedError({ stderr: errorMessage(e) }),
      }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    )
    for (const err of [stranded, wrapped]) {
      const toast = strandedToast(err)
      expect(toast).toMatchObject({ title: "Update could not finish", variant: "error", duration: 120_000 })
      expect(toast?.message).toStartWith("The new praex.exe could not be moved in (EACCES")
      expect(toast?.message).toEndWith(`It is at ${BIN}/${old}: rename it to praex.exe.`)
    }

    // the new exe could not be moved in but the old one went back: praex still starts, so no toast
    const io2 = new WindowsFs({ [EXE_PATH]: "v1", [NEW]: "v2" }, [EXE_PATH])
    io2.failRenameTo = EXE_PATH
    const undone = await swapInto(NEW, EXE_PATH, { platform: "win32", fs: io2, retryDelayMs: 0 }).then(
      () => undefined,
      (e: Error) => e,
    )
    expect(undone).toBeInstanceOf(Error)
    expect(io2.files.get(EXE_PATH)).toEqual({ data: "v1", locked: true })
    expect(strandedToast(undone)).toBeUndefined()
    expect(strandedToast(new UpgradeFailedError({ stderr: "download failed (HTTP 503)" }))).toBeUndefined()
    expect(strandedToast(undefined)).toBeUndefined()
  })

  test("a background update that left no praex.exe in place sends that toast to the terminal UI; other failures send nothing", async () => {
    const io = new WindowsFs({ [EXE_PATH]: "v1", [NEW]: "v2" }, [EXE_PATH])
    io.failRenameTo = EXE_PATH
    io.faults.push({ match: (from, to) => from.endsWith(".old") && to === EXE_PATH, code: "EACCES", times: Infinity })
    const stranded = await swapInto(NEW, EXE_PATH, { platform: "win32", fs: io, retryDelayMs: 0 }).then(
      () => undefined,
      (e: Error) => e,
    )
    const old = io.names(BIN).find((n) => n.endsWith(".old"))!
    const sent: { directory?: string; payload: { type: string; properties: unknown } }[] = []
    const listen = (event: (typeof sent)[number]) => sent.push(event)
    GlobalBus.on("event", listen)
    try {
      reportFailure(new UpgradeFailedError({ stderr: "download failed (HTTP 503)" }))
      reportFailure(new Error("checksum mismatch"))
      expect(sent).toEqual([])

      reportFailure(new UpgradeFailedError({ stderr: errorMessage(stranded) }))
      expect(sent).toHaveLength(1)
      expect(sent[0].directory).toBe("global")
      expect(sent[0].payload.type).toBe("tui.toast.show")
      // what the terminal UI decodes it with
      const props = Schema.decodeUnknownSync(TuiEvent.ToastShow.data)(sent[0].payload.properties)
      expect(props).toMatchObject({ title: "Update could not finish", variant: "error", duration: 120_000 })
      expect(props.message).toEndWith(`It is at ${BIN}/${old}: rename it to praex.exe.`)
    } finally {
      GlobalBus.off("event", listen)
    }
  })

  test("a missing file is not retried", async () => {
    const io = new WindowsFs({ [EXE_PATH]: "v1" }, [EXE_PATH])
    await expect(replaceRunning("/Temp/gone/.praex-update-x", EXE_PATH, io, 0)).rejects.toMatchObject({ code: "ENOENT" })
    expect(io.calls.filter((c) => c.startsWith("rename .praex-update")).length).toBe(1)
    expect(io.files.get(EXE_PATH)).toEqual({ data: "v1", locked: true })
  })

  test("a first install (no praex.exe yet) needs no .old", async () => {
    const io = new WindowsFs({ [NEW]: "v2" })
    expect(await replaceRunning(NEW, EXE_PATH, io)).toBeUndefined()
    expect(io.files.get(EXE_PATH)?.data).toBe("v2")
    expect(io.names(BIN)).toEqual(["praex.exe"])
  })

  test("a failure other than a missing exe stops before anything moves (after 10 tries)", async () => {
    const io = new WindowsFs({ [EXE_PATH]: "v1", [NEW]: "v2" })
    let tries = 0
    io.rename = async (from) => {
      tries++
      throw Object.assign(new Error("EACCES"), { code: "EACCES", from })
    }
    await expect(replaceRunning(NEW, EXE_PATH, io, 0)).rejects.toMatchObject({ code: "EACCES" })
    expect(tries).toBe(10)
    expect(io.files.get(EXE_PATH)?.data).toBe("v1")
    expect(io.files.get(NEW)?.data).toBe("v2")
  })

  test("the next start removes .old copies that nothing runs from and keeps the one still running", async () => {
    const io = new WindowsFs(
      {
        [EXE_PATH]: "v3",
        [`${BIN}/praex.exe.100-aaaaaaaa.old`]: "v1",
        [`${BIN}/praex.exe.200-bbbbbbbb.old`]: "v2",
        [`${BIN}/PRAEX.EXE.300-cccccccc.OLD`]: "v0",
        // install.ps1's form: 8 hex, no pid
        [`${BIN}/praex.exe.0f1e2d3c.old`]: "v-1",
        [`${BIN}/notes.old`]: "not ours",
        [`${BIN}/praex.exe.config`]: "not ours",
        [`${BIN}/.praex-update-1-abc`]: "another update in flight",
        // backups a user made by hand are never touched
        [`${BIN}/praex.exe.old`]: "user backup",
        [`${BIN}/praex.exe.backup.old`]: "user backup",
        [`${BIN}/praex.exe.mine-aaaaaaaa.old`]: "user backup",
        [`${BIN}/praex.exe.1-zzzzzzzz.old`]: "user backup",
      },
      [`${BIN}/praex.exe.200-bbbbbbbb.old`],
    )
    expect(await cleanupOldBinaries(EXE_PATH, { platform: "win32", fs: io })).toBe(3)
    expect(io.names(BIN)).toEqual(
      [
        ".praex-update-1-abc",
        "notes.old",
        "praex.exe",
        "praex.exe.1-zzzzzzzz.old",
        "praex.exe.200-bbbbbbbb.old",
        "praex.exe.backup.old",
        "praex.exe.config",
        "praex.exe.mine-aaaaaaaa.old",
        "praex.exe.old",
      ].sort(),
    )
    // off Windows it does nothing at all
    const linux = new WindowsFs({ [EXE_PATH]: "v3", [`${BIN}/praex.exe.1-aaaaaaaa.old`]: "v1" })
    expect(await cleanupOldBinaries(EXE_PATH, { platform: "linux", fs: linux })).toBe(0)
    expect(linux.names(BIN)).toHaveLength(2)
    // an unreadable folder is not an error
    const broken = new WindowsFs({})
    broken.readdir = async () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" })
    }
    expect(await cleanupOldBinaries(EXE_PATH, { platform: "win32", fs: broken })).toBe(0)
  })

  test("only the generated .old names count as ours", () => {
    for (const ours of ["praex.exe.1234-deadbeef.old", "praex.exe.deadbeef.old", "PRAEX.EXE.1-ABCDEF01.OLD"])
      expect([ours, isGeneratedOld(ours)]).toEqual([ours, true])
    for (const theirs of ["praex.exe.old", "praex.exe.backup.old", "praex.exe.deadbee.old", "praex.exe.deadbeef0.old", "praex.exe.-deadbeef.old", "xpraex.exe.deadbeef.old", "praex.exe.deadbeef.old.txt"])
      expect([theirs, isGeneratedOld(theirs)]).toEqual([theirs, false])
    // the exe name is taken literally, not as a pattern
    expect(isGeneratedOld("praexXexe.deadbeef.old")).toBe(false)
  })

  test("the Windows swap and cleanup on a real disk", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "praex-winswap-"))
    try {
      const dest = path.join(dir, "praex.exe")
      const src = path.join(dir, "new.exe")
      await fs.writeFile(dest, "v1")
      await fs.writeFile(src, "v2")
      await swapInto(src, dest, { platform: "win32" })
      expect(await fs.readFile(dest, "utf8")).toBe("v2")
      const old = (await fs.readdir(dir)).filter((n) => n.endsWith(".old"))
      expect(old).toHaveLength(1)
      expect(await fs.readFile(path.join(dir, old[0]), "utf8")).toBe("v1")
      expect(await cleanupOldBinaries(dest, { platform: "win32" })).toBe(1)
      expect((await fs.readdir(dir)).sort()).toEqual(["new.exe", "praex.exe"])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
