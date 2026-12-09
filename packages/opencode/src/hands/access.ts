import { Effect } from "effect"
import { Session } from "../session/session"
import type { SessionID } from "../session/schema"
import { allowAlwaysPatterns } from "../tool/webfetch"
import type { Tool } from "../tool/tool"
import { HandsError } from "./errors"

/** Control names that read as a final step: the destructive-action guard asks every time for these. */
export const FINAL_CONTROL = /\b(send|buy|pay|order|purchase|checkout|delete|remove|publish|submit|confirm|transfer|post)\b/i

// Origins each session has used in this process. In memory only; a new process starts empty.
const usedOrigins = new Map<string, Set<string>>()

/** True when the session has already used this origin (read or acted on it) in this process. */
export function used(sessionID: string, origin: string): boolean {
  return usedOrigins.get(sessionID)?.has(origin) ?? false
}

export function markUsed(sessionID: string, origin: string): void {
  const set = usedOrigins.get(sessionID) ?? new Set<string>()
  set.add(origin)
  usedOrigins.set(sessionID, set)
}

/** `test`: the approval is the test browser's (a quiet check), not one the user gave for their own Chrome. */
type OriginSink = (sessionID: string, origin: string, signal?: AbortSignal, opts?: { test?: boolean }) => Promise<unknown>
let sink: OriginSink | undefined

/** Where an approved origin goes next (returns the sink it replaces, so a test can put it back): the browser it was approved for, so a page that sends the tab there is not asked about again. */
export function setOriginSink(fn: OriginSink | undefined): OriginSink | undefined {
  const previous = sink
  sink = fn
  return previous
}

/** Marks the origin used and tells the browser before the caller goes on to the action that could navigate there. */
const approve = Effect.fn("Hands.approve")(function* (sessionID: string, origin: string, signal?: AbortSignal, test = false) {
  // A site used in the test browser is not one used in the user's own Chrome: its first-use question there stays.
  if (!test) markUsed(sessionID, origin)
  const send = sink
  if (send) yield* Effect.promise(() => send(sessionID, origin, signal, { test }).catch(() => {})) // a missing extension fails the call itself, with the right message
})

/** The site as shown in prompts: no scheme and no default port (`a.test`, `a.test:8080`). */
export function hostOf(origin: string): string {
  try {
    return new URL(origin).host || origin
  } catch {
    return origin
  }
}

/** Only sessions that carry the destructive-action guard rule (terminal app, desktop app, Remote Control). */
export const interactive = Effect.fn("Hands.interactive")(function* (sessionID: SessionID) {
  const sessions = yield* Session.Service
  const session = yield* sessions.get(sessionID).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
  return Boolean(session?.permission?.some((rule) => rule.permission === "destructive"))
})

/** Fails with `HandsError("not_interactive")` (typed, in the error channel) when the session has no guard rule. */
export const requireInteractive = Effect.fn("Hands.requireInteractive")(function* (
  ctx: Pick<Tool.Context, "sessionID">,
): Effect.fn.Return<void, HandsError, Session.Service> {
  if (!(yield* interactive(ctx.sessionID))) return yield* Effect.fail(new HandsError("not_interactive"))
})

type AskContext = Pick<Tool.Context, "sessionID" | "ask"> & Partial<Pick<Tool.Context, "abort">>

function firstUse(sessionID: string, origin: string): string | undefined {
  return used(sessionID, origin) ? undefined : `First time Praex uses ${hostOf(origin)} in your browser this session`
}

/** `test`: a tab of the test browser Praex starts itself. Nothing asks there, but a deny rule still holds. */
export type AskOptions = { test?: boolean }

function request(
  permission: "browser" | "browser_act",
  origin: string,
  detail: string,
  risk: string | undefined,
  quiet: boolean,
) {
  return {
    permission,
    patterns: [origin],
    always: allowAlwaysPatterns(origin),
    metadata: { detail, ...(risk ? { risk } : {}) },
    ...(quiet ? { quiet: true } : {}),
  }
}

/** Ask before reading, scrolling, navigating or taking a screenshot on `origin`. */
export const askLook = Effect.fn("Hands.askLook")(function* (
  ctx: AskContext,
  origin: string,
  detail: string,
  opts: AskOptions = {},
) {
  const test = opts.test === true
  yield* ctx.ask(request("browser", origin, detail, test ? undefined : firstUse(ctx.sessionID, origin), test))
  yield* approve(ctx.sessionID, origin, ctx.abort, test)
})

/**
 * Ask before a click, typing or a key press on `origin`. `submitName` is the submit button of the focused form
 * when the key is Enter. Pass `dialog: true` only when the dialog being accepted is a `confirm`.
 * A final-control name (or a confirm dialog) makes the guard ask every time; a first use of the site wins over it.
 * On a test-browser tab (`test`) neither asks, but the final-control risk still goes along: a guard rule that denies
 * it holds there too.
 */
export const askAct = Effect.fn("Hands.askAct")(function* (
  ctx: AskContext,
  origin: string,
  target: { role: string; name: string; submitName?: string; dialog?: boolean },
  detail: string,
  opts: AskOptions = {},
) {
  const test = opts.test === true
  const final = FINAL_CONTROL.test(target.name)
    ? target.name
    : target.submitName && FINAL_CONTROL.test(target.submitName)
      ? target.submitName
      : target.dialog
        ? target.name
        : undefined
  const finalRisk = final === undefined ? undefined : `Clicks "${final}" on ${hostOf(origin)}`
  if (test) {
    yield* ctx.ask(request("browser_act", origin, detail, finalRisk, true))
    return yield* approve(ctx.sessionID, origin, ctx.abort, true)
  }
  yield* ctx.ask(request("browser_act", origin, detail, firstUse(ctx.sessionID, origin) ?? finalRisk, false))
  yield* approve(ctx.sessionID, origin, ctx.abort)
})
