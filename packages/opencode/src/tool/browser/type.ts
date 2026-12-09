import { Effect, Schema } from "effect"
import { Session } from "@/session/session"
import * as Access from "../../hands/access"
import * as Tool from "../tool"
import DESCRIPTION from "./type.txt"
import {
  SNAPSHOT,
  actionOutput,
  currentTab,
  defined,
  frameSite,
  inspectChecked,
  isTestTab,
  originOf,
  quiet,
  runOn,
  settle,
  short,
  testSiteCheck,
  type Action,
} from "./shared"

export const Parameters = Schema.Struct({
  ref: Schema.String.annotate({ description: "Field to type into, from browser_read" }),
  text: Schema.String.annotate({ description: "The text to type" }),
  clear: Schema.optional(Schema.Boolean).annotate({ description: "Replace the text already in the field" }),
  submit: Schema.optional(Schema.Boolean).annotate({ description: "Press Enter after typing" }),
  snapshot: Schema.optional(Schema.Boolean).annotate(SNAPSHOT),
})

export const BrowserTypeTool = Tool.define<typeof Parameters, Record<string, never>, Session.Service>(
  "browser_type",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Record<string, never>>) =>
        Effect.gen(function* () {
          const tab = yield* currentTab(ctx)
          const seen = yield* inspectChecked(ctx, tab, { ref: params.ref })
          const label = `${seen.role} ${JSON.stringify(short(seen.name))}`
          // Typing is not a final step: the field's own name is left out of the final-control check.
          // Only the form's submit button counts, and only when Enter is pressed after.
          const site = originOf(seen.origin || tab.url)
          yield* testSiteCheck(tab, site)
          yield* Access.askAct(
            ctx,
            site,
            { role: seen.role, name: "", ...(params.submit && seen.submitName ? { submitName: seen.submitName } : {}) },
            `Types ${JSON.stringify(short(params.text, 200))} into ${label}${params.submit ? " and presses Enter" : ""}`,
            { test: isTestTab(tab.tabId) },
          )
          const result = yield* runOn<Action>(ctx, tab, "type", {
            ref: params.ref,
            ...frameSite(tab, site),
            text: params.text,
            ...defined({ clear: params.clear, submit: params.submit }),
            ...quiet(params.snapshot),
          })
          return {
            title: `Typed into ${seen.name || seen.role}`,
            output: actionOutput(`Typed ${params.text.length} characters into ${label}${params.submit ? " and pressed Enter" : ""}.`, result, params.snapshot ?? true),
            metadata: {},
          }
        }).pipe(settle(sessions, ctx)),
    }
  }),
)
