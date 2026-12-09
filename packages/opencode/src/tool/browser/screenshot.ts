import { Effect, Schema } from "effect"
import { Session } from "@/session/session"
import * as Access from "../../hands/access"
import * as Tool from "../tool"
import DESCRIPTION from "./screenshot.txt"
import { currentTab, isTestTab, originOf, runOn, settle } from "./shared"

export const Parameters = Schema.Struct({})

export const BrowserScreenshotTool = Tool.define<typeof Parameters, Record<string, never>, Session.Service>(
  "browser_screenshot",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (_params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Record<string, never>>) =>
        Effect.gen(function* () {
          const tab = yield* currentTab(ctx)
          yield* Access.askLook(ctx, originOf(tab.url), "Takes a screenshot of the tab", { test: isTestTab(tab.tabId) })
          const { png } = yield* runOn<{ png: string }>(ctx, tab, "screenshot")
          return {
            title: "Screenshot",
            output: "Screenshot taken. If you cannot see images, use browser_read instead.",
            metadata: {},
            attachments: [{ type: "file" as const, mime: "image/png", url: `data:image/png;base64,${png}` }],
          }
        }).pipe(settle(sessions, ctx)),
    }
  }),
)
