import { Effect, Schema } from "effect"
import { Session } from "@/session/session"
import * as Access from "../../hands/access"
import * as Tool from "../tool"
import DESCRIPTION from "./read.txt"
import { currentTab, isTestTab, nextHint, originOf, runOn, settle, short } from "./shared"

export const Parameters = Schema.Struct({
  query: Schema.optional(Schema.String).annotate({ description: "Only elements whose role, name or text match this" }),
  from: Schema.optional(Schema.Number).annotate({ description: "Where to continue a long page, from an earlier result" }),
})

type Metadata = { next?: number }

export const BrowserReadTool = Tool.define<typeof Parameters, Metadata, Session.Service>(
  "browser_read",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const tab = yield* currentTab(ctx)
          yield* Access.askLook(
            ctx,
            originOf(tab.url),
            params.query ? `Reads matches for ${JSON.stringify(short(params.query))} on the page` : "Reads the page",
            { test: isTestTab(tab.tabId) },
          )
          const result = yield* runOn<{ text: string; next?: number }>(ctx, tab, "read", {
            ...(params.query ? { query: params.query } : {}),
            ...(params.from === undefined ? {} : { from: params.from }),
          })
          return {
            title: tab.url,
            output: result.next === undefined ? result.text : `${result.text}\n${nextHint(result.next)}`,
            metadata: result.next === undefined ? {} : { next: result.next },
          }
        }).pipe(settle(sessions, ctx)),
    }
  }),
)
