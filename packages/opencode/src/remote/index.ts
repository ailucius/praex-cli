// Remote Control (/rc): wiring between the TUI worker and the tunnel. Off until the user
// runs /rc; /rc again (or quitting) turns it off. Needs a Praex account (praex login).

import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { AppRuntime } from "@/effect/app-runtime"
import { Auth } from "@/auth"
import { exchangeRefreshToken, expiresAt, isGuestAuth } from "@/plugin/praex-cloud"
import { InstanceRuntime } from "@/project/instance-runtime"
import { SessionLive, type LiveSession } from "@/session/live"
import {
  grantTtlFromEnv,
  projectWorktreeFolder,
  RemoteTunnel,
  scopeTest,
  SignedOutError,
  TooManyTunnelsError,
  type Credential,
  type RemoteStatus,
} from "./tunnel"
import { fakePhoneVerifier, firebasePhoneVerifier, uidOf } from "./verify"
import { base64Encode } from "@opencode-ai/core/util/encode"

export { SignedOutError, TooManyTunnelsError, type RemoteStatus } from "./tunnel"

export const DEFAULT_RELAY_URL = "https://praex-relay-384599766402.us-central1.run.app"
export const REMOTE_LINK = "praex.ai/rc"
const REFRESH_BEFORE_MS = 10 * 60_000 // the relay closes a tunnel whose token lapsed; stay well ahead

export function relayConfig(env: Record<string, string | undefined> = process.env) {
  const url = (env.PRAEX_RELAY_URL || DEFAULT_RELAY_URL).replace(/\/+$/, "")
  const u = new URL(url)
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]"
  if (u.protocol !== "https:" && !loopback) throw new Error("The Remote Control relay address must use https.")
  // Fake test tokens only ever work against a relay on this machine.
  return { url, fake: env.PRAEX_RC_FAKE_AUTH === "1" && loopback }
}

const readAuth = () =>
  AppRuntime.runPromise(
    Effect.gen(function* () {
      const auth = yield* Auth.Service
      return yield* auth.get("praex-cloud")
    }),
  )

const writeAuth = (info: { refresh: string; access: string; expires: number }) =>
  AppRuntime.runPromise(
    Effect.gen(function* () {
      const auth = yield* Auth.Service
      yield* auth.set("praex-cloud", { type: "oauth", ...info })
    }),
  )

/** The signed-in Praex user's Firebase ID token, refreshed when it is close to expiry. */
export async function praexCredential(opts: { force?: boolean; fake?: boolean } = {}): Promise<Credential> {
  const info = await readAuth().catch(() => undefined)
  if (!info || info.type !== "oauth" || !info.refresh || isGuestAuth(info)) throw new SignedOutError()
  let token = info.access
  let exp = info.expires
  if (!opts.fake && (opts.force || !token || exp < Date.now() + REFRESH_BEFORE_MS)) {
    let tokens: Awaited<ReturnType<typeof exchangeRefreshToken>>
    try {
      tokens = await exchangeRefreshToken(info.refresh)
    } catch (error) {
      // offline: an unexpired token still works, otherwise try again later
      if (token && exp > Date.now() + 60_000) return { token, uid: uidOf(token) ?? "" }
      throw error
    }
    if (!tokens) throw new SignedOutError("Your Praex sign-in has expired. Run praex login, then /rc again.")
    token = tokens.id_token
    exp = expiresAt(tokens)
    await writeAuth({ refresh: tokens.refresh_token, access: token, expires: exp }).catch(() => {})
  }
  const uid = uidOf(token, opts.fake)
  if (!uid) throw new SignedOutError()
  return { token, uid }
}

/**
 * Why Remote Control did not start. `message` is the terminal's wording; the desktop (6 Dec, item 14 part C) shows its
 * own words for each `code`, since "run praex login" is not what a window asks of you.
 */
export type StartFailure = "signed-out" | "too-many" | "relay-address" | "connection"
export type StartResult = { ok: true; status: RemoteStatus } | { ok: false; message: string; code: StartFailure }

// 17 Nov (audit 12 A12-02): this project's own worktree folder, from the instance already loaded for the folder Remote
// Control serves (the project id src/worktree uses when it creates one). A failed lookup allows no worktree folder.
async function projectWorktrees(directory: string) {
  const ctx = await InstanceRuntime.load({ directory }).catch(() => undefined)
  return ctx?.project.vcs === "git" ? projectWorktreeFolder(ctx.project.id) : undefined
}

export type RemoteBoard = { waiting: number; working: number; next?: string }

/** How long the phone list may lag behind a change that is not a new wait (a new wait is sent at once). */
export const BOARD_DELAY_MS = 2_000

/**
 * Stage 2 item 14 (5 Dec): what this computer's board says, for the phone list. Only this process's sessions in the
 * Remote Control scope count. `since` keeps, per waiting session, when it started waiting (updated in place), so
 * `next` is the route of the session that has waited longest. Counts and a route only, never what is asked.
 */
