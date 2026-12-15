import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  clampPilotHeight,
  computePilotBounds,
  encodePilotSessionHref,
  formatScheduleCommand,
  normalizePilotContextCapture,
  PILOT_DEFAULT_HEIGHT,
  PILOT_MAX_CLIPBOARD_CHARS,
  PILOT_MAX_HEIGHT,
  PILOT_MAX_WINDOWS,
  PILOT_MIN_HEIGHT,
  PILOT_WIDTH,
  resolvePraexSkillsRoot,
  savePilotSchedule,
  savePilotSkill,
  shouldUsePilotForQuickLauncher,
  slugifySkillName,
} from "./pilot-hud"

describe("Pilot HUD geometry", () => {
  test("clamps height safely including NaN and Infinity", () => {
    expect(clampPilotHeight(Number.NaN)).toBe(PILOT_DEFAULT_HEIGHT)
    expect(clampPilotHeight(Number.POSITIVE_INFINITY)).toBe(PILOT_DEFAULT_HEIGHT)
    expect(clampPilotHeight(10)).toBe(PILOT_MIN_HEIGHT)
    expect(clampPilotHeight(2000)).toBe(PILOT_MAX_HEIGHT)
    expect(clampPilotHeight(340.4)).toBe(340)
  })

  test("centers HUD near the top of standard displays and clamps safely on small screens", () => {
    const desktop = computePilotBounds({ x: 0, y: 0, width: 1920, height: 1080 }, 160)
    expect(desktop.width).toBe(PILOT_WIDTH)
    expect(desktop.height).toBe(160)
    expect(desktop.x).toBe((1920 - PILOT_WIDTH) / 2)
    expect(desktop.y).toBe(120)

    const tiny = computePilotBounds({ x: 100, y: 40, width: 500, height: 300 }, 550)
    expect(tiny.width).toBe(476)
    expect(tiny.height).toBe(268)
    expect(tiny.x).toBe(112)
    expect(tiny.y).toBeGreaterThanOrEqual(52)
    expect(tiny.y + tiny.height).toBeLessThanOrEqual(340)
  })
})

