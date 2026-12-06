import os from "node:os"
import { Effect } from "effect"
import { Session } from "@/session/session"
import * as Access from "../../hands/access"
import { getClient, type HandsClient } from "../../hands/client"
import { HandsError } from "../../hands/errors"
import { isInstalled } from "../../hands/install"
import type { Method } from "../../hands/protocol"
import type * as Tool from "../tool"

type Caller = Pick<HandsClient, "call">

let provider: () => Promise<Caller> = getClient
let installed = () => isInstalled({ platform: process.platform, home: os.homedir() })

/** Test hook: replaces the shared connection and the installed check. Call with no argument to restore. */
export function useHooks(hooks: { client?: () => Promise<Caller>; installed?: () => boolean } = {}) {
  provider = hooks.client ?? getClient
  installed = hooks.installed ?? (() => isInstalled({ platform: process.platform, home: os.homedir() }))
}

// Sessions whose title the host has already been told about, in this process.
const titled = new Set<string>()

/** Runs a tool body with the session service captured at init, and turns failures into tool errors (defects the runner reports). */
export const settle =
  (sessions: Session.Interface) =>
  <A>(self: Effect.Effect<A, Error, Session.Service>): Effect.Effect<A> =>
    self.pipe(Effect.provideService(Session.Service, sessions), Effect.orDie)

export type Ctx = Pick<Tool.Context, "sessionID" | "abort" | "ask">

function toError(error: unknown): Error {
  if (error instanceof HandsError && error.code === "not_running" && !installed()) return new HandsError("not_installed")
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * One call to the browser. Fails (typed, with the user-facing text) when the session is not interactive, when the
 * host is not set up or not running, or when the extension answers with an error. The title of the session goes
 * along on its first call only.
 */
export const run = <T>(ctx: Ctx, method: Method, params: Record<string, unknown>): Effect.Effect<T, Error, Session.Service> =>
  Effect.gen(function* () {
    yield* Access.requireInteractive(ctx)
    const first = !titled.has(ctx.sessionID)
    let title: string | undefined
    if (first) {
      const sessions = yield* Session.Service
      title = (yield* sessions.get(ctx.sessionID).pipe(Effect.catchCause(() => Effect.succeed(undefined))))?.title
    }
    const result = yield* Effect.tryPromise({
      try: async () =>
        (await provider()).call<T>(ctx.sessionID, method, params, {
          signal: ctx.abort,
          ...(title ? { title } : {}),
        }),
      catch: toError,
    })
    titled.add(ctx.sessionID)
    return result
  })

/** The origin of a URL, as the permission and first-use checks key on it. */
export const originOf = (url: string): string => new URL(url).origin

/** Origin of an http or https URL. Anything else fails with a plain message. */
export function webOrigin(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`Not a valid URL: ${url}`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("URL must start with http:// or https://")
  return parsed.origin
}

export type TabInfo = { tabId: number; url: string; title: string; selected: boolean }

/** The session's selected tab. Never opens one. */
export const currentTab = (ctx: Ctx) =>
  Effect.gen(function* () {
    const { tabs } = yield* run<{ tabs: TabInfo[] }>(ctx, "tabs.list", {})
    const tab = tabs.find((t) => t.selected)
    if (!tab) return yield* Effect.fail(new Error("This session has no selected tab. Open one with browser_tabs (action open)."))
    return { tabId: tab.tabId, url: tab.url }
  })

export type Inspect = {
  role: string
  name: string
  origin: string
  field: "password" | "card" | "captcha" | "frame" | null
  submitName?: string
}

const KIND: Record<NonNullable<Inspect["field"]>, string> = {
  password: "a password field",
  card: "a card number field",
  captcha: "a CAPTCHA",
  frame: "an embedded frame Praex cannot check",
}

export const refusal = (field: NonNullable<Inspect["field"]>) =>
  new HandsError("refused_field", `That is ${KIND[field]}. Praex does not act on it. Ask the user to do this step.`)

/** What the extension says about the element an action would hit. A target with no ref or x, y means the focused element. */
export const inspect = (ctx: Ctx, tabId: number, target: { ref?: string; x?: number; y?: number }) =>
  run<Inspect>(ctx, "inspect", { tabId, ...defined(target) })

/** Like `inspect`, but a password, card, CAPTCHA or unchecked frame target fails with `refused_field`. */
export const inspectChecked = (ctx: Ctx, tabId: number, target: { ref?: string; x?: number; y?: number }) =>
  Effect.flatMap(inspect(ctx, tabId, target), (seen) => (seen.field ? Effect.fail(refusal(seen.field)) : Effect.succeed(seen)))

/** The type and text of a JS dialog, when this error is the extension saying one is open. */
export function openDialog(error: unknown): { type: string; message: string } | undefined {
  const match = /^A (\w+) dialog is open: ("(?:[^"\\]|\\.)*")/s.exec(error instanceof Error ? error.message : "")
  if (!match) return undefined
  try {
    return { type: match[1], message: JSON.parse(match[2]) as string }
  } catch {
    return { type: match[1], message: "" }
  }
}

export type Action = { text?: string; next?: number; dialog?: { type: string; message: string } }

export const nextHint = (next: number) =>
  `The page text continues. Call browser_read with from set to ${next} to read more.`

/** One line on what happened, then the dialog notice or the follow-up read the extension attached. */
export function actionOutput(summary: string, result: Action | undefined, snapshot: boolean): string {
  const parts = [summary]
  if (result?.dialog) {
    parts.push(
      `A ${result.dialog.type} dialog opened: ${JSON.stringify(result.dialog.message)}. Answer it with browser_key: Enter accepts, Escape dismisses.`,
    )
  }
  if (snapshot && result?.text) parts.push(result.text)
  if (snapshot && result?.next !== undefined) parts.push(nextHint(result.next))
  return parts.join("\n")
}

export const short = (text: string, max = 80) => (text.length > max ? `${text.slice(0, max)}...` : text)

/** Drops undefined values so optional tool parameters stay out of the request. */
export function defined<T extends Record<string, unknown>>(input: T): Partial<T> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as Partial<T>
}

export const SNAPSHOT = {
  description: "Include the page text after the action. Defaults to true. Set false to skip it.",
}
