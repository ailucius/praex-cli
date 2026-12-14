import { existsSync, mkdirSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { Effect, Schema } from "effect"
import * as Tool from "../tool"
import { isHeadless } from "@/session/nudge"
import DESCRIPTION from "./record.txt"
import { buildRecordCommand, clampRecordDuration, defaultCommandRunner, type CommandRunner } from "./backend"

export const Parameters = Schema.Struct({
  duration_seconds: Schema.optional(Schema.Number).annotate({
    description: "Recording duration in seconds (clamped to 1 to 15 seconds, default 5).",
  }),
  label: Schema.optional(Schema.String).annotate({
    description: "Optional short filename slug for the clip, e.g. bug-repro.",
  }),
})

type DesktopRecordHooks = {
  platform?: NodeJS.Platform
  runner?: CommandRunner
  outDir?: string
  env?: Record<string, string | undefined>
}

let hooks: DesktopRecordHooks = {}

export function setDesktopRecordHooks(next: DesktopRecordHooks) {
  hooks = next
}

export const DesktopRecordTool = Tool.define<typeof Parameters, { path?: string; durationSeconds: number }, never>(
  "desktop_record",
  Effect.succeed({
    description: DESCRIPTION,
    parameters: Parameters,
    execute: (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context<{ path?: string; durationSeconds: number }>,
    ) =>
      Effect.gen(function* () {
        if (isHeadless()) {
          return yield* Effect.fail(new Error("desktop_record cannot run in headless or scheduled sessions."))
        }

        const duration = clampRecordDuration(params.duration_seconds)
        yield* ctx.ask({
          permission: "desktop_act",
          patterns: ["screen_record"],
          always: [],
          metadata: {
            detail: `Record screen video for ${duration}s`,
            risk: `Records your desktop screen to an MP4 clip for ${duration} seconds`,
          },
        })

        const outDir = hooks.outDir ?? join(tmpdir(), "praex-clips")
        mkdirSync(outDir, { recursive: true })
        const slug =
          (params.label ?? "clip")
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 32) || "clip"
        const outPath = join(outDir, `${slug}-${randomUUID().slice(0, 8)}.mp4`)

        const platform = hooks.platform ?? process.platform
        const runner = hooks.runner ?? defaultCommandRunner
        const spec = buildRecordCommand(platform, outPath, duration, hooks.env ?? process.env)
        const res = yield* Effect.promise(() => runner(spec, ctx.abort))

        // wf-recorder exits 124 when stopped cleanly by GNU `timeout`
        const okExit = res.code === 0 || (spec.bin === "timeout" && res.code === 124)
        if (!okExit) {
          const hint =
            res.code === 127
              ? `Install "${spec.bin === "timeout" ? "wf-recorder" : "ffmpeg"}" to record short screen clips.`
              : res.stderr.trim() || `Recording failed with exit code ${res.code}.`
          return yield* Effect.fail(new Error(`Screen recording failed: ${hint}`))
        }

        const sizeBytes = existsSync(outPath) ? statSync(outPath).size : 0
        return {
          title: `Recorded ${duration}s clip`,
          output: `Recorded ${duration}s screen clip to ${outPath}${sizeBytes > 0 ? ` (${Math.round(sizeBytes / 1024)} KB)` : ""}.`,
          metadata: { path: outPath, durationSeconds: duration },
        }
      }).pipe(Effect.orDie),
  }),
)
