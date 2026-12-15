import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  parseSkillMarkdown,
  parseStoredHomeThread,
  PROACTIVE_WATCHER_PRESETS,
  readActiveSchedules,
  readLocalMinis,
  readMemorySummary,
  readPilotContinuitySnapshot,
  readRecentBriefRuns,
  savePilotMini,
} from "./pilot-continuity"

describe("Pilot Home thread persistence", () => {
  test("parses valid JSON strings and objects, rejecting corrupted or incomplete values", () => {
    expect(
      parseStoredHomeThread(JSON.stringify({ sessionID: "ses_home", directory: "/repo/app", updatedAt: 42 })),
    ).toEqual({
      sessionID: "ses_home",
      directory: "/repo/app",
      updatedAt: 42,
    })
    expect(parseStoredHomeThread({ sessionID: "ses_2", directory: "/tmp" })?.sessionID).toBe("ses_2")
    expect(parseStoredHomeThread("{bad json")).toBeNull()
    expect(parseStoredHomeThread({ sessionID: "", directory: "/repo" })).toBeNull()
    expect(parseStoredHomeThread(null)).toBeNull()
  })
})

describe("Pilot proactive briefs, local memory, and Portable Local Minis", () => {
  test("parses recent runs.jsonl newest-first while skipping malformed lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "praex-pilot-runs-"))
    try {
      const file = join(dir, "runs.jsonl")
      writeFileSync(
        file,
        [
          JSON.stringify({
            name: "morning-brief",
            started: 1000,
            ended: 1500,
            result: "ok",
            sessionID: "ses_old",
            branch: null,
            filesChanged: 0,
            summary: "Older brief",
          }),
          "{torn line",
          JSON.stringify({
            name: "ci-pr-watcher",
            started: 2000,
            ended: 2300,
            result: "failed",
            sessionID: "ses_new",
            branch: "praex/schedule/ci-pr-watcher/x",
            filesChanged: 1,
            summary: "PR #12 failing typecheck",
          }),
        ].join("\n"),
        "utf8",
      )
      const runs = readRecentBriefRuns(file, 5)
      expect(runs).toHaveLength(2)
      expect(runs[0]?.name).toBe("ci-pr-watcher")
      expect(runs[0]?.result).toBe("failed")
      expect(runs[1]?.name).toBe("morning-brief")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("reads active schedules, memory titles, and SKILL.md Local Minis cleanly", () => {
    const root = mkdtempSync(join(tmpdir(), "praex-pilot-cont-"))
    try {
      const cfg = join(root, "config")
      const data = join(root, "data")
      const skills = join(cfg, "skills")
      const mem = join(data, "memory")
      mkdirSync(join(skills, "morning-brief"), { recursive: true })
      mkdirSync(join(skills, "plain-helper"), { recursive: true })
      mkdirSync(join(data, "schedule"), { recursive: true })
      mkdirSync(mem, { recursive: true })

      writeFileSync(
        join(cfg, "schedules.json"),
        JSON.stringify({
          version: 1,
          schedules: [{ name: "morning-brief", at: "weekdays 08:30", dir: "/repo/app", prompt: "Brief me" }],
        }),
      )
      writeFileSync(
        join(mem, "MEMORY.md"),
        "# Memory\n\n- [About Davor](about-davor.md)\n- [Coding Preferences](coding-preferences.md)\n",
      )
      writeFileSync(
        join(skills, "morning-brief", "SKILL.md"),
        '---\nname: morning-brief\ndescription: "Daily weekday brief"\nmini: true\nschedule: "weekdays 08:30"\nfolder: "/repo/app"\nscope: read-only\n---\n\nSummarize repo changes.\n',
      )
      writeFileSync(
        join(skills, "plain-helper", "SKILL.md"),
        '---\nname: plain-helper\ndescription: "Plain skill"\n---\n\nHelp with docs.\n',
      )

      expect(readActiveSchedules(join(cfg, "schedules.json"))).toHaveLength(1)
      expect(readMemorySummary(mem)).toEqual({
        dir: mem,
        count: 2,
        titles: ["About Davor", "Coding Preferences"],
      })

      const minis = readLocalMinis(skills)
      expect(minis).toHaveLength(2)
      // Explicit Mini sorts before plain skill
      expect(minis[0]?.slug).toBe("morning-brief")
      expect(minis[0]?.mini).toBe(true)
      expect(minis[0]?.scope).toBe("read-only")
      expect(minis[0]?.schedule).toBe("weekdays 08:30")
      expect(minis[0]?.folder).toBe("/repo/app")
      expect(minis[1]?.slug).toBe("plain-helper")
      expect(minis[1]?.mini).toBe(false)

      const snap = readPilotContinuitySnapshot({
        homeThread: { sessionID: "ses_1", directory: "/repo/app", updatedAt: 99 },
        configRoot: cfg,
        dataRoot: data,
        skillsRoot: skills,
      })
      expect(snap.homeThread?.sessionID).toBe("ses_1")
      expect(snap.presets).toHaveLength(PROACTIVE_WATCHER_PRESETS.length)
      expect(snap.minis).toHaveLength(2)
      expect(snap.memory.count).toBe(2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("savePilotMini writes portable SKILL.md frontmatter, refuses silent overwrite, and wires optional schedule", async () => {
    const root = mkdtempSync(join(tmpdir(), "praex-pilot-mini-"))
    try {
      const schedCalls: Array<{ bin: string; args: string[]; cwd: string }> = []
      const res = await savePilotMini(
        {
          name: "Morning Brief",
          description: "Daily check",
          prompt: "Inspect git status and PRs.",
          scope: "read-only",
          schedule: "weekdays 08:30",
          folder: "/repo/app",
        },
        {
          skillsRoot: root,
          bin: "/usr/local/bin/praex",
          runSchedule: async (bin, args, cwd) => {
            schedCalls.push({ bin, args, cwd })
            return { code: 0, stdout: "Scheduled morning-brief: weekdays at 08:30.", stderr: "" }
          },
        },
      )

      expect(res.skill.ok).toBe(true)
      expect(res.schedule?.ok).toBe(true)
      expect(schedCalls).toHaveLength(1)
      expect(schedCalls[0]?.args).toEqual([
        "schedule",
        "add",
        "Inspect git status and PRs.",
        "--at",
        "weekdays 08:30",
        "--name",
        "morning-brief",
      ])

      if (!res.skill.ok) return
      const md = readFileSync(res.skill.path, "utf8")
      const parsed = parseSkillMarkdown(md)
      expect(parsed?.meta.mini).toBe("true")
      expect(parsed?.meta.scope).toBe("read-only")
      expect(parsed?.meta.schedule).toBe("weekdays 08:30")
      expect(parsed?.meta.folder).toBe("/repo/app")

      // Silent overwrite refused without invoking scheduler
      const dup = await savePilotMini(
        { name: "Morning Brief", prompt: "Other prompt", schedule: "daily 09:00", folder: "/repo/app" },
        {
          skillsRoot: root,
          runSchedule: async () => {
            throw new Error("should not run schedule when skill overwrite is blocked")
          },
        },
      )
      expect(dup.skill.ok).toBe(false)
      expect(dup.schedule).toBeUndefined()

      // Mini with optional model serializes model to SKILL.md, parses it via readLocalMinis, and passes --model to schedule add
      const modelCalls: Array<{ bin: string; args: string[]; cwd: string }> = []
      const withModel = await savePilotMini(
        {
          name: "Fast Watcher",
          description: "Quick local check",
          prompt: "Check open PRs.",
          scope: "read-only",
          schedule: "every 4h",
          folder: "/repo/app",
          model: "praex/velox-iv",
        },
        {
          skillsRoot: root,
          bin: "/usr/local/bin/praex",
          runSchedule: async (bin, args, cwd) => {
            modelCalls.push({ bin, args, cwd })
            return { code: 0, stdout: "Scheduled fast-watcher.", stderr: "" }
          },
        },
      )
      expect(withModel.skill.ok).toBe(true)
      expect(withModel.schedule?.ok).toBe(true)
      expect(modelCalls[0]?.args).toEqual([
        "schedule",
        "add",
        "Check open PRs.",
        "--at",
        "every 4h",
        "--name",
        "fast-watcher",
        "--model",
        "praex/velox-iv",
      ])
      const loaded = readLocalMinis(root)
      expect(loaded.find((m) => m.slug === "fast-watcher")?.model).toBe("praex/velox-iv")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
