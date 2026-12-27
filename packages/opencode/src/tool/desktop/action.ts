import { Effect, Schema } from "effect"
import * as Tool from "../tool"
import { isHeadless } from "@/session/nudge"
import DESCRIPTION from "./action.txt"
import {
  allowableApp,
  buildActionCommand,
  defaultCommandRunner,
  isBlockedTargetWindow,
  parseActiveWindowMatch,
  readDesktopSnapshot,
  validateDesktopAction,
  type CommandRunner,
} from "./backend"
import { actCommand, describeWindow, known, list, offLimits, parseAct, type LinuxDone } from "./linux"

export const Parameters = Schema.Struct({
  action: Schema.Literals([
    "click",
    "double_click",
    "right_click",
    "type",
    "key",
    "scroll",
    "focus_app",
    "open_app",
    "press",
    "fill",
  ]).annotate({ description: "Single desktop action to perform." }),
  element: Schema.optional(Schema.String).annotate({
    description: 'Element id from desktop_snapshot, e.g. "e12" (for action=press or fill, Linux).',
  }),
  x: Schema.optional(Schema.Number).annotate({ description: "Screen X coordinate in pixels for click or scroll." }),
  y: Schema.optional(Schema.Number).annotate({ description: "Screen Y coordinate in pixels for click or scroll." }),
  text: Schema.optional(Schema.String).annotate({ description: "Text to type (for action=type), or the whole new text of a field (for action=fill)." }),
  key: Schema.optional(Schema.String).annotate({
    description: 'Key or shortcut (for action=key), e.g. "Return", "Tab", "cmd+c", "ctrl+l".',
  }),
  delta_y: Schema.optional(Schema.Number).annotate({
    description: "Scroll wheel delta lines (for action=scroll, -20 to 20, negative scrolls down).",
  }),
  app: Schema.optional(Schema.String).annotate({
    description: "Application name (for action=focus_app or open_app).",
  }),
  expected_window: Schema.optional(Schema.String).annotate({
    description:
      "Expected active window title or app substring. Praex checks the active window first and aborts safely if focus changed.",
  }),
})

type DesktopActionHooks = {
  platform?: NodeJS.Platform
  runner?: CommandRunner
}

let hooks: DesktopActionHooks = {}

export function setDesktopActionHooks(next: DesktopActionHooks) {
  hooks = next
}

type Summary = { pattern: string; detail: string; risk: string }

function summarizeAction(params: Schema.Schema.Type<typeof Parameters>): Summary {
  const target = params.expected_window?.trim() || params.app?.trim() || "active desktop window"
  switch (params.action) {
    case "click":
      return {
        pattern: target,
        detail: `Click at (${params.x}, ${params.y}) in ${target}`,
        risk: `Moves your cursor and clicks (${params.x}, ${params.y}) in ${target}`,
      }
    case "double_click":
      return {
        pattern: target,
        detail: `Double-click at (${params.x}, ${params.y}) in ${target}`,
        risk: `Moves your cursor and double-clicks (${params.x}, ${params.y}) in ${target}`,
      }
    case "right_click":
      return {
        pattern: target,
        detail: `Right-click at (${params.x}, ${params.y}) in ${target}`,
        risk: `Moves your cursor and right-clicks (${params.x}, ${params.y}) in ${target}`,
      }
    case "type": {
      const preview = (params.text ?? "").slice(0, 48).replace(/\s+/g, " ")
      return {
        pattern: target,
        detail: `Type "${preview}" in ${target}`,
        risk: `Types text into ${target}`,
      }
    }
    case "key":
      return {
        pattern: target,
        detail: `Press ${params.key} in ${target}`,
        risk: `Sends key "${params.key}" to ${target}`,
      }
    case "scroll":
      return {
        pattern: target,
        detail: `Scroll (${params.delta_y ?? -3}) in ${target}`,
        risk: `Scrolls in ${target}`,
      }
    case "focus_app":
      return {
        pattern: params.app ?? target,
        detail: `Focus application ${params.app}`,
        risk: `Brings ${params.app} to the foreground`,
      }
    case "open_app":
      return {
        pattern: params.app ?? target,
        detail: `Open application ${params.app}`,
        risk: `Launches ${params.app} on your desktop`,
      }
    case "press":
    case "fill":
      return { pattern: target, detail: `${params.action} ${params.element}`, risk: `Acts on ${params.element}` }
  }
}

/** What the model gets after an action through the accessibility service: the window as it is now. */
function afterwards(sessionID: string, app: string, done: Extract<LinuxDone, { ok: true }>): string[] {
  if (done.menu) {
    const known = { app, title: "" }
    return ["Its items (nothing opened on the screen):", ...list(sessionID, known, done.menu, true).map((line) => `  ${line}`)]
  }
  return [
    ...(done.slow ? [`${app} has not answered yet, which is normal when a button opens a dialog.`] : []),
    ...(done.after ? describeWindow(sessionID, done.after) : ["Its window has not appeared yet. Look with desktop_snapshot."]),
  ]
}

