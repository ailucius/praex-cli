import { Effect, Schema } from "effect"
import { Session } from "@/session/session"
import * as Access from "../../hands/access"
import * as Tool from "../tool"
import DESCRIPTION from "./navigate.txt"
import { currentTab, originOf, run, settle, short, webOrigin } from "./shared"

export const Parameters = Schema.Struct({
  url: Schema.optional(Schema.String).annotate({ description: "Address to go to (http or https)" }),
  action: Schema.optional(Schema.Literals(["back", "forward", "reload"])).annotate({
    description: "Go back or forward in the tab's history, or reload it",
  }),
})

type Metadata = { url?: string }

export const BrowserNavigateTool = Tool.define<typeof Parameters, Metadata, Session.Service>(
  "browser_navigate",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          if (params.url === undefined && params.action === undefined)
            return yield* Effect.fail(new Error("Give a url, or an action of back, forward or reload."))
          const tab = yield* currentTab(ctx)
          // A new address is judged by its own site; back, forward and reload stay on the tab's current site.
          const origin = params.url === undefined ? originOf(tab.url) : webOrigin(params.url)
          const what = params.url === undefined ? `Goes ${params.action} in the tab` : `Opens ${short(params.url, 200)}`
          yield* Access.askLook(ctx, origin, what)
          const result = yield* run<{ url: string; title: string }>(ctx, "navigate", {
            tabId: tab.tabId,
            ...(params.url === undefined ? { action: params.action } : { url: params.url }),
          })
          return {
            title: result.url,
            output: `Now at ${result.url} (${JSON.stringify(result.title)}). Use browser_read to see the page.`,
            metadata: { url: result.url },
          }
        }).pipe(settle(sessions, ctx)),
    }
  }),
)
