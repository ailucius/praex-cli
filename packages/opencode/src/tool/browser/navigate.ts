import { Effect, Schema } from "effect"
import { Session } from "@/session/session"
import * as Access from "../../hands/access"
import { HandsError } from "../../hands/errors"
import { isLocalUrl } from "../../hands/local/address"
import { mode } from "../../hands/local/mode"
import { HANDS_OFF } from "../../hands/local/router"
import * as Tool from "../tool"
import DESCRIPTION from "./navigate.txt"
import { currentTab, isTestTab, navNonLocal, originOf, run, selectedTab, settle, short, webOrigin } from "./shared"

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
          const done = (result: { url: string; title: string }) => ({
            title: result.url,
            output: `Now at ${result.url} (${JSON.stringify(result.title)}). Use browser_read to see the page.`,
            metadata: { url: result.url },
          })
          // A local address goes to the test browser. From the user's own Chrome, or with no tab yet, it opens there in a
          // new tab, which becomes the selected one. A list that fails (Chrome not running) counts as no tab yet.
          const local = params.url !== undefined && mode().test && isLocalUrl(params.url)
          const selected = local ? yield* selectedTab(ctx).pipe(Effect.catch(() => Effect.succeed(undefined))) : undefined
          if (local && (!selected || !isTestTab(selected.tabId))) {
            yield* Access.askLook(ctx, webOrigin(params.url!), `Opens ${short(params.url!, 200)}`, { test: true })
            return done(yield* run<{ url: string; title: string }>(ctx, "tabs.open", { url: params.url }))
          }
          const tab = selected ?? (yield* currentTab(ctx))
          // A new address is judged by its own site; back, forward and reload stay on the tab's current site.
          const origin = params.url === undefined ? originOf(tab.url) : webOrigin(params.url)
          // The test browser opens local addresses only: any other one is for the user's own Chrome.
          if (params.url !== undefined && !local && isTestTab(tab.tabId))
            return yield* Effect.fail(new HandsError("failed", mode().hands ? navNonLocal(origin) : HANDS_OFF))
          const what = params.url === undefined ? `Goes ${params.action} in the tab` : `Opens ${short(params.url, 200)}`
          yield* Access.askLook(ctx, origin, what, { test: params.url === undefined ? isTestTab(tab.tabId) : local })
          return done(
            yield* run<{ url: string; title: string }>(ctx, "navigate", {
              tabId: tab.tabId,
              ...(params.url === undefined ? { action: params.action } : { url: params.url }),
            }),
          )
        }).pipe(settle(sessions, ctx)),
    }
  }),
)