export function remoteBoard(
  rows: readonly LiveSession[],
  inScope: (full: string) => boolean,
  since: Map<string, number>,
  now: number,
): RemoteBoard {
  const mine = rows.filter((r) => path.isAbsolute(r.directory) && inScope(r.directory))
  const waiting = mine.filter((r) => r.permission + r.question > 0)
  const ids = new Set(waiting.map((r) => r.sessionID))
  for (const id of since.keys()) if (!ids.has(id)) since.delete(id)
  for (const r of waiting) if (!since.has(r.sessionID)) since.set(r.sessionID, now)
  const first = waiting.toSorted(
    (a, b) => since.get(a.sessionID)! - since.get(b.sessionID)! || a.sessionID.localeCompare(b.sessionID),
  )[0]
  return {
    waiting: waiting.reduce((n, r) => n + r.permission + r.question, 0),
    working: mine.filter((r) => r.status === "busy" || r.status === "retry").length,
    next: first ? `/${base64Encode(first.directory)}/session/${first.sessionID}` : undefined,
  }
}

export function createRemoteControl(input: {
  directory: string
  version?: string
  dispatch: (req: Request) => Promise<Response>
  /** 22 Nov (audit 13): the permission mode chosen in the TUI, read each time a phone request makes the model run. */
  mode: () => "manual" | "auto"
  onStatus: (s: RemoteStatus) => void
  log?: (line: string) => void
}) {
  let tunnel: RemoteTunnel | undefined
  let session: { title?: string; sessionID?: string; directory?: string } = {}
  // Only the folder Remote Control was started in (and its worktrees). Not the session the TUI has open: the phone
  // can make the TUI select a session, so that folder is not the computer's choice alone.
  const root = path.resolve(input.directory)
  let worktrees: string | undefined
  let status: RemoteStatus = { state: "off" }
  const report = (s: RemoteStatus) => {
    status = s
    input.onStatus(s)
  }
  // The board the phone list shows (item 14): recomputed on every change to this process's sessions, sent at once
  // when something starts waiting, otherwise at most every BOARD_DELAY_MS.
  const since = new Map<string, number>()
  let board: RemoteBoard = { waiting: 0, working: 0 }
  let boardTimer: ReturnType<typeof setTimeout> | undefined
  let unwatch: (() => void) | undefined
  const recount = () => remoteBoard(SessionLive.own(), scopeTest([root], worktrees), since, Date.now())
  const sendBoard = () => {
    if (boardTimer) clearTimeout(boardTimer)
    boardTimer = undefined
    tunnel?.meta()
  }
  const onBoard = () => {
    const next = recount()
    if (JSON.stringify(next) === JSON.stringify(board)) return
    const started = board.waiting === 0 && next.waiting > 0
    board = next
    if (started) return sendBoard()
    if (!boardTimer) boardTimer = setTimeout(sendBoard, BOARD_DELAY_MS)
  }
  const unwatchBoard = () => {
    unwatch?.()
    unwatch = undefined
    if (boardTimer) clearTimeout(boardTimer)
    boardTimer = undefined
  }

  return {
    status: () => status,
    async start(): Promise<StartResult> {
      if (tunnel && status.state !== "off" && status.state !== "error") return { ok: true, status }
      let config: ReturnType<typeof relayConfig>
      try {
        config = relayConfig()
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error), code: "relay-address" }
      }
      const verifyPhone = config.fake ? fakePhoneVerifier : firebasePhoneVerifier()
      const next = new RemoteTunnel({
        relayUrl: config.url,
        link: REMOTE_LINK,
        dispatch: input.dispatch,
        credential: (o) => praexCredential({ ...o, fake: config.fake }),
        verifyPhone,
        meta: () => ({
          name: os.hostname().split(".")[0] || "Computer",
          directory: path.basename(session.directory ?? input.directory) || input.directory,
          title: session.title,
          version: input.version,
          // where the phone opens: the web UI's own route for this session (or a new one)
          path: `/${base64Encode(session.directory ?? input.directory)}/session${session.sessionID ? `/${session.sessionID}` : ""}`,
          waiting: board.waiting,
          working: board.working,
          next: board.next,
        }),
        scope: async () => {
          worktrees ??= await projectWorktrees(root)
          return { roots: [root], worktrees }
        },
        mode: input.mode,
        onStatus: (s) => {
          if (tunnel === next) report(s)
        },
        grantTtlMs: grantTtlFromEnv(),
        log: input.log,
      })
      tunnel?.stop()
      tunnel = next
      unwatchBoard()
      board = recount()
      unwatch = SessionLive.onOwnChange(onBoard)
      try {
        await next.start()
        return { ok: true, status }
      } catch (error) {
        next.stop()
        if (tunnel === next) {
          tunnel = undefined
          unwatchBoard()
        }
        report({ state: "off" })
        if (error instanceof SignedOutError) return { ok: false, message: error.message, code: "signed-out" }
        if (error instanceof TooManyTunnelsError) return { ok: false, message: error.message, code: "too-many" }
        return {
          ok: false,
          message: "Couldn't start Remote Control. Check your connection and try again.",
          code: "connection",
        }
      }
    },
    stop() {
      const t = tunnel
      tunnel = undefined
      unwatchBoard()
      t?.stop()
      report({ state: "off" })
    },
    /** The session open in the TUI, so the phone lists its title and opens straight into it. */
    setSession(next: { title?: string; sessionID?: string; directory?: string }) {
      if (next.title === session.title && next.sessionID === session.sessionID && next.directory === session.directory)
        return
      session = { ...next }
      tunnel?.meta()
    },
  }
}
