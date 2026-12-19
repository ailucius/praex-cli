import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import {
  MAX_PROVE_ROUNDS,
  MAX_VERIFY_ROUNDS,
  VERIFY_MAX_STEPS,
  buildBlindVerifyPrompt,
  capturePreTurnChanges,
  captureWorkspaceInventory,
  cleanupNewWorkspaceEntries,
  collectTouchedFiles,
  collectWorkspaceSnapshot,
  extractOriginalAttachments,
  extractOriginalRequest,
  decideVerifyOutcome,
  formatProveFeedback,
  formatVerifyFeedback,
  nextVerifyAction,
  parseVerifyLedger,
  parseVerifyVerdict,
  resolveVerifyModel,
  workspaceModifiedSince,
} from "../../src/session/blind-verify"

function makeUserMsg(id: string, parts: SessionV1.Part[]): SessionV1.WithParts {
  return {
    info: {
      id: MessageID.make(id),
      sessionID: SessionID.make("ses_test"),
      role: "user",
      time: { created: 1 },
      agent: "build",
      model: { providerID: "praex" as any, modelID: "lucia-iv" as any },
    },
    parts,
  }
}

function makeAssistantMsg(id: string, parts: SessionV1.Part[]): SessionV1.WithParts {
  return {
    info: {
      id: MessageID.make(id),
      sessionID: SessionID.make("ses_test"),
      role: "assistant",
      parentID: MessageID.make("msg_1"),
      mode: "build",
      agent: "build",
      path: { cwd: "/app", root: "/app" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: "lucia-iv" as any,
      providerID: "praex" as any,
      time: { created: 2 },
    },
    parts,
  }
}

describe("blind-verify", () => {
  test("extractOriginalRequest returns only non-synthetic user parts and excludes solver text", () => {
    const u1 = makeUserMsg("msg_001", [
      {
        id: PartID.make("prt_1"),
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_001"),
        type: "text",
        text: "Fix overdraft p99 latency under 5s and keep schema intact.",
      },
      {
        id: PartID.make("prt_2"),
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_001"),
        type: "text",
        text: "Synthetic system reminder that should not be copied.",
        synthetic: true,
      },
      {
        id: PartID.make("prt_3"),
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_001"),
        type: "file",
        mime: "image/png",
        url: "file:///app/spec.png",
        filename: "spec.png",
      },
    ])
    const a1 = makeAssistantMsg("msg_002", [
      {
        id: PartID.make("prt_4"),
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_002"),
        type: "reasoning",
        text: "SECRET_SOLVER_REASONING_MUST_NOT_LEAK",
        time: { start: 1, end: 2 },
      },
      {
        id: PartID.make("prt_5"),
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_002"),
        type: "text",
        text: "SECRET_SOLVER_SUMMARY_MUST_NOT_LEAK",
      },
    ])

    const req = extractOriginalRequest([u1, a1], MessageID.make("msg_001"))
    expect(req).toContain("Fix overdraft p99 latency under 5s")
    expect(req).toContain("[Attached file: spec.png (image/png)]")
    expect(req).not.toContain("Synthetic system reminder")
    expect(req).not.toContain("SECRET_SOLVER_REASONING")
    expect(req).not.toContain("SECRET_SOLVER_SUMMARY")

    const atts = extractOriginalAttachments([u1, a1], MessageID.make("msg_001"))
    expect(atts).toEqual([
      {
        type: "file",
        mime: "image/png",
        url: "file:///app/spec.png",
        filename: "spec.png",
      },
    ])
  })

  test("collectTouchedFiles gathers completed edit, write, and apply_patch paths only after realUserID", () => {
    const oldAssistant = makeAssistantMsg("msg_000", [
      {
        id: PartID.make("prt_old"),
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_000"),
        callID: "call_old",
        type: "tool",
        tool: "edit",
        state: {
          status: "completed",
          input: { filePath: "/app/older_turn.py" },
          output: "ok",
          title: "edit",
          metadata: {},
          time: { start: 0, end: 1 },
        },
      },
    ])
    const user = makeUserMsg("msg_001", [])
    const curAssistant = makeAssistantMsg("msg_002", [
      {
        id: PartID.make("prt_e1"),
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_002"),
        callID: "call_1",
        type: "tool",
        tool: "edit",
        state: {
          status: "completed",
          input: { filePath: "/app/worker.py" },
          output: "ok",
          title: "edit",
          metadata: {},
          time: { start: 1, end: 2 },
        },
      },
      {
        id: PartID.make("prt_w1"),
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_002"),
        callID: "call_2",
        type: "tool",
        tool: "write",
        state: {
          status: "error",
          input: { filePath: "/app/failed_write.py" },
          error: "denied",
          time: { start: 1, end: 2 },
        },
      },
      {
        id: PartID.make("prt_p1"),
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_002"),
        callID: "call_3",
        type: "tool",
        tool: "apply_patch",
        state: {
          status: "completed",
          input: {
            patchText:
              "*** Begin Patch\n*** Update File: /app/config.json\n*** Add File: /app/helper.py\n*** End Patch",
          },
          output: "ok",
          title: "apply_patch",
          metadata: {},
          time: { start: 1, end: 2 },
        },
      },
    ])

    const files = collectTouchedFiles([oldAssistant, user, curAssistant], MessageID.make("msg_001"))
    expect(files).toEqual(["/app/config.json", "/app/helper.py", "/app/worker.py"])
  })

  test("collectWorkspaceSnapshot works cleanly in both non-git and git directories", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "praex-blind-verify-test-"))
    try {
      const nonGit = path.join(tmpRoot, "plain")
      fs.mkdirSync(nonGit)
      fs.writeFileSync(path.join(nonGit, "answer.py"), "print(1)\n")
      fs.mkdirSync(path.join(nonGit, "src"))

      const plainSnap = collectWorkspaceSnapshot(nonGit)
      expect(plainSnap.isGitRepo).toBe(false)
      expect(plainSnap.topLevelEntries).toEqual(["answer.py", "src/"])
      expect(plainSnap.gitStatus).toBe("")

      const gitDir = path.join(tmpRoot, "repo")
      fs.mkdirSync(gitDir)
      spawnSync("git", ["init", "-q"], { cwd: gitDir })
      spawnSync("git", ["config", "user.email", "test@praex.ai"], { cwd: gitDir })
      spawnSync("git", ["config", "user.name", "Test"], { cwd: gitDir })
      fs.writeFileSync(path.join(gitDir, "app.ts"), "export const x = 1\n")
      spawnSync("git", ["add", "app.ts"], { cwd: gitDir })
      spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: gitDir })
      fs.writeFileSync(path.join(gitDir, "app.ts"), "export const x = 2\n")

      const gitSnap = collectWorkspaceSnapshot(gitDir)
      expect(gitSnap.isGitRepo).toBe(true)
      expect(gitSnap.gitStatus).toContain("app.ts")
      expect(gitSnap.gitDiffStat).toContain("app.ts")
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test("parseVerifyVerdict handles plain, markdown, backtick, code-fence, and multi-line verdicts", () => {
    expect(parseVerifyVerdict("Checked all requirements.\n\nVERDICT: PASS").verdict).toBe("pass")
    expect(parseVerifyVerdict("Found 1 defect.\n**VERDICT: FAIL**\n1. Footer margin is 0px.").verdict).toBe("fail")
    expect(parseVerifyVerdict("All good.\n`VERDICT: PASS`").verdict).toBe("pass")
    expect(parseVerifyVerdict("VERDICT: **FAIL** - latency 7.7s > 5.0s").verdict).toBe("fail")

    // Fenced code blocks quoting verdict syntax must be ignored.
    const fencedOnly = "Example output:\n```\nVERDICT: FAIL\n```\nNo real verdict emitted."
    expect(parseVerifyVerdict(fencedOnly).verdict).toBe("inconclusive")

    // Line mentioning both PASS and FAIL (format explanation) must not false-match.
    const formatQuote = "Use VERDICT: PASS or VERDICT: FAIL on its own line."
    expect(parseVerifyVerdict(formatQuote).verdict).toBe("inconclusive")

    // Last explicit verdict wins if an earlier line mentioned one.
    const corrected = "Initial note:\nVERDICT: PASS\nWait, edge case failed:\nVERDICT: FAIL\n1. Width 16 failed."
    expect(parseVerifyVerdict(corrected).verdict).toBe("fail")

    expect(parseVerifyVerdict("").verdict).toBe("inconclusive")
  })

  test("buildBlindVerifyPrompt and formatVerifyFeedback include required sections cleanly", () => {
    const prompt = buildBlindVerifyPrompt({
      originalRequest: "Build /app/answer.py with RMSE < 1.75.",
      workdir: "/app",
      touchedFiles: ["/app/answer.py"],
      snapshot: { isGitRepo: false, gitStatus: "", gitDiffStat: "", topLevelEntries: ["answer.py", "data/"] },
      round: 1,
      maxRounds: MAX_VERIFY_ROUNDS,
      tmpDir: "/tmp",
    })
    expect(prompt).toContain("round 1 of 4")
    expect(prompt).toContain("Build /app/answer.py with RMSE < 1.75.")
    expect(prompt).toContain("- /app/answer.py")
    expect(prompt).toContain("answer.py, data/")
    expect(prompt).toContain("VERDICT: PASS")

    const fb1 = formatVerifyFeedback({ findings: "1. RMSE was 2.05 > 1.75", round: 1, maxRounds: 2 })
    expect(fb1).toContain("round 1/2")
    expect(fb1).toContain("another independent verification pass will run")
    expect(fb1).toContain("RMSE was 2.05 > 1.75")

    const fb2 = formatVerifyFeedback({ findings: "1. RMSE was 1.80 > 1.75", round: 2, maxRounds: 2 })
    expect(fb2).toContain("round 2/2")
    expect(fb2).toContain("final verification feedback")
  })

  test("captureWorkspaceInventory and cleanupNewWorkspaceEntries remove verifier-created caches and probes while preserving pre-existing files", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "praex-verify-cleanup-"))
    try {
      const workdir = path.join(tmpRoot, "app")
      fs.mkdirSync(path.join(workdir, "src"), { recursive: true })
      fs.mkdirSync(path.join(workdir, ".git"), { recursive: true })
      fs.writeFileSync(path.join(workdir, "answer.py"), "print('ok')\n")
      fs.writeFileSync(path.join(workdir, "src", "lib.py"), "x = 1\n")
      fs.writeFileSync(path.join(workdir, ".git", "HEAD"), "ref: refs/heads/main\n")

      const before = captureWorkspaceInventory(workdir)
      expect(before.complete).toBe(true)

      // Simulate verifier running pytest + writing temp probe files inside the workspace
      fs.mkdirSync(path.join(workdir, ".pytest_cache", "v", "cache"), { recursive: true })
      fs.writeFileSync(path.join(workdir, ".pytest_cache", "v", "cache", "nodeids"), "[]\n")
      fs.mkdirSync(path.join(workdir, "src", "__pycache__"), { recursive: true })
      fs.writeFileSync(path.join(workdir, "src", "__pycache__", "lib.cpython-312.pyc"), "bytecode")
      fs.writeFileSync(path.join(workdir, "src", "verifier_probe.py"), "assert True\n")
      fs.writeFileSync(path.join(workdir, "leftover.log"), "junk\n")

      const { removed } = cleanupNewWorkspaceEntries(workdir, before)
      expect(removed.length).toBeGreaterThanOrEqual(4)
      expect(fs.existsSync(path.join(workdir, ".pytest_cache"))).toBe(false)
      expect(fs.existsSync(path.join(workdir, "src", "__pycache__"))).toBe(false)
      expect(fs.existsSync(path.join(workdir, "src", "verifier_probe.py"))).toBe(false)
      expect(fs.existsSync(path.join(workdir, "leftover.log"))).toBe(false)
      // Pre-existing files, dirs, and .git stay untouched
      expect(fs.readFileSync(path.join(workdir, "answer.py"), "utf-8")).toBe("print('ok')\n")
      expect(fs.readFileSync(path.join(workdir, "src", "lib.py"), "utf-8")).toBe("x = 1\n")
      expect(fs.readFileSync(path.join(workdir, ".git", "HEAD"), "utf-8")).toBe("ref: refs/heads/main\n")

      // Fail-safe: incomplete inventory without git fallback deletes nothing
      fs.writeFileSync(path.join(workdir, "keep.txt"), "safe\n")
      const noop = cleanupNewWorkspaceEntries(workdir, { complete: false, entries: new Set() })
      expect(noop.removed).toEqual([])
      expect(fs.existsSync(path.join(workdir, "keep.txt"))).toBe(true)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
  // 12-17: the verifier said FAIL on 6 of 39 finished ab20 trials while about 23 were wrong at first finish.
  test("resolveVerifyModel uses the verify agent's own model when one is configured, else the solver's", () => {
    const solver = { providerID: "praex", modelID: "faber", variant: "high" }
    expect(resolveVerifyModel({ solverModel: solver })).toEqual({
      providerID: "praex",
      modelID: "faber",
      variant: "high",
      override: false,
    })
    // A different model judges the work: the solver's variant belongs to the solver's model and is dropped.
    expect(
      resolveVerifyModel({ agentModel: { providerID: "praex", modelID: "lucia" }, solverModel: solver }),
    ).toEqual({ providerID: "praex", modelID: "lucia", variant: undefined, override: true })
    expect(
      resolveVerifyModel({
        agentModel: { providerID: "praex", modelID: "lucia" },
        agentVariant: "max",
        solverModel: solver,
      }),
    ).toEqual({ providerID: "praex", modelID: "lucia", variant: "max", override: true })
    // The same model named again is no override: nothing to fall back to.
    expect(
      resolveVerifyModel({ agentModel: { providerID: "praex", modelID: "faber" }, solverModel: solver }),
    ).toEqual({ providerID: "praex", modelID: "faber", variant: "high", override: false })
  })

  test("parseVerifyLedger reads requirement rows in plain, table, bold and fenced form", () => {
    const raw = [
      "Checked the deliverables.",
      "",
      "REQUIREMENTS:",
      "R1 | writes /app/out.json | `cat /app/out.json` printed valid JSON | VERIFIED",
      "| R2 | p95 latency under 100 ms | measured 97 ms once, no margin | UNVERIFIED |",
      "- **R3** | handles empty input | python probe.py '' raised IndexError | **DEFECT**",
      "```",
      "R4 | exits 0 | ran ./run.sh; echo $? -> 0 | verified",
      "```",
      "R5 | a row with no status at all | nothing",
      "",
      "VERDICT: FAIL",
      "1. R3: empty input crashes.",
    ].join("\n")
    const ledger = parseVerifyLedger(raw)
    expect(ledger.rows.map((r) => [r.id, r.status])).toEqual([
      ["R1", "verified"],
      ["R2", "unverified"],
      ["R3", "defect"],
      ["R4", "verified"],
    ])
    expect(ledger.rows[1]!.requirement).toBe("p95 latency under 100 ms")
    expect(ledger.rows[1]!.evidence).toBe("measured 97 ms once, no margin")
    expect(ledger.verified).toBe(2)
    expect(ledger.unverified).toBe(1)
    expect(ledger.defects).toBe(1)
    // A row written twice keeps its last status.
    expect(parseVerifyLedger("R1 | a | b | UNVERIFIED\nR1 | a | ran it | VERIFIED").rows).toEqual([
      { id: "R1", requirement: "a", evidence: "ran it", status: "verified" },
    ])
    expect(parseVerifyLedger("No ledger here.\n\nVERDICT: PASS").rows).toEqual([])
  })

  test("decideVerifyOutcome never lets a listed defect or an unconfirmed requirement pass as verified", () => {
    const outcome = (raw: string) => decideVerifyOutcome(parseVerifyVerdict(raw))
    expect(outcome("R1 | a | ran it | VERIFIED\n\nVERDICT: PASS")).toBe("pass")
    // No ledger at all: the verdict stands (an older or less obedient verifier model).
    expect(outcome("All good.\n\nVERDICT: PASS")).toBe("pass")
    expect(outcome("1. broken\n\nVERDICT: FAIL")).toBe("fail")
    // A PASS over a row marked DEFECT contradicts itself: the defect wins.
    expect(outcome("R1 | a | ran it | VERIFIED\nR2 | b | crashed | DEFECT\n\nVERDICT: PASS")).toBe("fail")
    // A PASS with something it could not check goes back to the solver to prove.
    expect(outcome("R1 | a | ran it | VERIFIED\nR2 | b | no GPU here | UNVERIFIED\n\nVERDICT: PASS")).toBe("prove")
    // Out of steps before the verdict line: what the ledger already shows still counts.
    expect(outcome("R1 | a | crashed | DEFECT")).toBe("fail")
    expect(outcome("R1 | a | could not run | UNVERIFIED")).toBe("prove")
    expect(outcome("R1 | a | ran it | VERIFIED")).toBe("inconclusive")
    expect(outcome("")).toBe("inconclusive")
  })

  test("formatProveFeedback lists only the unconfirmed requirements and asks for proof, not rewrites", () => {
    const ledger = parseVerifyLedger(
      "R1 | writes out.json | cat ok | VERIFIED\nR2 | p95 under 100 ms | measured 97 ms once | UNVERIFIED",
    )
    const text = formatProveFeedback({ rows: ledger.rows, round: 1, maxRounds: 2 })
    expect(text).toContain("round 1/2")
    expect(text).toContain("could not confirm")
    expect(text).toContain("R2: p95 under 100 ms")
    expect(text).toContain("measured 97 ms once")
    expect(text).not.toContain("writes out.json")
    expect(text).toContain("Leave code that already passes its check unchanged")
    // A scheduled run that posts or sends must not post or send a second time just to prove it did.
    expect(text).toContain("Do not repeat an action that has effects outside the workspace")
    // The reply after this message is the turn's last one, and that is what a caller reads.
    expect(text).toContain("give your final reply again in full")
  })

  test("the verify prompt asks for the requirement ledger and the verifier gets room to fill it", () => {
    expect(VERIFY_MAX_STEPS).toBe(40)
    const prompt = buildBlindVerifyPrompt({
      originalRequest: "Create out.txt",
      workdir: "/app",
      touchedFiles: [],
      snapshot: { isGitRepo: false, gitStatus: "", gitDiffStat: "", topLevelEntries: ["out.txt"] },
      round: 1,
      maxRounds: 2,
      tmpDir: "/tmp",
    })
    expect(prompt).toContain("REQUIREMENTS:")
    expect(prompt).toContain("| VERIFIED")
    expect(prompt).toContain("UNVERIFIED")
    expect(prompt).toContain("VERDICT: PASS")
  })

  test("workspaceModifiedSince sees files written through the shell and ignores .git and node_modules", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "praex-stall-"))
    try {
      fs.mkdirSync(path.join(dir, "src"))
      fs.mkdirSync(path.join(dir, ".git"))
      fs.mkdirSync(path.join(dir, "node_modules"))
      fs.writeFileSync(path.join(dir, "src", "old.txt"), "old")
      const old = new Date(Date.now() - 60_000)
      fs.utimesSync(path.join(dir, "src", "old.txt"), old, old)
      fs.utimesSync(path.join(dir, "src"), old, old)
      const mark = Date.now() - 30_000
      expect(workspaceModifiedSince(dir, mark)).toBe(false)
      // Writes inside .git or node_modules are not the agent's deliverable.
      fs.writeFileSync(path.join(dir, ".git", "index"), "x")
      fs.writeFileSync(path.join(dir, "node_modules", "pkg.js"), "x")
      expect(workspaceModifiedSince(dir, mark)).toBe(false)
      fs.writeFileSync(path.join(dir, "src", "new.txt"), "new")
      expect(workspaceModifiedSince(dir, mark)).toBe(true)
      // Too large to walk within the cap: unknown, not a claim either way.
      expect(workspaceModifiedSince(dir, Date.now() + 60_000, { maxEntries: 1 })).toBeUndefined()
      expect(workspaceModifiedSince(path.join(dir, "missing"), mark)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  // 12-17: in the release eval a verifier called the user's own uncommitted notes.md a "workspace not clean"
  // defect, and the solver reverted it with `git checkout`. The request ("The last commit broke a test. Fix
  // it.") never asked for a clean tree. The verifier is blind to what the workspace looked like before the turn.
  test("capturePreTurnChanges lists what was already uncommitted when the turn began", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "praex-preturn-"))
    const git = (...args: string[]) => {
      const res = spawnSync("git", args, { cwd: dir, encoding: "utf-8" })
      expect(res.status).toBe(0)
    }
    try {
      // Not a git checkout: nothing to tell user work from the turn's own files.
      expect(capturePreTurnChanges(dir)).toBeUndefined()
      git("init", "-q")
      git("config", "user.email", "t@example.com")
      git("config", "user.name", "T")
      fs.writeFileSync(path.join(dir, "notes.md"), "# Notes\n")
      fs.writeFileSync(path.join(dir, "old name.txt"), "x\n")
      fs.writeFileSync(path.join(dir, "kept.txt"), "kept\n")
      git("add", "-A")
      git("commit", "-q", "-m", "init")
      expect(capturePreTurnChanges(dir)).toEqual([])
      fs.writeFileSync(path.join(dir, "notes.md"), "# Notes\n\n- my own edit\n")
      fs.writeFileSync(path.join(dir, "draft.py"), "print('wip')\n")
      git("mv", "old name.txt", "new name.txt")
      expect(capturePreTurnChanges(dir)).toEqual(["draft.py", "new name.txt", "notes.md"])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the verify prompt names the user's earlier changes and does not make a clean tree a requirement", () => {
    const base = {
      originalRequest: "The last commit broke a test. Fix it.",
      workdir: "/repo",
      touchedFiles: ["/repo/timesheet/durations.py"],
      snapshot: {
        isGitRepo: true,
        gitStatus: "M notes.md\n M timesheet/durations.py\n?? draft.py",
        gitDiffStat: "",
        topLevelEntries: [],
      },
      round: 1,
      maxRounds: 2,
      tmpDir: "/tmp",
    }
    const prompt = buildBlindVerifyPrompt({ ...base, preTurnChanges: ["draft.py", "notes.md"] })
    expect(prompt).toContain("Already changed before this turn began")
    expect(prompt).toContain("- notes.md")
    expect(prompt).toContain("- draft.py")
    expect(prompt).toContain("never report them as a defect")
    expect(prompt).toContain("only when the original request asks for a clean tree")
    // A clean tree used to be listed as something to verify on every run.
    expect(prompt).not.toContain("and clean-workspace constraint against")
    const without = buildBlindVerifyPrompt(base)
    expect(without).not.toContain("Already changed before this turn began")
    expect(buildBlindVerifyPrompt({ ...base, preTurnChanges: [] })).not.toContain(
      "Already changed before this turn began",
    )
  })

  test("feedback to the solver never licenses reverting the user's earlier work", () => {
    const guard = "never revert, discard or overwrite them"
    expect(formatVerifyFeedback({ findings: "1. notes.md is modified", round: 1, maxRounds: 2 })).toContain(guard)
    expect(formatVerifyFeedback({ findings: "1. notes.md is modified", round: 2, maxRounds: 2 })).toContain(guard)
    const ledger = parseVerifyLedger("R1 | tree is clean | notes.md modified | UNVERIFIED")
    expect(formatProveFeedback({ rows: ledger.rows, round: 1, maxRounds: 2 })).toContain(guard)
  })
})

