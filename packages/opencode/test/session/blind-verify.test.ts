import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import {
  MAX_VERIFY_ROUNDS,
  buildBlindVerifyPrompt,
  collectTouchedFiles,
  collectWorkspaceSnapshot,
  extractOriginalRequest,
  formatVerifyFeedback,
  parseVerifyVerdict,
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
    expect(prompt).toContain("round 1 of 2")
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
})
