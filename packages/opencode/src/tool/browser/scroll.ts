import { Effect, Schema } from "effect"
import { Session } from "@/session/session"
import * as Access from "../../hands/access"
import * as Tool from "../tool"
import DESCRIPTION from "./scroll.txt"
import { currentTab, isTestTab, originOf, runOn, settle } from "./shared"

export const Parameters = Schema.Struct({
  ref: Schema.optional(Schema.String).annotate({ description: "Element to bring into view, from browser_read" }),
  direction: Schema.optional(Schema.Literals(["up", "down"])).annotate({ description: "Scroll the page up or down" }),
})

export const BrowserScrollTool = Tool.define<typeof Parameters, Record<string, never>, Session.Service>(
  "browser_scroll",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Record<string, never>>) =>
        Effect.gen(function* () {
          if (params.ref === undefined && params.direction === undefined)
            return yield* Effect.fail(new Error("Give a ref, or a direction of up or down."))
          const tab = yield* currentTab(ctx)
          yield* Access.askLook(
            ctx,
            originOf(tab.url),
            params.ref ? "Scrolls an element into view" : `Scrolls ${params.direction}`,
            { test: isTestTab(tab.tabId) },
          )
          yield* runOn(ctx, tab, "scroll", params.ref === undefined ? { direction: params.direction } : { ref: params.ref })
          return { title: "Scrolled", output: "Scrolled. Read the page again: refs and text may have changed.", metadata: {} }
        }).pipe(settle(sessions, ctx)),
    }
  }),
)
