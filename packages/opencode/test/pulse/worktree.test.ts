import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { loadApprovals } from "../../src/pulse/store"
import {
  discardWorktreeBranch,
  getWorktreeDiff,
  isPulseBranch,
  listPulseBranches,
  mergeWorktreeBranch,
  WORKTREE_DIFF_MAX_BYTES,
} from "../../src/pulse/worktree"

const roots: string[] = []
const tmp = (prefix = "pulse-wt-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: process.env as Record<string, string> })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function makeRepo(): string {
  const dir = tmp("pulse-repo-")
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.name", "Test")
  git(dir, "config", "user.email", "test@example.com")
  fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1\n")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
  return dir
}

describe("isPulseBranch", () => {
  test("accepts valid praex/schedule/* and praex/pulse/* branches", () => {
    expect(isPulseBranch("praex/schedule/nightly/20261215-0900")).toBe(true)
    expect(isPulseBranch("praex/pulse/ci-watch/20261215-0900-2")).toBe(true)
    expect(isPulseBranch("praex/pulse/a1/v1.0_beta")).toBe(true)
  })

  test("rejects non-Pulse branches and unsafe patterns", () => {
    expect(isPulseBranch("main")).toBe(false)
    expect(isPulseBranch("master")).toBe(false)
    expect(isPulseBranch("feature/my-branch")).toBe(false)
    expect(isPulseBranch("praex/other/nightly/20261215")).toBe(false)
    expect(isPulseBranch("praex/pulse/BadName/20261215")).toBe(false)
    expect(isPulseBranch("praex/pulse/watch/a..b")).toBe(false)
    expect(isPulseBranch("praex/pulse/-bad/1")).toBe(false)
    expect(isPulseBranch("praex/pulse/watch/1;rm -rf /")).toBe(false)
  })
})

describe("worktree diff, merge, conflict abort, and discard", () => {
  test("getWorktreeDiff shows stat, files, and diff, and caps output at 64 KB", () => {
    const repo = makeRepo()
    const branch = "praex/pulse/refactor/20261215-0800"
    git(repo, "checkout", "-q", "-b", branch)
    fs.writeFileSync(path.join(repo, "app.ts"), "export const x = 2\n")
    fs.writeFileSync(path.join(repo, "big.txt"), "A".repeat(90 * 1024) + "\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "pulse edit")
    git(repo, "checkout", "-q", "main")

    expect(listPulseBranches(repo)).toEqual([branch])

    const res = getWorktreeDiff(repo, branch)
    expect(res.ok).toBe(true)
    expect(res.baseBranch).toBe("main")
    expect(res.files.sort()).toEqual(["app.ts", "big.txt"])
    expect(res.stat).toContain("app.ts")
    expect(res.truncated).toBe(true)
    expect(Buffer.byteLength(res.diff, "utf8")).toBeLessThanOrEqual(WORKTREE_DIFF_MAX_BYTES)
  })

  test("mergeWorktreeBranch performs clean --no-ff merge, deletes branch, and records approval", () => {
    const repo = makeRepo()
    const approvalsFile = path.join(tmp("pulse-appr-"), "approvals.json")
    const branch = "praex/pulse/fix-bug/20261215-0815"
    git(repo, "checkout", "-q", "-b", branch)
    fs.writeFileSync(path.join(repo, "new.ts"), "export const ok = true\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "add new.ts")
    git(repo, "checkout", "-q", "main")

    const res = mergeWorktreeBranch(repo, branch, { approvalsFile, now: () => 123456 })
    expect(res.ok).toBe(true)
    expect(res.mergedInto).toBe("main")
    expect(res.commitSha).toMatch(/^[0-9a-f]{40}$/)
    expect(fs.existsSync(path.join(repo, "new.ts"))).toBe(true)
    expect(git(repo, "branch", "--list", branch)).toBe("")

    const saved = loadApprovals(approvalsFile)
    expect(saved.records[branch]).toMatchObject({
      branch,
      status: "merged",
      mergedInto: "main",
      commitSha: res.commitSha,
      updatedAt: 123456,
    })
  })

  test("mergeWorktreeBranch refuses dirty working tree", () => {
    const repo = makeRepo()
    const branch = "praex/pulse/dirty-test/20261215-0820"
    git(repo, "checkout", "-q", "-b", branch)
    fs.writeFileSync(path.join(repo, "extra.txt"), "hi\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "extra")
    git(repo, "checkout", "-q", "main")
    fs.writeFileSync(path.join(repo, "app.ts"), "dirty uncommitted edit\n")

    const res = mergeWorktreeBranch(repo, branch)
    expect(res.ok).toBe(false)
    expect(res.error).toContain("uncommitted changes")
    expect(git(repo, "branch", "--list", branch)).toContain(branch)
  })

  test("mergeWorktreeBranch aborts cleanly on merge conflict", () => {
    const repo = makeRepo()
    const approvalsFile = path.join(tmp("pulse-conflict-"), "approvals.json")
    const branch = "praex/pulse/conflict-job/20261215-0825"

    git(repo, "checkout", "-q", "-b", branch)
    fs.writeFileSync(path.join(repo, "app.ts"), "export const x = 100\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "branch change")

    git(repo, "checkout", "-q", "main")
    fs.writeFileSync(path.join(repo, "app.ts"), "export const x = 999\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "main change")

    const res = mergeWorktreeBranch(repo, branch, { approvalsFile })
    expect(res.ok).toBe(false)
    expect(res.conflict).toBe(true)
    expect(res.error).toContain("aborted")
    // Verify repo is completely clean after conflict abort (no MERGE_HEAD, no conflict markers).
    expect(git(repo, "status", "--porcelain")).toBe("")
    expect(fs.readFileSync(path.join(repo, "app.ts"), "utf8")).toBe("export const x = 999\n")
    expect(git(repo, "branch", "--list", branch)).toContain(branch)
  })

  test("rejects non-Pulse branches for diff, merge, and discard", () => {
    const repo = makeRepo()
    git(repo, "checkout", "-q", "-b", "feature/manual")
    fs.writeFileSync(path.join(repo, "f.txt"), "1\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "manual")
    git(repo, "checkout", "-q", "main")

    expect(getWorktreeDiff(repo, "feature/manual").ok).toBe(false)
    expect(mergeWorktreeBranch(repo, "feature/manual").ok).toBe(false)
    expect(discardWorktreeBranch(repo, "feature/manual").ok).toBe(false)
    expect(git(repo, "branch", "--list", "feature/manual")).toContain("feature/manual")
  })

  test("discardWorktreeBranch deletes branch and records discarded status", () => {
    const repo = makeRepo()
    const approvalsFile = path.join(tmp("pulse-discard-"), "approvals.json")
    const branch = "praex/schedule/nightly/20261215-0830"
    git(repo, "checkout", "-q", "-b", branch)
    fs.writeFileSync(path.join(repo, "drop.txt"), "drop me\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "drop")
    git(repo, "checkout", "-q", "main")

    const res = discardWorktreeBranch(repo, branch, { approvalsFile, now: () => 99999 })
    expect(res.ok).toBe(true)
    expect(git(repo, "branch", "--list", branch)).toBe("")
    expect(loadApprovals(approvalsFile).records[branch]).toMatchObject({
      branch,
      status: "discarded",
      updatedAt: 99999,
    })
  })
})
