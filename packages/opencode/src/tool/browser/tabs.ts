import { Effect, Schema } from "effect"
import { Session } from "@/session/session"
import * as Access from "../../hands/access"
import { isLocalUrl } from "../../hands/local/address"
import { mode } from "../../hands/local/mode"
import * as Tool from "../tool"
import DESCRIPTION from "./tabs.txt"
import { run, settle, short, webOrigin, type TabInfo } from "./shared"

export const Parameters = Schema.Struct({
  action: Schema.Literals(["list", "open", "close", "select"]).annotate({ description: "What to do with the tabs" }),
  url: Schema.optional(Schema.String).annotate({ description: "Address to open (action open)" }),
  tabId: Schema.optional(Schema.Number).annotate({ description: "Tab to close or select, from action list" }),
})

type Metadata = { action: string }

const line = (t: TabInfo) => `- tab ${t.tabId}${t.selected ? " (selected)" : ""}: ${JSON.stringify(t.title)} ${t.url}`

export const BrowserTabsTool = Tool.define<typeof Parameters, Metadata, Session.Service>(
  "browser_tabs",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const done = (title: string, output: string) => ({ title, output, metadata: { action: params.action } })
          if (params.action === "list") {
            const { tabs } = yield* run<{ tabs: TabInfo[] }>(ctx, "tabs.list", {})
            return done("Tabs", tabs.length ? tabs.map(line).join("\n") : "This session has no tabs. Open one with action open.")
          }
          if (params.action === "open") {
            if (!params.url) return yield* Effect.fail(new Error("Give a url to open."))
            const origin = webOrigin(params.url)
            // A local address opens in the test browser, which needs no interactive session; the user's own Chrome does.
            const test = mode().test && isLocalUrl(params.url)
            if (!test) yield* Access.requireInteractive(ctx)
            yield* Access.askLook(ctx, origin, `Opens ${short(params.url, 200)} in a new tab`, { test })
            const tab = yield* run<{ tabId: number; url: string; title: string }>(ctx, "tabs.open", { url: params.url })
            return done(
              `Opened ${tab.url}`,
              `Opened tab ${tab.tabId}: ${JSON.stringify(tab.title)} ${tab.url}. It is the selected tab. Use browser_read to see it.`,
            )
          }
          if (params.tabId === undefined) return yield* Effect.fail(new Error(`Give a tabId to ${params.action}.`))
          yield* run(ctx, params.action === "close" ? "tabs.close" : "tabs.select", { tabId: params.tabId })
          return done(
            params.action === "close" ? "Closed tab" : "Selected tab",
            params.action === "close" ? `Closed tab ${params.tabId}.` : `Selected tab ${params.tabId}.`,
          )
        }).pipe(settle(sessions, ctx)),
    }
  }),
)
