import { describe, expect, test } from "bun:test"
import { MAX_STASH_ENTRIES, parsePromptStash, type StashEntry } from "../../src/prompt/stash"

describe("prompt stash", () => {
  test("preserves normal and shell mode across JSONL round-trips", () => {
    const entries: StashEntry[] = [
      { input: "fix the build", parts: [], mode: "normal", timestamp: 1000 },
      { input: "git status -sb", parts: [], mode: "shell", timestamp: 2000 },
      { input: "legacy entry without mode", parts: [], timestamp: 3000 },
    ]
    const raw = entries.map((e) => JSON.stringify(e)).join("\n") + "\n"
    const parsed = parsePromptStash(raw)
    expect(parsed).toEqual(entries)
    expect(parsed[0]?.mode).toBe("normal")
    expect(parsed[1]?.mode).toBe("shell")
    expect(parsed[2]?.mode).toBeUndefined()
  })

  test("skips corrupted lines and caps at MAX_STASH_ENTRIES", () => {
    const lines = Array.from({ length: MAX_STASH_ENTRIES + 3 }, (_, i) =>
      JSON.stringify({ input: `cmd ${i}`, parts: [], mode: i % 2 === 0 ? "shell" : "normal", timestamp: i }),
    )
    lines.splice(2, 0, "not-valid-json")
    const parsed = parsePromptStash(lines.join("\n"))
    expect(parsed).toHaveLength(MAX_STASH_ENTRIES)
    expect(parsed[0]?.input).toBe("cmd 3")
    expect(parsed[parsed.length - 1]?.mode).toBe("shell")
  })
})
