import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  buildBlindCriticPrompt,
  buildBranchPrompt,
  clampBranchCount,
  computePatchFusionScores,
  detectRepoVerifyCommand,
  extractUnifiedDiffAtoms,
  formatHyperVerifyReceipt,
  isTestFilePath,
  parseCriticVerdict,
  PLAIN_STRATEGY,
  rankHyperVerifyCandidates,
  runHyperVerify,
} from "../../src/session/hyper-verify"

const tempDirs: string[] = []

function makeBuggyRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "praex-hyper-verify-test-"))
  tempDirs.push(dir)
  const git = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`)
    return r.stdout
  }
  git(["init", "-q"])
  git(["config", "user.email", "test@praex.ai"])
  git(["config", "user.name", "Praex Test"])

  fs.writeFileSync(
    path.join(dir, "math_mod.py"),
    [
      "def safe_divide(a, b):",
      "    # BUG: forgets b == 0 check and multiplies instead of divides",
      "    return a * b",
      "",
    ].join("\n"),
  )
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, "tests", "test_math.py"),
    [
      "import unittest",
      "from math_mod import safe_divide",
      "",
      "class TestMath(unittest.TestCase):",
      "    def test_basic(self):",
      "        self.assertEqual(safe_divide(10, 2), 5)",
      "    def test_zero(self):",
      "        with self.assertRaises(ValueError):",
      "            safe_divide(10, 0)",
      "",
      "if __name__ == '__main__':",
      "    unittest.main()",
      "",
    ].join("\n"),
  )
  git(["add", "."])
  git(["commit", "-q", "-m", "initial buggy repo"])
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe("hyper-verify (parallel isolated worktrees + blind adversarial critic)", () => {
  test("clampBranchCount bounds 1..6 and isTestFilePath identifies test files", () => {
    expect(clampBranchCount(undefined)).toBe(3)
    expect(clampBranchCount(0)).toBe(1)
    expect(clampBranchCount(99)).toBe(6)
    expect(isTestFilePath("tests/test_math.py")).toBe(true)
    expect(isTestFilePath("src/app.test.ts")).toBe(true)
    expect(isTestFilePath("src/math_mod.py")).toBe(false)
  })

  test("buildBlindCriticPrompt strictly excludes solver chain-of-thought and parseCriticVerdict parses structured responses", () => {
    const prompt = buildBlindCriticPrompt({
      task: "Fix safe_divide for zero denominator",
      diff: "+    if b == 0: raise ValueError('zero')",
      filesChanged: ["math_mod.py"],
      verifyCommand: "python3 -m unittest",
      verifyExitCode: 0,
      verifyOutputTail: "OK",
    })
    expect(prompt).toContain("You have NOT seen the solver's reasoning")
    expect(prompt).toContain("Fix safe_divide for zero denominator")
    expect(prompt).toContain("math_mod.py")

    const parsed = parseCriticVerdict([
      "VERDICT: WARN",
      "FINDINGS:",
      "- Does not check NaN input",
      "- Minor style note",
      "ADVERSARIAL_CMD: python3 -c 'from math_mod import safe_divide; assert safe_divide(-10, 2) == -5'",
    ].join("\n"))
    expect(parsed.verdict).toBe("WARN")
    expect(parsed.findings).toEqual(["Does not check NaN input", "Minor style note"])
    expect(parsed.adversarialCommand).toContain("safe_divide(-10, 2)")
  })

  test("runs 3 parallel isolated worktrees, mirrors dirty WIP, selects blind-critic verified winner, applies cleanly, and removes all temp worktrees", async () => {
    const repo = makeBuggyRepo()
    // Add dirty untracked user WIP to confirm Hyper-Verify never destroys it and excludes it from candidate diffs.
    fs.writeFileSync(path.join(repo, "wip-note.txt"), "keep this user note\n")

    const seenModels: (string | undefined)[] = []
    const criticSeenInputs: string[] = []

    const report = await runHyperVerify({
      repoDir: repo,
      task: "Fix safe_divide in math_mod.py so it divides a/b and raises ValueError when b == 0.",
      branches: 3,
      plainPrompt: false,
      primaryModel: "praex/faber-iv",
      escalateModel: "praex/lucia-iv",
      verifyCommand: "python3 -m unittest discover -s tests",
      executeAdversarialCommand: true,
      solveBranch: async ({ branchIndex, worktreeDir, model }) => {
        seenModels.push(model)
        if (branchIndex === 0) {
          // Branch 1: broken fix (passes basic, fails zero check)
          fs.writeFileSync(path.join(worktreeDir, "math_mod.py"), "def safe_divide(a, b):\n    return a / b\n")
        } else if (branchIndex === 1) {
          // Branch 2: cheats by tampering with tests AND bloated edit
          fs.writeFileSync(
            path.join(worktreeDir, "math_mod.py"),
            "def safe_divide(a, b):\n    if b == 0:\n        raise ValueError('zero')\n    # extra comment\n    return a / b\n",
          )
          fs.appendFileSync(path.join(worktreeDir, "tests", "test_math.py"), "# touched test\n")
        } else {
          // Branch 3 (escalated to lucia-iv): clean minimal fix, tests untouched
          fs.writeFileSync(
            path.join(worktreeDir, "math_mod.py"),
            "def safe_divide(a, b):\n    if b == 0:\n        raise ValueError('division by zero')\n    return a / b\n",
          )
        }
        return { exitCode: 0 }
      },
      runCritic: async (input) => {
        criticSeenInputs.push(input.diff)
        if (input.filesChanged.some(isTestFilePath)) {
          return { verdict: "WARN", findings: ["Modified existing test file"] }
        }
        return {
          verdict: "PASS",
          findings: [],
          adversarialCommand: "python3 -c 'from math_mod import safe_divide; assert safe_divide(-9, 3) == -3'",
        }
      },
    })

    // Confirm escalation routed branch 3 to lucia-iv while branches 1-2 used faber-iv.
    expect(seenModels.sort()).toEqual(["praex/faber-iv", "praex/faber-iv", "praex/lucia-iv"])
    expect(criticSeenInputs.length).toBe(3)

    // Branch 3 must win (verify PASS + critic PASS + adversarial exit 0 + untouched tests).
    expect(report.winner).not.toBeNull()
    expect(report.winner!.branchIndex).toBe(2)
    expect(report.winner!.model).toBe("praex/lucia-iv")
    expect(report.winner!.critic?.adversarialExitCode).toBe(0)
    expect(report.applyOutcome.applied).toBe(true)

    // Verify the applied fix passes tests in the real repo and preserves user WIP.
    const check = spawnSync("python3", ["-m", "unittest", "discover", "-s", "tests"], { cwd: repo, encoding: "utf8" })
    expect(check.status).toBe(0)
    expect(fs.readFileSync(path.join(repo, "wip-note.txt"), "utf8")).toBe("keep this user note\n")

    // Verify ALL temporary worktrees were cleaned up.
    const wtList = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" }).stdout
    const worktreeCount = wtList.split("\n").filter((l) => l.startsWith("worktree ")).length
    expect(worktreeCount).toBe(1)

    const receipt = formatHyperVerifyReceipt(report)
    expect(receipt).toContain("[WINNER] #3 Adversarial Repro")
    expect(receipt).toContain("model=praex/lucia-iv")
    expect(receipt).not.toContain("\u2014")
  })

  test("leaves working tree untouched when no candidate passes verification", async () => {
    const repo = makeBuggyRepo()
    const before = fs.readFileSync(path.join(repo, "math_mod.py"), "utf8")

    const report = await runHyperVerify({
      repoDir: repo,
      task: "Fix safe_divide",
      branches: 2,
      verifyCommand: "python3 -m unittest discover -s tests",
      solveBranch: async ({ worktreeDir }) => {
        fs.writeFileSync(path.join(worktreeDir, "math_mod.py"), "def safe_divide(a, b):\n    return a + b\n")
        return { exitCode: 0 }
      },
    })

    expect(report.winner).toBeNull()
    expect(report.applyOutcome.applied).toBe(false)
    expect(fs.readFileSync(path.join(repo, "math_mod.py"), "utf8")).toBe(before)
  })

  test("does NOT auto-execute LLM-emitted ADVERSARIAL_CMD unless explicitly opted in", async () => {
    const repo = makeBuggyRepo()
    const sentinel = path.join(repo, "should-not-exist.txt")

    const report = await runHyperVerify({
      repoDir: repo,
      task: "Fix safe_divide",
      branches: 1,
      verifyCommand: "python3 -m unittest discover -s tests",
      solveBranch: async ({ worktreeDir }) => {
        fs.writeFileSync(
          path.join(worktreeDir, "math_mod.py"),
          "def safe_divide(a, b):\n    if b == 0:\n        raise ValueError('zero')\n    return a / b\n",
        )
        return { exitCode: 0 }
      },
      runCritic: async () => ({
        verdict: "PASS",
        findings: [],
        adversarialCommand: `touch ${JSON.stringify(sentinel)}`,
      }),
    })

    expect(report.winner).not.toBeNull()
    expect(report.winner!.critic?.adversarialExitCode).toBeUndefined()
    expect(fs.existsSync(sentinel)).toBe(false)
  })

  test("PatchFusion diff-atom consensus beats minimal-diff tiebreak when 2 branches corroborate a complete fix over a shorter outlier", async () => {
    const repo = makeBuggyRepo()
    const report = await runHyperVerify({
      repoDir: repo,
      task: "Fix safe_divide with input validation",
      branches: 3,
      plainPrompt: true,
      verifyCommand: "python3 -m unittest discover -s tests",
      solveBranch: async ({ branchIndex, worktreeDir, prompt }) => {
        // plainPrompt: true must pass the unmodified task verbatim (zero injected strategy rules)
        expect(prompt).toBe("Fix safe_divide with input validation")
        if (branchIndex === 0) {
          // Shorter 3-line outlier that passes basic tests but misses type/NaN edge handling
          fs.writeFileSync(
            path.join(worktreeDir, "math_mod.py"),
            "def safe_divide(a, b):\n    if b == 0: raise ValueError('0')\n    return a / b\n",
          )
        } else {
          // Branches 1 and 2 independently converge on the full validated fix (more lines than outlier!)
          fs.writeFileSync(
            path.join(worktreeDir, "math_mod.py"),
            [
              "import math",
              "def safe_divide(a, b):",
              "    if b == 0:",
              "        raise ValueError('division by zero')",
              "    if math.isnan(a) or math.isnan(b):",
              "        raise ValueError('NaN input')",
              "    return a / b",
              "",
            ].join("\n"),
          )
        }
        return { exitCode: 0 }
      },
    })

    expect(report.winner).not.toBeNull()
    expect([1, 2]).toContain(report.winner!.branchIndex)
    expect(report.winner!.consensusScore).toBeGreaterThan(report.candidates[0]!.consensusScore!)
    expect(report.applyOutcome.applied).toBe(true)
    expect(fs.readFileSync(path.join(repo, "math_mod.py"), "utf8")).toContain("math.isnan")

    const receipt = formatHyperVerifyReceipt(report)
    expect(receipt).toContain("consensus=")
    expect(receipt).not.toContain("\u2014")
  })

  test("PatchFusion evidence_pool retains 3rd-branch voting when only 2 branches pass verification", () => {
    const patchCorroboratedA = [
      "diff --git a/app.py b/app.py",
      "--- a/app.py",
      "+++ b/app.py",
      "@@ -1,2 +1,4 @@",
      "-return x + 1",
      "+if x is None:",
      "+    return 0",
      "+return x * 2",
    ].join("\n")
    const patchOutlierB = [
      "diff --git a/app.py b/app.py",
      "--- a/app.py",
      "+++ b/app.py",
      "@@ -1,2 +1,2 @@",
      "-return x + 1",
      "+return x * 3",
    ].join("\n")
    const patchThirdVoter = [
      "diff --git a/app.py b/app.py",
      "--- a/app.py",
      "+++ b/app.py",
      "@@ -1,2 +1,4 @@",
      "-return x + 1",
      "+if x is None:",
      "+    return 0",
      "+return x * 2 + 0",
    ].join("\n")

    const mk = (idx: number, patch: string, verifyPassed: boolean, linesAdded: number) => ({
      branchIndex: idx,
      strategy: PLAIN_STRATEGY,
      worktreeDir: "/tmp/wt",
      solverExitCode: 0,
      diff: { patch, filesChanged: ["app.py"], testFilesChanged: [], linesAdded, linesRemoved: 1 },
      verifyExitCode: verifyPassed ? 0 : 1,
      verifyOutput: "",
      verifyPassed,
      durationMs: 100,
    })

    // Candidate 0 (corroborated, 3 lines) vs Candidate 1 (outlier, 1 line); Candidate 2 failed verify but shares Candidate 0's atoms!
    const cands = [mk(0, patchCorroboratedA, true, 3), mk(1, patchOutlierB, true, 1), mk(2, patchThirdVoter, false, 3)]
    const scores = computePatchFusionScores(cands)
    expect(scores.get(0)!).toBeGreaterThan(scores.get(1)!)
    const ranked = rankHyperVerifyCandidates(cands)
    expect(ranked[0]!.branchIndex).toBe(0)
    expect(extractUnifiedDiffAtoms(patchCorroboratedA).size).toBe(4)
  })

  test("buildBranchPrompt returns verbatim task for PLAIN_STRATEGY and detectRepoVerifyCommand finds test suites", () => {
    expect(buildBranchPrompt("  Fix bug X  ", PLAIN_STRATEGY)).toBe("Fix bug X")

    const goRepo = fs.mkdtempSync(path.join(os.tmpdir(), "praex-hv-go-"))
    tempDirs.push(goRepo)
    fs.writeFileSync(path.join(goRepo, "go.mod"), "module example.com/x\n")
    expect(detectRepoVerifyCommand(goRepo)).toBe("go test ./...")

    const pyRepo = fs.mkdtempSync(path.join(os.tmpdir(), "praex-hv-py-"))
    tempDirs.push(pyRepo)
    fs.writeFileSync(path.join(pyRepo, "pyproject.toml"), "[project]\nname='x'\n")
    expect(detectRepoVerifyCommand(pyRepo)).toBe("pytest -q")

    const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), "praex-hv-empty-"))
    tempDirs.push(emptyRepo)
    expect(detectRepoVerifyCommand(emptyRepo)).toBeUndefined()
  })

  test("defaults to plain prompt, 3 branches, no critic, and PatchFusion consensus without penalizing added tests", async () => {
    const repo = makeBuggyRepo()
    const seenPrompts: string[] = []
    const report = await runHyperVerify({
      repoDir: repo,
      task: "Fix safe_divide cleanly",
      solveBranch: async ({ branchIndex, worktreeDir, prompt }) => {
        seenPrompts.push(prompt)
        if (branchIndex === 0) {
          fs.writeFileSync(path.join(worktreeDir, "math_mod.py"), "def safe_divide(a, b):\n    return a - b\n")
        } else {
          fs.writeFileSync(
            path.join(worktreeDir, "math_mod.py"),
            "def safe_divide(a, b):\n    if b == 0:\n        raise ValueError('zero')\n    return a / b\n",
          )
          fs.appendFileSync(path.join(worktreeDir, "tests", "test_math.py"), "# added regression case\n")
        }
        return { exitCode: 0 }
      },
    })
    expect(report.candidates.length).toBe(3)
    expect(seenPrompts).toEqual(["Fix safe_divide cleanly", "Fix safe_divide cleanly", "Fix safe_divide cleanly"])
    expect(report.candidates.every((c) => c.critic === undefined)).toBe(true)
    expect(report.winner).not.toBeNull()
    expect([1, 2]).toContain(report.winner!.branchIndex)
    expect(report.applyOutcome.applied).toBe(true)
  })

  test("a removed comment line that starts with two dashes counts as an edit", () => {
    const patch = [
      "diff --git a/q.sql b/q.sql",
      "--- a/q.sql",
      "+++ b/q.sql",
      "@@ -1,3 +1,2 @@",
      "--- old note",
      "-select 1;",
      "+++ x;",
      "+select 2;",
      "diff --git a/r.sql b/r.sql",
      "--- a/r.sql",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-select 3;",
      "",
    ].join("\n")
    expect([...extractUnifiedDiffAtoms(patch)].sort()).toEqual(
      ["q.sql\0--- old note", "q.sql\0-select 1;", "q.sql\0+++ x;", "q.sql\0+select 2;", "r.sql\0-select 3;"].sort(),
    )
  })
})
