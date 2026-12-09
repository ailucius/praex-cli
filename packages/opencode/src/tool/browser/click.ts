import { Effect, Schema } from "effect"
import { Session } from "@/session/session"
import * as Access from "../../hands/access"
import * as Tool from "../tool"
import DESCRIPTION from "./click.txt"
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
  ref: Schema.optional(Schema.String).annotate({ description: "Element to click, from browser_read" }),
  x: Schema.optional(Schema.Number).annotate({ description: "Horizontal position in viewport pixels (with y, instead of ref)" }),
  y: Schema.optional(Schema.Number).annotate({ description: "Vertical position in viewport pixels (with x, instead of ref)" }),
  button: Schema.optional(Schema.Literals(["left", "right"])).annotate({ description: "Mouse button. Defaults to left." }),
  double: Schema.optional(Schema.Boolean).annotate({ description: "Double click" }),
  snapshot: Schema.optional(Schema.Boolean).annotate(SNAPSHOT),
})

export const BrowserClickTool = Tool.define<typeof Parameters, Record<string, never>, Session.Service>(
  "browser_click",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Record<string, never>>) =>
        Effect.gen(function* () {
          const target =
            params.ref !== undefined
              ? { ref: params.ref }
              : params.x !== undefined && params.y !== undefined
                ? { x: params.x, y: params.y }
                : undefined
          if (!target) return yield* Effect.fail(new Error("Give a ref, or both x and y."))
          const tab = yield* currentTab(ctx)
          const seen = yield* inspectChecked(ctx, tab, target)
          const label = `${seen.role} ${JSON.stringify(short(seen.name))}`
          // For a click inside a frame, inspect names the frame's own site; that is the site the click lands on.
          const site = originOf(seen.origin || tab.url)
          yield* testSiteCheck(tab, site)
          yield* Access.askAct(
            ctx,
            site,
            { role: seen.role, name: seen.name },
            `${params.double ? "Double clicks" : params.button === "right" ? "Right clicks" : "Clicks"} ${label}`,
            { test: isTestTab(tab.tabId) },
          )
          const result = yield* runOn<Action>(ctx, tab, "click", {
            ...target,
            ...frameSite(tab, site),
            ...defined({ button: params.button, double: params.double }),
            ...quiet(params.snapshot),
          })
          return {
            title: `Clicked ${seen.name || seen.role}`,
            output: actionOutput(`Clicked ${label}.`, result, params.snapshot ?? true),
            metadata: {},
          }
        }).pipe(settle(sessions, ctx)),
    }
  }),
)
