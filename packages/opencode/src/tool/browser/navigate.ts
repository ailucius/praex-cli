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
  view: Schema.optional(Schema.Literals(["phone", "desktop"])).annotate({
    description: "Test browser only: show pages at phone size (390x844, touch) or back at desktop size. The tab keeps it.",
  }),
  speed: Schema.optional(Schema.Boolean).annotate({
    description: "Test browser only: load the page once more without its cache and say how fast it is and what slows it down",
  }),
})

type Metadata = { url?: string }

const TEST_ONLY =
  "The phone and desktop views and the speed check are for local addresses, which open in the test browser. Leave view and speed out here."

type Result = { url: string; title: string; speed?: string }

export const BrowserNavigateTool = Tool.define<typeof Parameters, Metadata, Session.Service>(
  "browser_navigate",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const { view } = params
          const extra = { ...(view ? { view } : {}), ...(params.speed ? { speed: true } : {}) }
          const testOnly = view !== undefined || params.speed === true
          if (params.url === undefined && params.action === undefined && !testOnly)
            return yield* Effect.fail(new Error("Give a url, or an action of back, forward or reload."))
          const action = params.action ?? "reload" // only a view or a speed check: the same page again
          const done = (result: Result) => ({
            title: result.url,
            output: `Now at ${result.url} (${JSON.stringify(result.title)})${view ? `, ${view} view` : ""}. Use browser_read to see the page.${result.speed ? `\n\n${result.speed}` : ""}`,
            metadata: { url: result.url },
          })
          // A local address goes to the test browser. From the user's own Chrome, or with no tab yet, it opens there in a
          // new tab, which becomes the selected one. A list that fails (Chrome not running) counts as no tab yet.
          const local = params.url !== undefined && mode().test && isLocalUrl(params.url)
          const selected = local ? yield* selectedTab(ctx).pipe(Effect.catch(() => Effect.succeed(undefined))) : undefined
          if (local && (!selected || !isTestTab(selected.tabId))) {
            yield* Access.askLook(ctx, webOrigin(params.url!), `Opens ${short(params.url!, 200)}`, { test: true })
            return done(yield* run<Result>(ctx, "tabs.open", { url: params.url, ...extra }))
          }
          const tab = selected ?? (yield* currentTab(ctx))
          // A new address is judged by its own site; back, forward and reload stay on the tab's current site.
          const origin = params.url === undefined ? originOf(tab.url) : webOrigin(params.url)
          // The test browser opens local addresses only: any other one is for the user's own Chrome.
          if (params.url !== undefined && !local && isTestTab(tab.tabId))
            return yield* Effect.fail(new HandsError("failed", mode().hands ? navNonLocal(origin) : HANDS_OFF))
          if (testOnly && !isTestTab(tab.tabId)) return yield* Effect.fail(new Error(TEST_ONLY))
          const what = params.url === undefined ? `Goes ${action} in the tab` : `Opens ${short(params.url, 200)}`
          yield* Access.askLook(ctx, origin, what, { test: params.url === undefined ? isTestTab(tab.tabId) : local })
          return done(
            yield* run<Result>(ctx, "navigate", {
              tabId: tab.tabId,
              ...(params.url === undefined ? { action } : { url: params.url }),
              ...extra,
            }),
          )
        }).pipe(settle(sessions, ctx)),
    }
  }),
)
