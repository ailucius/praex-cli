import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  approvePendingMemory,
  dreamPendingMemories,
  forgetMemoriesBySource,
  forgetMemory,
  getMemory,
  listMemories,
  listPendingMemories,
  proposePendingMemory,
  rejectPendingMemory,
  setMemoryPinned,
  upsertMemory,
} from "../../src/pulse/memory"
import { PulseError } from "../../src/pulse/store"
import type { RunRecord } from "../../src/schedule/store"

const roots: string[] = []
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-memory-"))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function sampleRun(over: Partial<RunRecord> = {}): RunRecord {
  return {
    name: "nightly-tests",
    started: 1000,
    ended: 2000,
    result: "ok",
    exitCode: 0,
    sessionID: "ses_1",
    branch: null,
    filesChanged: 0,
    refused: 0,
    summary: "Always run bun test with PATH pointing to bun 1.4.5.",
    ...over,
  }
}

describe("memory CRUD, pinning, and forget", () => {
  test("creates, reads, updates idempotently in MEMORY.md, pins, unpins, and forgets", () => {
    const dir = tmp()

    const first = upsertMemory(
      { title: "Test Runner Preference", content: "Use Bun test runner for opencode.", source: "manual" },
      { dir },
    )
    expect(first.slug).toBe("test-runner-preference")
    expect(getMemory("test-runner-preference", { dir })?.content).toBe("Use Bun test runner for opencode.")

    // Update same slug: MEMORY.md must stay idempotent (single pointer line).
    upsertMemory(
      {
        slug: first.slug,
        title: "Test Runner Preference v2",
        content: "Always use Bun 1.4.5 for tests.",
        source: "manual",
        overwrite: true,
      },
      { dir },
    )
    const index = fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8")
    const occurrences = index.split("\n").filter((l) => l.includes("(test-runner-preference.md)"))
    expect(occurrences).toHaveLength(1)
    expect(occurrences[0]).toBe("- [Test Runner Preference v2](test-runner-preference.md)")

    // Add second memory and pin it so it sorts first.
    upsertMemory({ title: "Style Rule", content: "Never use em dashes in copy.", source: "learned" }, { dir })
    const pinned = setMemoryPinned("style-rule", true, { dir })
    expect(pinned.pinned).toBe(true)
    expect(listMemories({ dir })[0].slug).toBe("style-rule")

    const unpinned = setMemoryPinned("style-rule", false, { dir })
    expect(unpinned.pinned).toBe(false)

    expect(forgetMemory("style-rule", { dir })).toBe(true)
    expect(forgetMemory("style-rule", { dir })).toBe(false)
    expect(getMemory("style-rule", { dir })).toBeNull()
    expect(fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8")).not.toContain("(style-rule.md)")
  })

  test("forgetMemoriesBySource removes matching source and respects keepPinned", () => {
    const dir = tmp()
    upsertMemory({ title: "Dream One", content: "Recurring observation 1.", source: "dream", pinned: true }, { dir })
    upsertMemory({ title: "Dream Two", content: "Recurring observation 2.", source: "dream" }, { dir })
    upsertMemory({ title: "Manual Fact", content: "User timezone is CET.", source: "manual" }, { dir })

    const partial = forgetMemoriesBySource("dream", { dir, keepPinned: true })
    expect(partial).toEqual(["dream-two"])
    expect(getMemory("dream-one", { dir })).not.toBeNull()
    expect(getMemory("manual-fact", { dir })).not.toBeNull()

    const rest = forgetMemoriesBySource("dream", { dir })
    expect(rest).toEqual(["dream-one"])
    expect(listMemories({ dir }).map((m) => m.slug)).toEqual(["manual-fact"])
  })
})

describe("pending memory approval queue", () => {
  test("propose, approve, overwrite guard, and reject work safely", () => {
    const dir = tmp()

    const p1 = proposePendingMemory(
      {
        id: "prop-1",
        slug: "ci-quirk",
        title: "CI Quirk",
        content: "Integration tests require sqlite wal cleanup.",
        source: "dream",
        reason: "Observed across 3 runs",
        createdAt: 1000,
      },
      { dir },
    )
    expect(listPendingMemories({ dir })).toHaveLength(1)
    // Live memory untouched before approval.
    expect(listMemories({ dir })).toHaveLength(0)

    const live = approvePendingMemory(p1.id, { dir })
    expect(live.slug).toBe("ci-quirk")
    expect(live.source).toBe("dream")
    expect(listPendingMemories({ dir })).toHaveLength(0)
    expect(fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8")).toContain("- [CI Quirk](ci-quirk.md)")

    // Propose an update for the same slug: approve must NOT overwrite without explicit overwrite=true.
    const p2 = proposePendingMemory(
      {
        id: "prop-2",
        slug: "ci-quirk",
        title: "CI Quirk Updated",
        content: "Updated content.",
        source: "dream",
        createdAt: 2000,
      },
      { dir },
    )
    expect(() => approvePendingMemory(p2.id, { dir })).toThrow(PulseError)
    // Pending file must remain intact after refusal, and live content unchanged.
    expect(listPendingMemories({ dir })).toHaveLength(1)
    expect(getMemory("ci-quirk", { dir })?.content).toBe("Integration tests require sqlite wal cleanup.")

    // Explicit overwrite succeeds.
    const updated = approvePendingMemory(p2.id, { dir, overwrite: true })
    expect(updated.content).toBe("Updated content.")
    expect(listPendingMemories({ dir })).toHaveLength(0)

    // Reject removes pending proposal without touching live memories.
    const p3 = proposePendingMemory(
      { id: "prop-3", title: "Temp", content: "Discard this.", source: "dream", createdAt: 3000 },
      { dir },
    )
    expect(rejectPendingMemory(p3.id, { dir })).toBe(true)
    expect(rejectPendingMemory(p3.id, { dir })).toBe(false)
    expect(getMemory("temp", { dir })).toBeNull()
  })
})

describe("dreamPendingMemories", () => {
  test("queues recurring ok/no-changes observations in pending only, deduplicates, and filters secrets", () => {
    const dir = tmp()
    const runs: RunRecord[] = [
      sampleRun({
        name: "lint-watch",
        result: "ok",
        summary: "The backend package requires Bun 1.4.5 on PATH.\nBearer sk-secret1234567890abcdef123456 should never be stored.",
      }),
      sampleRun({
        name: "nightly-tests",
        result: "no-changes",
        summary: "The backend package requires Bun 1.4.5 on PATH.\nBearer sk-secret1234567890abcdef123456 should never be stored.",
      }),
      sampleRun({
        name: "broken-job",
        result: "failed",
        summary: "Transient network timeout during fetch.",
      }),
      sampleRun({
        name: "broken-job",
        result: "failed",
        summary: "Transient network timeout during fetch.",
      }),
    ]

    const firstPass = dreamPendingMemories(runs, { dir, now: () => 50_000 })
    expect(firstPass).toHaveLength(1)
    expect(firstPass[0].source).toBe("dream")
    expect(firstPass[0].content).toContain("Bun 1.4.5")
    // Never mutates live memories!
    expect(listMemories({ dir })).toHaveLength(0)
    expect(fs.existsSync(path.join(dir, "MEMORY.md"))).toBe(false)

    // Second pass deduplicates against existing pending entries.
    const secondPass = dreamPendingMemories(runs, { dir, now: () => 60_000 })
    expect(secondPass).toHaveLength(0)

    // After approving into live memory, a third pass also deduplicates against live memories.
    approvePendingMemory(firstPass[0].id, { dir })
    const thirdPass = dreamPendingMemories(runs, { dir, now: () => 70_000 })
    expect(thirdPass).toHaveLength(0)
  })
})
