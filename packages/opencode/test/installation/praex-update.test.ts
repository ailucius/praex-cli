import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { checkDigest, swapInto } from "../../src/installation/praex-update"
import * as update from "../../src/installation/praex-update"

describe("praex self-update", () => {
  test("parallel updates each stage their own file; the result is a complete binary and nothing is left over", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "praex-swap-"))
    const dest = path.join(dir, "praex")
    await fs.writeFile(dest, "old")
    const sources = await Promise.all(
      Array.from({ length: 8 }, async (_, i) => {
        const file = path.join(dir, `src-${i}`)
        await fs.writeFile(file, `build-${i}-`.repeat(200_000))
        return file
      }),
    )
    await Promise.all(sources.map((s) => swapInto(s, dest)))
    const final = await fs.readFile(dest, "utf8")
    expect(final).toMatch(/^(build-\d-)+$/)
    expect(final.length).toBe("build-0-".length * 200_000)
    // Windows has no exec bit (and its swap leaves one .old per update beside the exe)
    if (process.platform !== "win32") expect((await fs.stat(dest)).mode & 0o777).toBe(0o755)
    const left = (await fs.readdir(dir)).filter((f) => f.startsWith(".praex-update"))
    expect(left).toEqual([])
    // 8 copies of a 1.6 MB file at once: slow on a Windows runner's disk, so its own limit
  }, 30_000)

  test("a failed swap removes its staged file and leaves the old binary", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "praex-swap-"))
    const dest = path.join(dir, "praex")
    await fs.writeFile(dest, "old")
    await expect(swapInto(path.join(dir, "missing"), dest)).rejects.toThrow()
    expect(await fs.readFile(dest, "utf8")).toBe("old")
    expect((await fs.readdir(dir)).filter((f) => f.startsWith(".praex-update"))).toEqual([])
  })

  test("the digest check still refuses a tarball that does not match", () => {
    const bytes = new TextEncoder().encode("release")
    const good = createHash("sha256").update(bytes).digest("hex")
    expect(() => checkDigest(bytes, good)).not.toThrow()
    expect(() => checkDigest(bytes, good.toUpperCase())).not.toThrow()
    expect(() => checkDigest(bytes, "0".repeat(64))).toThrow("checksum mismatch")
  })
})

// 15 Dec: the update download asked for the whole archive in one request with a 5 minute limit, and the site cuts
// a request at about the same point. On a connection slower than about 2 Mbit/s the 73 MB archive never arrived and
// every retry started from zero (six downloads cut at the limit in one week of site logs).
describe("praex self-update: the download resumes", () => {
  type Step = { cutAfter?: number; ignoreRange?: boolean; status?: number }
  // A file server that honours Range. Each request follows the next step of the plan (the last step repeats):
  // cutAfter ends the body with a connection error after that many bytes of the part it was asked for.
  const server = (data: Uint8Array, plan: Step[] = [{}]) => {
    const ranges: Array<string | null> = []
    const fetchFn = async (_url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => {
      const step = plan[Math.min(ranges.length, plan.length - 1)]
      const range = init?.headers?.["range"] ?? init?.headers?.["Range"] ?? null
      ranges.push(range)
      if (step.status) return new Response("no", { status: step.status })
      const from = range && !step.ignoreRange ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0
      const part = data.subarray(from)
      const cut = step.cutAfter !== undefined && part.length > step.cutAfter
      let sent = false
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (!sent) {
            sent = true
            const chunk = part.subarray(0, cut ? step.cutAfter : part.length)
            if (chunk.length) return c.enqueue(chunk)
          }
          if (cut) c.error(new Error("connection cut"))
          else c.close()
        },
      })
      const headers: Record<string, string> = { "content-length": String(part.length) }
      if (from > 0) headers["content-range"] = `bytes ${from}-${data.length - 1}/${data.length}`
      return new Response(body, { status: from > 0 ? 206 : 200, headers })
    }
    return { fetchFn, ranges }
  }
  const file = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) % 251)

  test("a clean download is one request that names no range", async () => {
    const data = file(1000)
    const s = server(data)
    expect(await update.download("https://example.test/a.zip", { fetch: s.fetchFn })).toEqual(data)
    expect(s.ranges).toEqual([null])
  })

  test("a download that keeps getting cut continues from the byte it stopped at", async () => {
    const data = file(1000)
    const s = server(data, [{ cutAfter: 300 }])
    expect(await update.download("https://example.test/a.zip", { fetch: s.fetchFn })).toEqual(data)
    expect(s.ranges).toEqual([null, "bytes=300-", "bytes=600-", "bytes=900-"])
  })

  test("a server that answers a range request with the whole file is read from the start again", async () => {
    const data = file(1000)
    const s = server(data, [{ cutAfter: 300 }, { ignoreRange: true }])
    expect(await update.download("https://example.test/a.zip", { fetch: s.fetchFn })).toEqual(data)
    expect(s.ranges).toEqual([null, "bytes=300-"])
  })

  test("it gives up after three attempts in a row that bring no bytes", async () => {
    const s = server(file(1000), [{ cutAfter: 300 }, { cutAfter: 0 }])
    await expect(update.download("https://example.test/a.zip", { fetch: s.fetchFn })).rejects.toThrow(/download failed/)
    expect(s.ranges).toEqual([null, "bytes=300-", "bytes=300-", "bytes=300-"])
  })

  test("an HTTP error on the first request fails at once and says the status", async () => {
    const s = server(file(10), [{ status: 404 }])
    await expect(update.download("https://example.test/a.zip", { fetch: s.fetchFn })).rejects.toThrow(
      "download failed (HTTP 404)",
    )
    expect(s.ranges).toEqual([null])
  })

  test("a part that does not start where it was asked to is refused", async () => {
    const data = file(1000)
    const real = server(data, [{ cutAfter: 300 }])
    let n = 0
    // the second answer claims to start at byte 0 although byte 300 was asked for
    const lying = async (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => {
      if (n++ === 0) return real.fetchFn(url, init)
      return new Response(data.subarray(0, 700), { status: 206, headers: { "content-range": `bytes 0-699/1000` } })
    }
    await expect(update.download("https://example.test/a.zip", { fetch: lying })).rejects.toThrow(/download failed/)
  })
})
