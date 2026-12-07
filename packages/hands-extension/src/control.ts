import { message as errorText, STOPPED_WHILE_RUNNING } from "../../opencode/src/hands/errors"
import { dropSession, dropTab, webOrigin } from "./navigation"
import { session, sessions, setStopped, state, type SessionState } from "./state"
import { adopt, detach, detachAll, fail, forget } from "./tabs"

type Emit = (event: string, params: Record<string, unknown>, session?: string) => void
let emit: Emit = () => {}
export const install = (sendEvent: Emit) => void (emit = sendEvent)

/** The calls running right now, each with the way to fail it. A stop fails all of them at once. */
const running = new Set<(error: Error) => void>()

/**
 * Runs one request's work so that a stop ends it at once with `stopped`, whatever the work is waiting on. The work
 * itself keeps going in the background, but it can no longer attach a tab (see `attach` in tabs.ts).
 */
export function untilStopped<T>(work: Promise<T>): Promise<T> {
  let fail!: (error: Error) => void
  const stop = new Promise<never>((_, reject) => (fail = reject))
  running.add(fail)
  work.catch(() => {}) // a loss to the stop is not an unhandled rejection
  return Promise.race([work, stop]).finally(() => running.delete(fail))
}

/** A request while stopped: only these may still run. Releasing a session is cleanup, not browser control. */
const ALLOWED_WHILE_STOPPED = new Set(["hello", "state", "session.release"])
export const allowedWhileStopped = (method: string) => ALLOWED_WHILE_STOPPED.has(method)
export const stoppedError = () => fail("stopped", errorText("stopped"))

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/**
 * The user's stop: fails everything running, refuses every held navigation, detaches every tab. The tabs stay in
 * their sessions and groups; `resume` lets the next call attach them again.
 */
export async function stop(): Promise<void> {
  if (state.stopped) return
  state.stopped = true // synchronously, before anything is awaited: no call may slip in between
  const error = fail("stopped", STOPPED_WHILE_RUNNING)
  for (const fn of [...running]) fn(error)
  for (const id of [...sessions.keys()]) dropSession(id) // each held navigation is answered with no
  await tick() // let those answers reach the browser before the debugger goes away (detaching lets a paused request load)
  await setStopped(true)
  await detachAll()
  emit("stopped", {})
}

export async function resume(): Promise<void> {
  if (!state.stopped) return
  await setStopped(false)
  emit("resumed", {})
}

/** A debugger detach the user caused (the Cancel on Chrome's debugging bar) is a stop. Any other reason is not. */
export function onDebuggerDetach(reason: string): Promise<void> {
  return reason === "canceled_by_user" ? stop() : Promise.resolve()
}

const sessionOf = (tabId: number): { id: string; s: SessionState } | undefined => {
  for (const [id, s] of sessions) if (s.tabs.has(tabId)) return { id, s }
}

/** Hands a tab the user already has open to a session: attached, grouped and listed like a tab the agent opened. */
export async function share(tabId: number, sessionId: string): Promise<void> {
  if (state.stopped) throw stoppedError()
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (!tab) throw fail("tab_closed", errorText("tab_closed"))
  const url = tab.url || tab.pendingUrl || ""
  if (!/^https?:\/\//i.test(url)) throw fail("failed", "Only web pages can be shared.")
  const current = sessionOf(tabId)
  if (current?.id === sessionId) return
  if (current) await unshare(tabId)
  const s = session(sessionId)
  try {
    await adopt(s, tabId)
  } catch (error) {
    await unshare(tabId).catch(() => {})
    throw error instanceof Error && "code" in error ? error : fail("failed", `Could not share the tab: ${String(error)}`)
  }
  s.selected ??= tabId
  s.shared.add(tabId) // while no call of the session runs, the user drives this tab
  // The user handed this page over: moving around its own site is not a new site.
  const origin = webOrigin(url)
  if (origin) s.origins.add(origin)
}

/** Takes a tab back from its session: detached, out of the group, out of the session; its held navigations are refused. */
export async function unshare(tabId: number): Promise<void> {
  const owner = sessionOf(tabId)
  if (!owner) return
  forget(owner.s, tabId)
  dropTab(tabId)
  await tick() // the refusals reach the browser before the debugger goes away
  await detach(tabId)
  await chrome.tabs.ungroup(tabId).catch(() => {}) // closed, or not in a group
}

export type Row = { session: string; title?: string; tabs: number; tabIds: number[] }

/** Every session, most recent first. */
export function rows(): Row[] {
  return [...sessions.entries()]
    .sort(([, a], [, b]) => b.touched - a.touched)
    .map(([id, s]) => ({ session: id, ...(s.title ? { title: s.title } : {}), tabs: s.tabs.size, tabIds: [...s.tabs] }))
}
