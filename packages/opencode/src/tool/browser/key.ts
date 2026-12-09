import { Effect, Schema } from "effect"
import { Session } from "@/session/session"
import * as Access from "../../hands/access"
import * as Tool from "../tool"
import DESCRIPTION from "./key.txt"
import {
  SNAPSHOT,
  actionOutput,
  currentTab,
  frameSite,
  inspect,
  isTestTab,
  openDialog,
  originOf,
  quiet,
  refusal,
  runOn,
  settle,
  short,
  testSiteCheck,
  type Action,
  type Inspect,
} from "./shared"

export const Parameters = Schema.Struct({
  keys: Schema.String.annotate({
    description: 'One key or a space separated sequence, such as "Enter", "Escape", "Tab Tab" or "Control+A"',
  }),
  snapshot: Schema.optional(Schema.Boolean).annotate(SNAPSHOT),
})

const TEXT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"])
const keyNames = (keys: string) => keys.trim().split(/\s+/).map((k) => k.split("+").at(-1)!.toLowerCase())
// Keys that press a focused button or link.
const activates = (keys: string) => keyNames(keys).some((k) => k === "enter" || k === "return" || k === " " || k === "space")
// Enter or Space is only allowed as the first key: later ones would activate an element Praex has not inspected.
const activatesAfterFirst = (keys: string) =>
  keyNames(keys).slice(1).some((k) => k === "enter" || k === "return" || k === "space")
const presses = (keys: string, key: string) => keyNames(keys).includes(key)

export const BrowserKeyTool = Tool.define<typeof Parameters, Record<string, never>, Session.Service>(
  "browser_key",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Record<string, never>>) =>
        Effect.gen(function* () {
          if (activatesAfterFirst(params.keys))
            return yield* Effect.fail(new Error("Send Enter or Space in its own browser_key call, so Praex can check what it activates. To type text and press Enter, use browser_type with submit."))
          const tab = yield* currentTab(ctx)
          const answer = /^(enter|escape)$/i.exec(params.keys.trim())?.[1].toLowerCase()
          // While a dialog is open the extension cannot inspect the page. Enter or Escape alone answer the dialog.
          const seen: Inspect | { dialog: { type: string; message: string } } = yield* inspect(ctx, tab, {}).pipe(
            Effect.catch((error) => {
              const dialog = answer ? openDialog(error) : undefined
              return dialog ? Effect.succeed({ dialog }) : Effect.fail(error)
            }),
          )
          const detail = `Presses ${short(params.keys, 100)}`
          // The site the question is about: the page's for a dialog, else the site of the focused element's document.
          let site = originOf(tab.url)
          const test = isTestTab(tab.tabId)
          if ("dialog" in seen) {
            const { type, message } = seen.dialog
            // Accepting a confirm (or a leave-the-page prompt) is a final step; dismissing, or accepting an alert, is not.
            const final = answer === "enter" && (type === "confirm" || type === "beforeunload")
            yield* testSiteCheck(tab, site)
            yield* Access.askAct(
              ctx,
              originOf(tab.url),
              { role: "dialog", name: final ? `OK on ${type} ${JSON.stringify(short(message, 60))}` : "JavaScript dialog", dialog: final },
              `${answer === "enter" ? "Accepts" : "Dismisses"} the ${type} dialog ${JSON.stringify(short(message, 100))}`,
              { test },
            )
          } else {
            if (seen.field) return yield* Effect.fail(refusal(seen.field))
            const enter = presses(params.keys, "enter") || presses(params.keys, "return")
            // A text field's own name is not a final step; Enter in it is judged by the form's submit button.
            const name = TEXT_ROLES.has(seen.role) || !activates(params.keys) ? "" : seen.name
            site = originOf(seen.origin || tab.url)
            yield* testSiteCheck(tab, site)
            yield* Access.askAct(
              ctx,
              site,
              { role: seen.role, name, ...(enter && seen.submitName ? { submitName: seen.submitName } : {}) },
              `${detail} in ${seen.role} ${JSON.stringify(short(seen.name))}`,
              { test },
            )
          }
          const result = yield* runOn<Action>(ctx, tab, "key", { keys: params.keys, ...frameSite(tab, site), ...quiet(params.snapshot) })
          return {
            title: `Pressed ${short(params.keys, 40)}`,
            output: actionOutput(`Pressed ${short(params.keys, 100)}.`, result, params.snapshot ?? true),
            metadata: {},
          }
        }).pipe(settle(sessions, ctx)),
    }
  }),
)