// 12-19: on a 330-trial run the check sent the solver back in about four trials of five, passed or failed
// alike. Over a third of its rounds went on requirements no file can show (the time allowed for the task, which
// sources may be used), and with two rounds a turn that left none for the defects it did find.
describe("12-19: verification rounds go to defects, not to what the files cannot show", () => {
  test("the verifier is told to leave requirements about how the work is carried out out of the ledger", () => {
    const prompt = buildBlindVerifyPrompt({
      originalRequest: "Build /app/answer.py. You have 8 hours. Do not look up existing solutions online.",
      workdir: "/app",
      touchedFiles: ["/app/answer.py"],
      snapshot: { isGitRepo: false, gitStatus: "", gitDiffStat: "", topLevelEntries: ["answer.py"] },
      round: 1,
      maxRounds: MAX_VERIFY_ROUNDS,
      tmpDir: "/tmp",
    })
    expect(prompt).toContain("how the work itself is carried out")
    expect(prompt).toContain("leave it out of the ledger")
    // What the deliverable must do within a budget is still a requirement to check.
    expect(prompt).toContain("quantitative threshold, budget, tolerance")
  })

  test("a turn gets up to four verification rounds, and proof is asked for once", () => {
    expect(MAX_VERIFY_ROUNDS).toBe(4)
    expect(MAX_PROVE_ROUNDS).toBe(1)
  })

  test("nextVerifyAction sends every defect back, asks for proof once, and otherwise ends the turn", () => {
    expect(nextVerifyAction({ outcome: "fail", proveRoundsUsed: 0 })).toBe("fix")
    // A round already spent on proof never blocks a defect from going back.
    expect(nextVerifyAction({ outcome: "fail", proveRoundsUsed: MAX_PROVE_ROUNDS })).toBe("fix")
    expect(nextVerifyAction({ outcome: "prove", proveRoundsUsed: 0 })).toBe("prove")
    // Asked once already: what still cannot be confirmed is not asked for again.
    expect(nextVerifyAction({ outcome: "prove", proveRoundsUsed: MAX_PROVE_ROUNDS })).toBe("finish")
    expect(nextVerifyAction({ outcome: "pass", proveRoundsUsed: 0 })).toBe("finish")
    expect(nextVerifyAction({ outcome: "inconclusive", proveRoundsUsed: 0 })).toBe("finish")
  })
})
