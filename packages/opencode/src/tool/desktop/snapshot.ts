import { Effect, Schema } from "effect"
import * as Tool from "../tool"
import { isHeadless } from "@/session/nudge"
import DESCRIPTION from "./snapshot.txt"
import {
  captureDesktopScreenshotPng,
  defaultCommandRunner,
  readDesktopSnapshot,
  type CommandRunner,
} from "./backend"
import { describeWindow, parseRead, readCommand } from "./linux"

export const Parameters = Schema.Struct({
  app: Schema.optional(Schema.String).annotate({
    description:
      "Linux: look at the window of this application (name or part of its title) instead of the active one. It can stay in the background.",
  }),
  include_screenshot: Schema.optional(Schema.Boolean).annotate({
    description: "Also attach a PNG screenshot of the display when visual layout is needed. Defaults to false.",
  }),
})

type DesktopSnapshotHooks = {
  platform?: NodeJS.Platform
  runner?: CommandRunner
}

let hooks: DesktopSnapshotHooks = {}
const seenSessions = new Set<string>()

export function setDesktopSnapshotHooks(next: DesktopSnapshotHooks) {
  hooks = next
  seenSessions.clear()
}

export const DesktopSnapshotTool = Tool.define<typeof Parameters, Record<string, never>, never>(
  "desktop_snapshot",
  Effect.succeed({
    description: DESCRIPTION,
    parameters: Parameters,
    execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Record<string, never>>) =>
      Effect.gen(function* () {
        if (isHeadless()) {
          return yield* Effect.fail(new Error("desktop_snapshot cannot run in headless or scheduled sessions."))
        }
        const firstUse = !seenSessions.has(ctx.sessionID)
        const wantShot = params.include_screenshot === true
        const risk = wantShot
          ? "Captures a screenshot of your desktop display"
          : firstUse
            ? "First time Praex inspects your open desktop windows this session"
            : undefined

        yield* ctx.ask({
          permission: "desktop",
          patterns: [wantShot ? "screen" : "windows"],
          // a picture shows everything on the screen, so it is asked about each time
          always: wantShot ? [] : ["windows"],
          metadata: {
            detail: wantShot ? "Inspect desktop windows and capture screenshot" : "Inspect active desktop window and UI tree",
            ...(risk ? { risk } : {}),
          },
        })
        seenSessions.add(ctx.sessionID)

        const platform = hooks.platform ?? process.platform
        const runner = hooks.runner ?? defaultCommandRunner
        const read = platform === "linux" ? parseRead(yield* Effect.promise(() => runner(readCommand(params.app?.trim()), ctx.abort))) : undefined

        const lines: string[] = [`Platform: ${platform}`]
        let app = read?.active?.app
        if (read && !read.hint) lines.push(...describeWindow(ctx.sessionID, read, params.app ? "Window" : "Active window"))
        else {
          const snap = yield* Effect.promise(() => readDesktopSnapshot(platform, runner, ctx.abort))
          app = snap.active?.app
          lines.push(
            snap.active
              ? `Active window: ${snap.active.app}${snap.active.title && snap.active.title !== snap.active.app ? ` - ${snap.active.title}` : ""}`
              : "Active window: unknown",
          )
          if (snap.windows.length > 0) {
            lines.push(`Open windows (${snap.windows.length}): ${snap.windows.join(", ")}`)
          }
          if (snap.elements.length > 0) {
            lines.push("Accessibility elements:", ...snap.elements.slice(0, 40).map((item) => `  - ${item}`))
          }
          const hint = read?.hint ?? snap.hint
          if (hint) lines.push(`Note: ${hint}`)
        }

        let attachments: Tool.ExecuteResult["attachments"]
        if (wantShot) {
          const shot = yield* Effect.promise(() => captureDesktopScreenshotPng(platform, runner, ctx.abort))
          if (shot.ok) {
            attachments = [{ type: "file" as const, mime: "image/png", url: `data:image/png;base64,${shot.base64}` }]
            lines.push("Screenshot attached.")
          } else {
            lines.push(`Screenshot unavailable: ${shot.error}`)
          }
        }

        return {
          title: app ? `Inspected ${app}` : "Desktop snapshot",
          output: lines.join("\n"),
          metadata: {},
          ...(attachments ? { attachments } : {}),
        }
      }).pipe(Effect.orDie),
  }),
)