export const DesktopActionTool = Tool.define<typeof Parameters, Record<string, never>, never>(
  "desktop_action",
  Effect.succeed({
    description: DESCRIPTION,
    parameters: Parameters,
    execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Record<string, never>>) =>
      Effect.gen(function* () {
        if (isHeadless()) {
          return yield* Effect.fail(new Error("desktop_action cannot run in headless or scheduled sessions."))
        }

        const validated = validateDesktopAction(params)
        if (!validated.ok) {
          return yield* Effect.fail(new Error(validated.error))
        }
        const normalized = validated.normalized

        const platform = hooks.platform ?? process.platform
        const runner = hooks.runner ?? defaultCommandRunner

        const approve = (summary: Summary, always: string[]) =>
          ctx.ask({
            permission: "desktop_act",
            patterns: always.length ? always : [summary.pattern],
            always,
            metadata: { detail: summary.detail, risk: summary.risk },
          })

        // press and fill work on the element itself: no cursor, no focus, and the window can stay in the background.
        // The helper checks again that the same element is still there, so a window that changed is not pressed blindly.
        if (normalized.action === "press" || normalized.action === "fill") {
          if (platform !== "linux") {
            return yield* Effect.fail(new Error(`${normalized.action} works on Linux for now. Use click and type here.`))
          }
          const id = normalized.element ?? ""
          const target = known(ctx.sessionID, id)
          if (!target) {
            return yield* Effect.fail(new Error(`${id} is not in the last desktop_snapshot. Take a new one.`))
          }
          const blocked = offLimits(target)
          if (blocked) return yield* Effect.fail(new Error(`Refused: ${blocked}.`))
          const { path, role, name } = target.item
          const text = normalized.text ?? ""
          const what = name ? `"${name}"` : `the ${role}`
          const preview = text.slice(0, 80).replace(/\s+/g, " ") + (text.length > 80 ? "..." : "")
          const summary =
            normalized.action === "press"
              ? { pattern: target.app, detail: `Press ${role} ${what} in ${target.app}`, risk: `Presses ${what} in ${target.app}` }
              : { pattern: target.app, detail: `Fill ${what} in ${target.app} with "${preview}"`, risk: `Replaces the text of ${what} in ${target.app}` }
          yield* approve(summary, allowableApp(target.app, { ...normalized, button: name }))
          const command = actCommand(
            normalized.action === "press" ? { action: "press", path, role, name } : { action: "fill", path, role, name, text },
          )
          const done = parseAct(yield* Effect.promise(() => runner(command, ctx.abort)))
          if (!done.ok) return yield* Effect.fail(new Error(`${summary.detail} failed: ${done.error}`))
          return {
            title: summary.detail,
            output: [`Completed: ${summary.detail}.`, ...afterwards(ctx.sessionID, target.app, done)].join("\n"),
            metadata: {},
          }
        }

        // Before asking or acting on pointer/keyboard input, inspect the live active window so Praex never clicks
        // into a blocked window (password managers, OS auth prompts, CAPTCHAs) or the wrong app after a focus switch.
        let active: string | undefined
        if (normalized.action !== "focus_app" && normalized.action !== "open_app") {
          const snap = yield* Effect.promise(() => readDesktopSnapshot(platform, runner, ctx.abort))
          active = snap.active?.app
          if (snap.active) {
            const label = `${snap.active.app} ${snap.active.title}`.trim()
            const blocked = isBlockedTargetWindow(label)
            if (blocked) {
              return yield* Effect.fail(new Error(`Refused: active window "${label}" is blocked (${blocked}).`))
            }
          }
          if (normalized.expected_window && !parseActiveWindowMatch(snap.active, normalized.expected_window)) {
            const actual = snap.active ? `${snap.active.app} (${snap.active.title})` : "unknown"
            return yield* Effect.fail(
              new Error(
                `Aborted safely: expected active window matching "${normalized.expected_window}", but active window is "${actual}".`,
              ),
            )
          }
        }

        const summary = summarizeAction(normalized)
        yield* approve(summary, allowableApp(active, normalized))

        // Linux: started by the name in the menu, and its window is described. Without the bindings: gtk-launch, below.
        if (platform === "linux" && normalized.action === "open_app") {
          const app = normalized.app ?? ""
          const done = parseAct(yield* Effect.promise(() => runner(actCommand({ action: "open", app }), ctx.abort)))
          if (done.ok) {
            return {
              title: summary.detail,
              output: [`Completed: ${summary.detail}.`, ...afterwards(ctx.sessionID, app, done)].join("\n"),
              metadata: {},
            }
          }
          if (!done.missing) return yield* Effect.fail(new Error(`${summary.detail} failed: ${done.error}`))
        }

        // Re-verify expected_window right after user approval in case focus shifted while waiting on the prompt.
        if (normalized.expected_window && normalized.action !== "focus_app" && normalized.action !== "open_app") {
          const afterApproval = yield* Effect.promise(() => readDesktopSnapshot(platform, runner, ctx.abort))
          if (!parseActiveWindowMatch(afterApproval.active, normalized.expected_window)) {
            const actual = afterApproval.active
              ? `${afterApproval.active.app} (${afterApproval.active.title})`
              : "unknown"
            return yield* Effect.fail(
              new Error(
                `Aborted safely after approval: active window changed to "${actual}" instead of "${normalized.expected_window}".`,
              ),
            )
          }
        }

        const spec = buildActionCommand(platform, normalized)
        const res = yield* Effect.promise(() => runner(spec, ctx.abort))
        if (res.code !== 0) {
          const hint =
            platform === "darwin"
              ? "Check macOS Accessibility permission in System Settings > Privacy & Security."
              : platform === "linux"
                ? `Command "${spec.bin}" failed. Install xdotool/wmctrl (X11/XWayland) or prefer CLI/browser tools.`
                : `Command "${spec.bin}" failed.`
          return yield* Effect.fail(new Error(`${summary.detail} failed: ${res.stderr.trim() || hint}`))
        }

        return {
          title: summary.detail,
          output: `Completed: ${summary.detail}.`,
          metadata: {},
        }
      }).pipe(Effect.orDie),
  }),
)
