import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { listMemories, upsertMemory } from "../../src/pulse/memory"
import { duplicateOf, indexForPrompt, INDEX_MAX_CHARS, INDEX_MAX_LINES, similarTo, tidyMemories } from "../../src/pulse/memory-tidy"

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-tidy-"))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const index = () => fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8")
const save = (slug: string, content: string, extra: { pinned?: boolean; updatedAt?: string } = {}) =>
  upsertMemory({ slug, title: slug.replaceAll("-", " "), content, ...extra }, { dir })

describe("memory tidying", () => {
  test("exact copies go to the archive with their text, the newest stays", () => {
    save("old-copy", "Deploys go out on  Tuesday", { updatedAt: "2026-01-01T00:00:00.000Z" })
    save("new-copy", "deploys go out on Tuesday.", { updatedAt: "2026-06-01T00:00:00.000Z" })
    save("other", "Deploys go out on Friday", { updatedAt: "2026-01-01T00:00:00.000Z" })
    expect(tidyMemories({ dir })).toEqual({ archived: [{ slug: "old-copy", keeps: "new-copy" }], indexed: [], dropped: ["old-copy"] })
    expect(listMemories({ dir }).map((item) => item.slug).toSorted()).toEqual(["new-copy", "other"])
    expect(fs.readFileSync(path.join(dir, "archive", "old-copy.md"), "utf8")).toContain("Deploys go out on  Tuesday")
    expect(index()).not.toContain("old-copy.md")
    // a second pass has nothing to do and leaves the file alone
    const before = fs.statSync(path.join(dir, "MEMORY.md")).mtimeMs
    expect(tidyMemories({ dir })).toEqual({ archived: [], indexed: [], dropped: [] })
    expect(fs.statSync(path.join(dir, "MEMORY.md")).mtimeMs).toBe(before)
  })

  test("a small difference is not a copy, in any script; a pinned memory never goes", () => {
    save("port-a", "The API runs on port 3000")
    save("port-b", "The API runs on port 3001")
    save("lang-a", "Uses C for firmware")
    save("lang-b", "Uses C++ for firmware")
    save("ja-a", "会議は火曜日です")
    save("ja-b", "会議は金曜日です")
    save("pin-a", "Ask before a deploy", { pinned: true })
    save("pin-b", "Ask before a deploy", { pinned: true })
    expect(tidyMemories({ dir }).archived).toEqual([])
    expect(listMemories({ dir })).toHaveLength(8)
  })

  test("an earlier archive file is not overwritten", () => {
    for (const round of ["one", "two"]) {
      save("keep", `fact ${round}`, { pinned: true })
      save("copy", `fact ${round}`)
      expect(tidyMemories({ dir }).archived).toEqual([{ slug: "copy", keeps: "keep" }])
    }
    expect(fs.readdirSync(path.join(dir, "archive")).toSorted()).toEqual(["copy-2.md", "copy.md"])
  })

  test("the index follows the files and keeps the user's own lines", () => {
    save("alive", "a fact")
    fs.writeFileSync(path.join(dir, "by-hand.md"), "Written by hand\n")
    fs.writeFileSync(path.join(dir, "gone-soft.md"), "---\nname: gone-soft\n---\n\n(forgotten)\n")
    fs.writeFileSync(
      path.join(dir, "MEMORY.md"),
      "# My notes\n\nA line of mine, see [the docs](https://example.com/a.md)\n- [alive](alive.md)\n- [alive again](alive.md)\n- [gone](gone.md)\n- [soft](gone-soft.md)\n",
    )
    expect(tidyMemories({ dir })).toEqual({ archived: [], indexed: ["by-hand"], dropped: ["gone", "gone-soft"] })
    expect(index()).toBe(
      "# My notes\n\nA line of mine, see [the docs](https://example.com/a.md)\n- [alive](alive.md)\n- [by-hand](by-hand.md)\n",
    )
  })

  test("an empty folder stays empty", () => {
    tidyMemories({ dir })
    expect(fs.readdirSync(dir)).toEqual([])
    expect(tidyMemories({ dir: path.join(dir, "missing") })).toEqual({ archived: [], indexed: [], dropped: [] })
  })

  test("finds what a new fact may replace, not everything about the user", () => {
    save("package-manager", "The user prefers npm for installing packages in web projects")
    save("deploy-day", "Deploys go out on Tuesday")
    save("tone", "The user prefers short answers")
    save("ja-meeting", "会議は火曜日です")
    const memories = listMemories({ dir })
    const find = (title: string, content: string) =>
      similarTo(memories, { slug: "new", title, content }).map((item) => item.slug)
    expect(find("Package manager", "The user prefers bun for installing packages in web projects")).toEqual(["package-manager"])
    expect(find("Deploy day", "Deploys go out on Friday now")).toEqual(["deploy-day"])
    expect(find("会議", "会議は金曜日です")).toEqual(["ja-meeting"])
    expect(find("Editor", "The user prefers vim")).toEqual([])
    expect(similarTo(memories, { slug: "tone", title: "tone", content: "The user prefers short answers" })).toEqual([])
    expect(duplicateOf(memories, "deploys go out on Tuesday.")?.slug).toBe("deploy-day")
    expect(duplicateOf(memories, "Deploys go out on Friday")).toBeUndefined()
  })

  test("a long index is cut at a whole line and says so; a normal one is untouched", () => {
    expect(indexForPrompt("# Memory\n- [a](a.md)\n")).toBe("# Memory\n- [a](a.md)")
    const long = indexForPrompt(Array.from({ length: 500 }, (_, i) => `- [m${i}](m${i}.md)`).join("\n"))
    expect(long.split("\n")).toHaveLength(INDEX_MAX_LINES + 1)
    expect(long).toEndWith('(300 more lines: call the memory tool with action "recall" to see all)')
    const wide = indexForPrompt(Array.from({ length: 50 }, (_, i) => `- ${i} ${"x".repeat(1000)}`).join("\n"))
    expect(wide.length).toBeLessThan(INDEX_MAX_CHARS + 100)
  })
})
