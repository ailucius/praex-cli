import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  BranchBacktrackManager,
  buildDeadEndNote,
  captureWorkspaceSnapshot,
  formatDeadEndNote,
  isBranchBacktrackEnabled,
  listChangedFilesSince,
  restoreWorkspaceSnapshot,
  rewindContextMessages,
  type BacktrackMessage,
} from "../../src/session/branch-backtrack"

const tempDirs: string[] = []

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "praex-backtrack-test-"))
  tempDirs.push(dir)
  const git = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`)
    return r.stdout
  }
  git(["init", "-q"])
  git(["config", "user.email", "test@praex.ai"])
  git(["config", "user.name", "Praex Test"])
  fs.writeFileSync(path.join(dir, "app.py"), "def add(a, b):\n    return a - b\n")
  fs.writeFileSync(path.join(dir, "keep.txt"), "initial\n")
  git(["add", "app.py", "keep.txt"])
  git(["commit", "-q", "-m", "initial"])
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe("branch-backtrack (CoW workspace + context snapshot backtracking)", () => {
  test("env switch defaults to false and activates on PRAEX_BRANCH_BACKTRACK=1", () => {
    expect(isBranchBacktrackEnabled({})).toBe(false)
    expect(isBranchBacktrackEnabled({ PRAEX_BRANCH_BACKTRACK: "0" })).toBe(false)
    expect(isBranchBacktrackEnabled({ PRAEX_BRANCH_BACKTRACK: "1" })).toBe(true)
    expect(isBranchBacktrackEnabled({ PRAEX_BRANCH_BACKTRACK: "true" })).toBe(true)
  })

  test("captures snapshot without disturbing user staged index, rewinds edits, removes new files, and preserves pre-existing untracked WIP", () => {
    const repo = makeTempRepo()

    // Pre-existing user WIP: one staged change in keep.txt and one untracked notes file.
    fs.writeFileSync(path.join(repo, "keep.txt"), "staged user wip\n")
    spawnSync("git", ["add", "keep.txt"], { cwd: repo })
    fs.writeFileSync(path.join(repo, "user-notes.txt"), "do not delete me\n")

    const indexBefore = spawnSync("git", ["diff", "--cached", "--name-only"], { cwd: repo, encoding: "utf8" }).stdout
    const snap = captureWorkspaceSnapshot({ repoDir: repo, label: "before-fix", messageCursor: "m2" })

    // Real git index must remain untouched.
    const indexAfter = spawnSync("git", ["diff", "--cached", "--name-only"], { cwd: repo, encoding: "utf8" }).stdout
    expect(indexAfter).toBe(indexBefore)

    // Simulate failed agent branch: corrupts app.py and adds a scratch file.
    fs.writeFileSync(path.join(repo, "app.py"), "def add(a, b):\n    return a * b  # broken attempt\n")
    fs.writeFileSync(path.join(repo, "scratch_debug.py"), "print('oops')\n")

    expect(listChangedFilesSince(snap)).toEqual(["app.py", "scratch_debug.py"])

    const restored = restoreWorkspaceSnapshot(snap)
    expect(restored.revertedFiles).toEqual(["app.py"])
    expect(restored.removedFiles).toEqual(["scratch_debug.py"])
    expect(restored.preservedUntracked).toEqual(["user-notes.txt"])

    expect(fs.readFileSync(path.join(repo, "app.py"), "utf8")).toBe("def add(a, b):\n    return a - b\n")
    expect(fs.existsSync(path.join(repo, "scratch_debug.py"))).toBe(false)
    expect(fs.readFileSync(path.join(repo, "user-notes.txt"), "utf8")).toBe("do not delete me\n")
    expect(fs.readFileSync(path.join(repo, "keep.txt"), "utf8")).toBe("staged user wip\n")
  })

  test("BranchBacktrackManager enforces backtrack cap and formats concise dead-end notes", () => {
    const repo = makeTempRepo()
    const mgr = new BranchBacktrackManager({ repoDir: repo, maxBacktracks: 2 })
    expect(mgr.canBacktrack()).toBe(false)

    mgr.checkpoint("root", "msg_1")
    expect(mgr.canBacktrack()).toBe(true)

    fs.writeFileSync(path.join(repo, "app.py"), "broken1\n")
    const r1 = mgr.backtrack({
      hypothesis: "Multiply instead of add",
      failureKind: "test_failure",
      errorSignature: "AssertionError: 2 != 5",
      commandsTried: ["pytest", "pytest"],
    })
    expect(r1.note.branchId).toBe("branch_1")
    expect(r1.note.commandsTried).toEqual(["pytest"])
    expect(r1.formattedNote).toContain("<dead-end-note")
    expect(r1.formattedNote).toContain("AssertionError: 2 != 5")
    expect(r1.formattedNote).not.toContain("\u2014")
    expect(mgr.remainingBacktracks).toBe(1)

    fs.writeFileSync(path.join(repo, "app.py"), "broken2\n")
    const r2 = mgr.backtrack({
      hypothesis: "Looping grep probe",
      failureKind: "doom_loop",
      errorSignature: "period-3 cycle",
    })
    expect(r2.note.branchId).toBe("branch_2")
    expect(mgr.canBacktrack()).toBe(false)
    expect(() =>
      mgr.backtrack({
        hypothesis: "Third try",
        failureKind: "manual",
        errorSignature: "none",
      }),
    ).toThrow(/exhausted/)
  })

  test("rewindContextMessages prunes dead-end turns after checkpoint and injects dead-end note", () => {
    const msgs: BacktrackMessage[] = [
      { id: "m1", role: "user", text: "Fix add()" },
      { id: "m2", role: "assistant", text: "Let me inspect app.py" },
      { id: "m3", role: "assistant", text: "Dead end attempt 1 (50k tokens of traceback)" },
      { id: "m4", role: "assistant", text: "Dead end attempt 2 (still failing)" },
    ]
    const note = buildDeadEndNote({
      branchId: "branch_1",
      checkpointId: "snap_abc",
      hypothesis: "Swapped arguments",
      failureKind: "test_failure",
      errorSignature: "AssertionError: expected 5",
      filesTouched: ["app.py"],
    })
    const out = rewindContextMessages(msgs, "m2", note, (formatted) => ({
      id: "m_note_1",
      role: "system",
      text: formatted,
    }))
    expect(out.prunedCount).toBe(2)
    expect(out.kept.map((m) => m.id)).toEqual(["m1", "m2", "m_note_1"])
    expect(out.kept[2]!.text).toBe(formatDeadEndNote(note))
  })
})
