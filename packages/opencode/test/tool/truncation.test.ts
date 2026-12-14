import { describe, test, expect } from "bun:test"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { NodeFileSystem } from "@effect/platform-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Effect, FileSystem, Layer } from "effect"
import { Truncate } from "@/tool/truncate"
import { Config } from "@/config/config"
import { Identifier } from "../../src/id/id"
import { Process } from "@/util/process"
import path from "path"
import { testEffect } from "../lib/effect"
import { writeFileStringScoped } from "../lib/filesystem"
import { TestConfig } from "../fixture/config"

const FIXTURES_DIR = path.join(import.meta.dir, "fixtures")
const ROOT = path.resolve(import.meta.dir, "..", "..")

const it = testEffect(Layer.mergeAll(Truncate.defaultLayer, NodeFileSystem.layer, FSUtil.defaultLayer))

const configuredLayer = (cfg: ConfigV1.Info) =>
  Layer.mergeAll(
    Truncate.defaultLayer,
    NodeFileSystem.layer,
    FSUtil.defaultLayer,
    TestConfig.layer({ get: () => Effect.succeed(cfg) }),
  )
const configuredIt = (cfg: ConfigV1.Info) => testEffect(configuredLayer(cfg))

describe("Truncate", () => {
  describe("output", () => {
    it.live("truncates large json file by bytes", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fsys = yield* FSUtil.Service
        const content = yield* fsys.readFileString(path.join(FIXTURES_DIR, "models-api.json"))
        const result = yield* svc.output(content)

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("truncated (full output: ")
        if (result.truncated) expect(result.outputPath).toBeDefined()
      }),
    )

    it.live("returns content unchanged when under limits", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const content = "line1\nline2\nline3"
        const result = yield* svc.output(content)

        expect(result.truncated).toBe(false)
        expect(result.content).toBe(content)
      }),
    )

    it.live("truncates by line count", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n")
        const result = yield* svc.output(lines, { maxLines: 10 })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("...90 lines truncated (full output: 100 lines, 689 bytes)...")
      }),
    )

    it.live("keeps the head (~40%) and the tail (~60%) by default with divider metadata", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n")
        const result = yield* svc.output(lines, { maxLines: 10 })

        expect(result.truncated).toBe(true)
        if (!result.truncated) throw new Error("expected truncated")
        for (const n of [0, 1, 2, 3, 94, 95, 96, 97, 98, 99]) expect(result.content).toContain(`line${n}`)
        expect(result.content).not.toContain("line4\n")
        expect(result.content).not.toContain("line50")
        const marker = "...90 lines truncated (full output: 100 lines, 689 bytes)..."
        expect(result.content).toContain(marker)
        expect(result.content).toContain(`Full output saved to: ${result.outputPath} (90 lines, `)
        expect(result.content).toContain("omitted)")
        const at = (text: string) => result.content.indexOf(text)
        expect(at("line3")).toBeLessThan(at(marker))
        expect(at(marker)).toBeLessThan(at(`Full output saved to: ${result.outputPath}`))
        expect(at(`Full output saved to: ${result.outputPath}`)).toBeLessThan(at("line94"))
        expect(at("line99")).toBeLessThan(at("The tool call succeeded but the output was truncated"))
      }),
    )

    it.live("one long line keeps its start (~40%) and its end (~60%)", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const result = yield* svc.output("H".repeat(500) + "T".repeat(500), { maxBytes: 100 })

        expect(result.truncated).toBe(true)
        if (!result.truncated) throw new Error("expected truncated")
        const marker = "...900 bytes truncated (full output: 1 line, 1000 bytes)..."
        expect(result.content).toContain(marker)
        expect(result.content.startsWith("H".repeat(40) + "\n\n")).toBe(true)
        const savedLine = `Full output saved to: ${result.outputPath} (900 bytes omitted)`
        expect(result.content).toContain(savedLine)
        const afterDivider = result.content.slice(result.content.indexOf(savedLine) + savedLine.length)
        expect(afterDivider.startsWith("\n\n" + "T".repeat(60) + "\n\nThe tool call succeeded")).toBe(true)
      }),
    )

    it.live("a cut never splits a character", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const result = yield* svc.output("é".repeat(600), { maxBytes: 101 })

        expect(result.truncated).toBe(true)
        expect(result.content).not.toContain("�")
        const kept = result.content.slice(0, result.content.indexOf("...")).trim()
        const savedEnd = result.content.indexOf("omitted)") + "omitted)".length
        const tail = result.content.slice(savedEnd, result.content.indexOf("The tool call")).trim()
        expect(kept.length).toBeGreaterThan(0)
        expect(tail.length).toBeGreaterThan(0)
        expect(kept).toBe("é".repeat(kept.length))
        expect(tail).toBe("é".repeat(tail.length))
      }),
    )

    it.live("the last line of a long failing log survives", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 5000 }, (_, i) => `step ${i} finished`)
        lines[3] = "warning: first problem"
        lines[4999] = "ERROR: build failed"
        const result = yield* svc.output(lines.join("\n"))

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("warning: first problem")
        expect(result.content).toContain("ERROR: build failed")
      }),
    )

    it.live("head and tail never repeat a line", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 11 }, (_, i) => `line${i}`)
        const result = yield* svc.output(lines.join("\n"), { maxLines: 10 })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("...1 line truncated (full output: 11 lines, ")
        const kept = result.content.split("\n").filter((l) => /^line\d+$/.test(l))
        expect(kept.length).toBe(10)
        expect(new Set(kept).size).toBe(10)
      }),
    )

    it.live("returns the text unchanged when the head and the tail keep every line", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        // 6 lines of 16 bytes and 5 newlines: 101 bytes, one over the limit. Half the budget keeps the first 3 lines,
        // the rest keeps the last 3, so the only byte left out would be the newline between them.
        const content = Array.from({ length: 6 }, (_, i) => String(i).repeat(16)).join("\n")
        expect(Buffer.byteLength(content)).toBe(101)

        const result = yield* svc.output(content, { maxBytes: 100 })
        expect(result.truncated).toBe(false)
        expect(result.content).toBe(content)
        expect("outputPath" in result).toBe(false)
        expect(Truncate.clip(content, Truncate.MAX_LINES, 100)).toMatchObject({ cut: false, head: content, tail: "" })

        const longer = yield* svc.output(content + "x", { maxBytes: 100 })
        expect(longer.truncated).toBe(true)
      }),
    )

    it.live("truncates by byte count", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const content = "a".repeat(1000)
        const result = yield* svc.output(content, { maxBytes: 100 })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("truncated (full output: 1 line, 1000 bytes)...")
      }),
    )

    it.live("preserves both head and tail when direction is head", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 20 }, (_, i) => `line${i}`)
        lines[0] = "BUILD START"
        lines[19] = "FAIL src/app.test.ts: expected 200, got 500"
        const result = yield* svc.output(lines.join("\n"), { maxLines: 5, direction: "head" })

        expect(result.truncated).toBe(true)
        if (!result.truncated) throw new Error("expected truncated")
        expect(result.content).toContain("...15 lines truncated (full output: 20 lines, ")
        expect(result.content).toContain("BUILD START")
        expect(result.content).toContain("line1")
        expect(result.content).toContain("line17")
        expect(result.content).toContain("line18")
        expect(result.content).toContain("FAIL src/app.test.ts: expected 200, got 500")
        expect(result.content).not.toContain("line10")
        expect(result.content).toContain(`Full output saved to: ${result.outputPath}`)
      }),
    )

    it.live("truncates from head only when direction is head-only", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 10 }, (_, i) => `line${i}`).join("\n")
        const result = yield* svc.output(lines, { maxLines: 3, direction: "head-only" })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("...7 lines truncated (full output: 10 lines, ")
        expect(result.content).toContain("line0")
        expect(result.content).toContain("line1")
        expect(result.content).toContain("line2")
        expect(result.content).not.toContain("line9")
      }),
    )

    it.live("truncates from tail when direction is tail", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 10 }, (_, i) => `line${i}`).join("\n")
        const result = yield* svc.output(lines, { maxLines: 3, direction: "tail" })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("...7 lines truncated (full output: 10 lines, ")
        expect(result.content).toContain("line7")
        expect(result.content).toContain("line8")
        expect(result.content).toContain("line9")
        expect(result.content).not.toContain("line0")
      }),
    )

    it.live("head-only and tail keep partial bytes for a single huge line instead of returning 0 bytes", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const singleLine = "H".repeat(500) + "T".repeat(500)

        const headRes = yield* svc.output(singleLine, { maxBytes: 100, direction: "head-only" })
        expect(headRes.truncated).toBe(true)
        expect(headRes.content.startsWith("H".repeat(100) + "\n\n")).toBe(true)
        expect(headRes.content).toContain("...900 bytes truncated (full output: 1 line, 1000 bytes)...")

        const tailRes = yield* svc.output(singleLine, { maxBytes: 100, direction: "tail" })
        expect(tailRes.truncated).toBe(true)
        expect(tailRes.content.endsWith("\n\n" + "T".repeat(100))).toBe(true)
        expect(tailRes.content).toContain("...900 bytes truncated (full output: 1 line, 1000 bytes)...")
      }),
    )

    test("uses default MAX_LINES and MAX_BYTES", () => {
      expect(Truncate.MAX_LINES).toBe(2000)
      expect(Truncate.MAX_BYTES).toBe(50 * 1024)
    })

    it.live("limits() falls back to MAX_LINES/MAX_BYTES when Config is not provided", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const resolved = yield* svc.limits()
        expect(resolved.maxLines).toBe(Truncate.MAX_LINES)
        expect(resolved.maxBytes).toBe(Truncate.MAX_BYTES)
      }),
    )

    describe("with tool_output config", () => {
      const limitsIt = configuredIt({ tool_output: { max_lines: 123, max_bytes: 456 } })
      limitsIt.live("limits() reflects config overrides", () =>
        Effect.gen(function* () {
          const resolved = yield* (yield* Truncate.Service).limits()
          expect(resolved.maxLines).toBe(123)
          expect(resolved.maxBytes).toBe(456)
        }),
      )

      // Huge byte budget isolates line truncation. 100 lines against max_lines: 10
      // proves the configured line limit is what `output()` enforces.
      const lineIt = configuredIt({ tool_output: { max_lines: 10, max_bytes: 1024 * 1024 } })
      lineIt.live("output() truncates to configured max_lines", () =>
        Effect.gen(function* () {
          const content = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n")
          const result = yield* (yield* Truncate.Service).output(content)
          expect(result.truncated).toBe(true)
          expect(result.content).toContain("...90 lines truncated (full output: 100 lines, ")
        }),
      )

      // Huge line budget isolates byte truncation.
      const byteIt = configuredIt({ tool_output: { max_lines: 1_000_000, max_bytes: 100 } })
      byteIt.live("output() truncates to configured max_bytes", () =>
        Effect.gen(function* () {
          const content = "a".repeat(1000)
          const result = yield* (yield* Truncate.Service).output(content)
          expect(result.truncated).toBe(true)
          expect(result.content).toContain("bytes truncated (full output: 1 line, 1000 bytes)...")
        }),
      )

      const overrideIt = configuredIt({ tool_output: { max_lines: 10, max_bytes: 100 } })
      overrideIt.live("per-call options still override config", () =>
        Effect.gen(function* () {
          const content = Array.from({ length: 50 }, (_, i) => `line${i}`).join("\n")
          const result = yield* (yield* Truncate.Service).output(content, {
            maxLines: 1000,
            maxBytes: 1024 * 1024,
          })
          expect(result.truncated).toBe(false)
        }),
      )
    })

    it.live("large single-line file truncates with byte message", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fsys = yield* FSUtil.Service
        const content = yield* fsys.readFileString(path.join(FIXTURES_DIR, "models-api.json"))
        const result = yield* svc.output(content)

        expect(result.truncated).toBe(true)
        expect(result.content).toMatch(/bytes truncated \(full output: \d+ lines, \d+\.\d (KB|MB)\)\.\.\./)
        expect(Buffer.byteLength(content, "utf-8")).toBeGreaterThan(Truncate.MAX_BYTES)
      }),
    )

    it.live("writes full output to file when truncated", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n")
        const result = yield* svc.output(lines, { maxLines: 10 })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("The tool call succeeded but the output was truncated")
        expect(result.content).toContain("Grep")
        if (!result.truncated) throw new Error("expected truncated")
        expect(result.outputPath).toBeDefined()
        expect(result.outputPath).toContain("tool_")

        const fsys = yield* FSUtil.Service
        const written = yield* fsys.readFileString(result.outputPath!)
        expect(written).toBe(lines)
      }),
    )

    it.live("suggests Task tool when agent has task permission", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n")
        const agent = { permission: [{ permission: "task", pattern: "*", action: "allow" as const }] }
        const result = yield* svc.output(lines, { maxLines: 10 }, agent as any)

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("Grep")
        expect(result.content).toContain("Task tool")
      }),
    )

    it.live("omits Task tool hint when agent lacks task permission", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n")
        const agent = { permission: [{ permission: "task", pattern: "*", action: "deny" as const }] }
        const result = yield* svc.output(lines, { maxLines: 10 }, agent as any)

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("Grep")
        expect(result.content).not.toContain("Task tool")
      }),
    )

    it.live("does not write file when not truncated", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const content = "short content"
        const result = yield* svc.output(content)

        expect(result.truncated).toBe(false)
        if (result.truncated) throw new Error("expected not truncated")
        expect("outputPath" in result).toBe(false)
      }),
    )

    test("loads truncate effect in a fresh process", async () => {
      const out = await Process.run([process.execPath, "run", path.join(ROOT, "src", "tool", "truncate.ts")], {
        cwd: ROOT,
      })

      expect(out.code).toBe(0)
    }, 20000)
  })

  describe("collector", () => {
    test("keeps the first and the last line of 10 MB pushed in chunks", () => {
      const line = "x".repeat(63) + "\n"
      const chunkSize = 64 * 1024
      const total = 10 * 1024 * 1024
      const c = Truncate.collector(Truncate.MAX_LINES, Truncate.MAX_BYTES)
      let pushed = 0
      let newlines = 0
      for (let at = 0; at < total; at += chunkSize) {
        let chunk = line.repeat(chunkSize / line.length)
        if (at === 0) chunk = "FIRST LINE\n" + chunk
        if (at + chunkSize >= total) chunk += "LAST LINE"
        pushed += Buffer.byteLength(chunk)
        newlines += chunk.split("\n").length - 1
        c.push(chunk)
      }
      const out = c.done()

      expect(out.cut).toBe(true)
      expect(out.head).toContain("FIRST LINE")
      expect(out.tail).toContain("LAST LINE")
      expect(out.tail.endsWith("LAST LINE")).toBe(true)
      expect(out.bytes).toBe(pushed)
      expect(out.head.length + out.tail.length).toBeLessThanOrEqual(Truncate.MAX_BYTES)
      expect(out.removed).toBeGreaterThan(0)
      expect(out.lines).toBe(newlines + 1)
    })

    test("one big chunk stays bounded and keeps both ends (~40% head, ~60% tail)", () => {
      const c = Truncate.collector(2000, 1000)
      c.push("A".repeat(5_000_000) + "\n" + "B".repeat(5_000_000))
      const out = c.done()
      expect(out.head).toBe("A".repeat(400))
      expect(out.tail).toBe("B".repeat(600))
      expect(out.bytes).toBe(10_000_001)
      expect(out.lines).toBe(2)
      expect(out.removedBytes).toBe(9_999_001)
    })

    test("a split character across chunks is kept whole", () => {
      const c = Truncate.collector(10, 100)
      for (let i = 0; i < 300; i++) c.push("é")
      const out = c.done()
      expect(out.head + out.tail).not.toContain("�")
    })

    test("the head stays a true start when a piece stops short at a character", () => {
      const pieces = ["a😀", "bcd", "e".repeat(20)]
      const c = Truncate.collector(10, 4)
      for (const piece of pieces) c.push(piece)
      const out = c.done()
      const text = pieces.join("")
      expect(out.cut).toBe(true)
      expect(text.startsWith(out.head)).toBe(true)
      expect(text.endsWith(out.tail)).toBe(true)
    })

    test("random pieces of mixed-width text keep a true start and a true end", () => {
      // Seeded (mulberry32) so every run checks the same cases.
      let seed = 1206
      const random = (n: number) => {
        seed = (seed + 0x6d2b79f5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
      }
      // 1, 1, 2, 3 and 4 bytes in UTF-8. Pieces are cut between characters, as decoded stream text is.
      const chars = ["a", "\n", "é", "€", "😀"]
      const bad: string[] = []
      let cut = 0
      for (let round = 0; round < 400; round++) {
        const maxLines = 1 + random(8)
        const maxBytes = 1 + random(24)
        const all = Array.from({ length: random(120) }, () => chars[random(chars.length)])
        const pieces: string[] = []
        for (let at = 0; at < all.length; ) {
          const n = 1 + random(12)
          pieces.push(all.slice(at, at + n).join(""))
          at += n
        }
        const text = pieces.join("")
        const c = Truncate.collector(maxLines, maxBytes)
        for (const piece of pieces) c.push(piece)
        const out = c.done()
        if (out.cut) cut++
        const problems = [
          !text.startsWith(out.head) && "head is not a start",
          !text.endsWith(out.tail) && "tail is not an end",
          (out.head + out.tail).includes("�") && "U+FFFD",
          !out.cut && out.head !== text && "not cut but not the whole text",
        ].filter(Boolean)
        if (problems.length) bad.push(`${round} ${problems.join(", ")}: ${JSON.stringify({ maxLines, maxBytes, pieces })}`)
      }
      expect(bad).toEqual([])
      expect(cut).toBeGreaterThan(200)
    })
  })

  describe("marker", () => {
    const base = { cut: true, head: "", tail: "", removed: 5, unit: "lines" as const }
    test("formats sizes", () => {
      expect(Truncate.marker({ ...base, lines: 7, bytes: 1023 })).toBe("...5 lines truncated (full output: 7 lines, 1023 bytes)...")
      expect(Truncate.marker({ ...base, lines: 1, bytes: 1024 })).toBe("...5 lines truncated (full output: 1 line, 1.0 KB)...")
      expect(Truncate.marker({ ...base, lines: 2, bytes: 1536 * 1024 })).toBe("...5 lines truncated (full output: 2 lines, 1.5 MB)...")
      expect(Truncate.marker({ ...base, removed: 1, unit: "bytes", lines: 2, bytes: 10 })).toBe(
        "...1 byte truncated (full output: 2 lines, 10 bytes)...",
      )
    })
  })

  describe("cleanup", () => {
    const DAY_MS = 24 * 60 * 60 * 1000

    it.live("deletes files older than 7 days and preserves recent files", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fs = yield* FileSystem.FileSystem

        yield* fs.makeDirectory(Truncate.DIR, { recursive: true })

        const old = path.join(Truncate.DIR, Identifier.create("tool", "ascending", Date.now() - 10 * DAY_MS))
        const recent = path.join(Truncate.DIR, Identifier.create("tool", "ascending", Date.now() - 3 * DAY_MS))

        yield* writeFileStringScoped(old, "old content")
        yield* writeFileStringScoped(recent, "recent content")
        yield* svc.cleanup()

        expect(yield* fs.exists(old)).toBe(false)
        expect(yield* fs.exists(recent)).toBe(true)
      }),
    )
  })
})