describe("Pilot skill saving", () => {
  test("slugifies names strictly and rejects empty/punctuation-only names", () => {
    expect(slugifySkillName("  Daily PR Triage! ")).toBe("daily-pr-triage")
    expect(slugifySkillName("../evil/path")).toBe("evil-path")
    expect(slugifySkillName("!!!")).toBe("")
  })

  test("writes valid SKILL.md and refuses silent overwrite unless overwrite=true", () => {
    const dir = mkdtempSync(join(tmpdir(), "praex-pilot-skill-"))
    try {
      const first = savePilotSkill(
        {
          name: "Bug Repro Helper",
          description: "Captures repro steps\nand writes a clean summary",
          prompt: "Inspect the attached screen and list exact reproduction steps.",
        },
        { skillsRoot: dir },
      )
      expect(first.ok).toBe(true)
      if (!first.ok) return
      expect(first.slug).toBe("bug-repro-helper")
      expect(first.path).toBe(join(dir, "bug-repro-helper", "SKILL.md"))
      const content = readFileSync(first.path, "utf8")
      expect(content).toContain("name: bug-repro-helper")
      expect(content).toContain('description: "Captures repro steps and writes a clean summary"')
      expect(content).toContain("Inspect the attached screen and list exact reproduction steps.")

      // Never silently overwrites existing skill
      const second = savePilotSkill(
        { name: "Bug Repro Helper", prompt: "Different body" },
        { skillsRoot: dir },
      )
      expect(second.ok).toBe(false)
      if (second.ok) return
      expect(second.exists).toBe(true)
      expect(readFileSync(first.path, "utf8")).toContain("exact reproduction steps")

      // Explicit overwrite updates the file
      const third = savePilotSkill(
        { name: "Bug Repro Helper", prompt: "Updated body", overwrite: true },
        { skillsRoot: dir },
      )
      expect(third.ok).toBe(true)
      expect(readFileSync(first.path, "utf8")).toContain("Updated body")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("resolves XDG_CONFIG_HOME when absolute, else ~/.config/praex/skills", () => {
    expect(resolvePraexSkillsRoot({ XDG_CONFIG_HOME: "/custom/cfg" }, "/home/alice")).toBe("/custom/cfg/praex/skills")
    expect(resolvePraexSkillsRoot({}, "/home/alice")).toBe("/home/alice/.config/praex/skills")
  })
})

describe("Pilot schedule creation", () => {
  test("validates schedule inputs and invokes praex schedule add with safe array arguments", async () => {
    const calls: Array<{ bin: string; args: string[]; cwd: string }> = []
    const ok = await savePilotSchedule(
      { prompt: "Check failing tests", at: "weekdays 09:00", directory: "/repo/app", name: "Morning Check" },
      {
        bin: "/usr/local/bin/praex",
        run: async (bin, args, cwd) => {
          calls.push({ bin, args, cwd })
          return { code: 0, stdout: "Scheduled morning-check: weekdays at 09:00.\nNext run: tomorrow at 09:00.", stderr: "" }
        },
      },
    )
    expect(ok.ok).toBe(true)
    expect(ok.message).toBe("Scheduled morning-check: weekdays at 09:00.")
    expect(calls).toEqual([
      {
        bin: "/usr/local/bin/praex",
        args: ["schedule", "add", "Check failing tests", "--at", "weekdays 09:00", "--name", "morning-check"],
        cwd: "/repo/app",
      },
    ])

    const rejectedShip = await savePilotSchedule({ prompt: "/ship fix", at: "daily 09:00", directory: "/repo/app" })
    expect(rejectedShip.ok).toBe(false)
    expect(rejectedShip.message).toContain("/ship")

    const rejectedAt = await savePilotSchedule({ prompt: "run tests", at: "daily; rm -rf /", directory: "/repo/app" })
    expect(rejectedAt.ok).toBe(false)

    const missingBin = await savePilotSchedule(
      { prompt: "run tests", at: "every 6h", directory: "/repo/app" },
      { run: async () => ({ code: 127, stdout: "", stderr: "spawn praex ENOENT" }) },
    )
    expect(missingBin.ok).toBe(false)
    expect(missingBin.command).toBe(formatScheduleCommand({ prompt: "run tests", at: "every 6h", directory: "/repo/app" }))

    const withModelCalls: string[][] = []
    const withModel = await savePilotSchedule(
      { prompt: "run lint", at: "daily 09:00", directory: "/repo/app", name: "Lint", model: "praex/faber-iii" },
      {
        run: async (_bin, args) => {
          withModelCalls.push(args)
          return { code: 0, stdout: "Scheduled lint.", stderr: "" }
        },
      },
    )
    expect(withModel.ok).toBe(true)
    expect(withModelCalls[0]).toEqual([
      "schedule",
      "add",
      "run lint",
      "--at",
      "daily 09:00",
      "--name",
      "lint",
      "--model",
      "praex/faber-iii",
    ])
    expect(withModel.command).toContain('--model "praex/faber-iii"')
  })
})

describe("Pilot context normalization and session routing", () => {
  test("filters Praex own windows, bounds window count and clipboard length", () => {
    const rawWindows = [
      { id: "w0", name: "Praex", thumbnailDataUrl: "data:image/png;base64,AAA" },
      { id: "w1", name: "Praex Pilot", thumbnailDataUrl: "data:image/png;base64,AAA" },
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: `app-${idx}`,
        name: `App Window ${idx}`,
        thumbnailDataUrl: `data:image/png;base64,IMG${idx}`,
      })),
    ]
    const snapshot = normalizePilotContextCapture({
      screen: { dataUrl: "data:image/png;base64,SCREEN", width: 1920, height: 1080, displayName: "Display 1" },
      windows: rawWindows,
      clipboardText: "x".repeat(PILOT_MAX_CLIPBOARD_CHARS + 500),
      clipboardImage: null,
      now: 123456,
    })
    expect(snapshot.windows).toHaveLength(PILOT_MAX_WINDOWS)
    expect(snapshot.windows[0]?.name).toBe("App Window 0")
    expect(snapshot.clipboardText?.length).toBe(PILOT_MAX_CLIPBOARD_CHARS)
    expect(snapshot.capturedAt).toBe(123456)
  })

  test("encodes session route matching @opencode-ai/core base64url and honors PRAEX_PILOT_DISABLED", () => {
    const dir = "/home/user/my project"
    const expected = Buffer.from(dir, "utf8").toString("base64url")
    expect(encodePilotSessionHref(dir, "ses_123")).toBe(`/${expected}/session/ses_123`)
    expect(encodePilotSessionHref(dir)).toBe(`/${expected}/session`)
    expect(encodePilotSessionHref("")).toBeUndefined()
    expect(shouldUsePilotForQuickLauncher({})).toBe(true)
    expect(shouldUsePilotForQuickLauncher({ PRAEX_PILOT_DISABLED: "1" })).toBe(false)
  })
})
