// Stage 2 item 13 (5 Dec): sessions that other Praex processes run, made visible to the desktop app.
//
// A permission or question request and the busy state live in memory, in the process that runs the
// session, so the desktop could not see that a terminal session waits on you. Each process now writes the
// top-level sessions it has that are busy or waiting to <data>/live/<pid>.json (only while it has any;
// the file is removed when the last one settles and on exit). A listening server (the desktop's) watches
// that folder and sends the other processes' sessions to the app as one `live.updated` event, and again at
// the start of every event stream. A file whose process is gone or that has not been refreshed for
// STALE_MS is ignored, so a crash cannot leave a session "waiting" for good.
//
// Only counts are written (how many requests wait, and of which kind), never what they ask.

import fs from "node:fs"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { GlobalBus, type GlobalEvent } from "@/bus/global"

export type LiveClient = "terminal" | "server"
export type LiveStatus = "busy" | "retry" | "idle"

/** One top-level session that is busy or waiting, with its subagents' requests and work counted in. */
export type LiveSession = {
  sessionID: string
  directory: string
  status: LiveStatus
  permission: number
  question: number
}

export type LiveFile = {
  version: 1
  pid: number
  client: LiveClient
  updated: number
  sessions: LiveSession[]
}

/** A session another process runs, as the app receives it. */
export type LiveEntry = LiveSession & { pid: number; client: LiveClient }

export const EVENT = "live.updated"
export const HEARTBEAT_MS = 30_000
export const STALE_MS = 90_000
// A process ended by a signal (a closed terminal window, kill) runs no exit handler, so its file stays until
// the watcher notices the process is gone; this bounds how long its sessions still show.
export const LIVENESS_MS = 5_000
const WRITE_DELAY_MS = 150
const SCAN_DELAY_MS = 100
const MAX_HOPS = 32

export const dir = () => path.join(Global.Path.data, "live")

// ---------------------------------------------------------------------------------------------------------
// What this process runs (pure)

export type State = {
  parent: Map<string, string>
  directory: Map<string, string>
  status: Map<string, "busy" | "retry">
  permission: Map<string, Set<string>>
  question: Map<string, Set<string>>
}

export function empty(): State {
  return { parent: new Map(), directory: new Map(), status: new Map(), permission: new Map(), question: new Map() }
}

const isLive = (state: State, id: string) =>
  state.status.has(id) || !!state.permission.get(id)?.size || !!state.question.get(id)?.size

function clearSession(state: State, id: string) {
  const had = isLive(state, id)
  state.status.delete(id)
  state.permission.delete(id)
  state.question.delete(id)
  return had
}

function add(map: Map<string, Set<string>>, sessionID: string, requestID: string) {
  let set = map.get(sessionID)
  if (!set) map.set(sessionID, (set = new Set()))
  if (set.has(requestID)) return false
  set.add(requestID)
  return true
}

function remove(map: Map<string, Set<string>>, sessionID: string, requestID: string) {
  const set = map.get(sessionID)
  if (!set?.delete(requestID)) return false
  if (set.size === 0) map.delete(sessionID)
  return true
}

const str = (value: unknown) => (typeof value === "string" && value ? value : undefined)

/** Apply one bus event; true when what this process would write changed. */
export function apply(state: State, event: GlobalEvent): boolean {
  const payload = event.payload as { type?: unknown; properties?: Record<string, unknown> } | undefined
  const type = payload?.type
  const props = payload?.properties ?? {}
  if (typeof type !== "string") return false

  if (type === "global.disposed") {
    const had = [...state.status.keys(), ...state.permission.keys(), ...state.question.keys()].length > 0
    state.status.clear()
    state.permission.clear()
    state.question.clear()
    return had
  }
  if (type === "server.instance.disposed") {
    const gone = str(props.directory) ?? event.directory
    let changed = false
    for (const [id, where] of state.directory) if (where === gone) changed = clearSession(state, id) || changed
    return changed
  }

  const sessionID = str(props.sessionID)
  if (!sessionID) return false
  if (event.directory && !state.directory.has(sessionID)) state.directory.set(sessionID, event.directory)

  switch (type) {
    case "session.created":
    case "session.updated": {
      const info = (props.info ?? {}) as Record<string, unknown>
      const where = str(info.directory)
      if (where) state.directory.set(sessionID, where)
      const parent = str(info.parentID)
      const before = state.parent.get(sessionID)
      if (parent) state.parent.set(sessionID, parent)
      return before !== parent && isLive(state, sessionID)
    }
    case "session.deleted":
      state.parent.delete(sessionID)
      state.directory.delete(sessionID)
      return clearSession(state, sessionID)
    case "session.status": {
      const status = (props.status as { type?: unknown } | undefined)?.type
      if (status === "busy" || status === "retry") {
        const before = state.status.get(sessionID)
        state.status.set(sessionID, status)
        return before !== status
      }
      // A request dropped by a cancel sends no reply event, so an idle session waits on nothing.
      return clearSession(state, sessionID)
    }
    case "permission.asked":
      return add(state.permission, sessionID, str(props.id) ?? "?")
    case "permission.replied":
      return remove(state.permission, sessionID, str(props.requestID) ?? "?")
    case "question.asked":
      return add(state.question, sessionID, str(props.id) ?? "?")
    case "question.replied":
    case "question.rejected":
      return remove(state.question, sessionID, str(props.requestID) ?? "?")
  }
  return false
}

export function root(state: State, id: string) {
  let current = id
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const parent = state.parent.get(current)
    if (!parent || parent === id) break
    current = parent
  }
  return current
}

/** The top-level sessions to write, one each, in a stable order (by ID) so an unchanged state writes the same file. */
export function snapshot(state: State): LiveSession[] {
  const out = new Map<string, LiveSession>()
  const entry = (id: string) => {
    const top = root(state, id)
    let item = out.get(top)
    if (!item) {
      item = {
        sessionID: top,
        directory: state.directory.get(top) ?? state.directory.get(id) ?? "",
        status: "idle",
        permission: 0,
        question: 0,
      }
      out.set(top, item)
    }
    return item
  }
  for (const [id, status] of state.status) {
    const item = entry(id)
    if (item.status !== "busy") item.status = status
  }
  for (const [id, set] of state.permission) if (set.size) entry(id).permission += set.size
  for (const [id, set] of state.question) if (set.size) entry(id).question += set.size
  return [...out.values()].filter((x) => x.directory).sort((a, b) => a.sessionID.localeCompare(b.sessionID))
}

// ---------------------------------------------------------------------------------------------------------
// Other processes' files (pure)

export function parse(text: string): LiveFile | undefined {
  try {
    const value = JSON.parse(text) as Partial<LiveFile>
    if (value?.version !== 1 || !Number.isInteger(value.pid) || typeof value.updated !== "number") return undefined
    if (!Array.isArray(value.sessions)) return undefined
    const client: LiveClient = value.client === "server" ? "server" : "terminal"
    const sessions = value.sessions.filter(
      (s): s is LiveSession =>
        !!s &&
        typeof s.sessionID === "string" &&
        typeof s.directory === "string" &&
        (s.status === "busy" || s.status === "retry" || s.status === "idle") &&
        Number.isInteger(s.permission) &&
        Number.isInteger(s.question),
    )
    return { version: 1, pid: value.pid!, client, updated: value.updated, sessions }
  } catch {
    return undefined
  }
}

/** Merge the files of live processes other than `self`; later files win for a session both report. */
export function merge(input: {
  files: readonly (LiveFile | undefined)[]
  self: number
  now: number
  alive: (pid: number) => boolean
}): LiveEntry[] {
  const out = new Map<string, LiveEntry>()
  const files = input.files
    .filter(
      (f): f is LiveFile => !!f && f.pid !== input.self && input.now - f.updated <= STALE_MS && input.alive(f.pid),
    )
    .sort((a, b) => a.updated - b.updated)
  for (const file of files)
    for (const s of file.sessions) out.set(s.sessionID, { ...s, pid: file.pid, client: file.client })
  return [...out.values()].sort((a, b) => a.sessionID.localeCompare(b.sessionID))
}

export function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

// ---------------------------------------------------------------------------------------------------------
// Writer: every process that runs sessions

let writer: { file: string; state: State; timer?: ReturnType<typeof setTimeout>; wrote: boolean } | undefined
const changeListeners = new Set<() => void>()

/** This process's own busy and waiting top-level sessions (what it writes), or none before start(). */
export function own(): LiveSession[] {
  return writer ? snapshot(writer.state) : []
}

/** Called after every change to own(), in this process. Returns the unsubscribe function. */
export function onOwnChange(fn: () => void) {
  changeListeners.add(fn)
  return () => {
    changeListeners.delete(fn)
  }
}

function write(client: LiveClient) {
  if (!writer) return
  if (writer.timer) clearTimeout(writer.timer)
  writer.timer = undefined
  const sessions = snapshot(writer.state)
  try {
    if (sessions.length === 0) {
      if (writer.wrote) fs.rmSync(writer.file, { force: true })
      writer.wrote = false
      return
    }
    fs.mkdirSync(path.dirname(writer.file), { recursive: true, mode: 0o700 })
    const body: LiveFile = { version: 1, pid: process.pid, client, updated: Date.now(), sessions }
    const tmp = `${writer.file}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 })
      fs.renameSync(tmp, writer.file)
    } catch (err) {
      quiet(() => fs.rmSync(tmp, { force: true }))
      throw err
    }
    writer.wrote = true
  } catch {
    // The board is a convenience: a full or read-only disk must never break a session.
  }
}

function quiet(fn: () => void) {
  try {
    fn()
  } catch {}
}

/** Start writing this process's live sessions. Idempotent; the first caller's client label stays. */
export function start(client: LiveClient) {
  if (writer) return
  writer = { file: path.join(dir(), `${process.pid}.json`), state: empty(), wrote: false }
  const current = writer
  GlobalBus.on("event", (event) => {
    if (!apply(current.state, event)) return
    for (const fn of changeListeners) quiet(fn)
    const type = (event.payload as { type?: string } | undefined)?.type
    if (type === "global.disposed" || type === "server.instance.disposed") return write(client)
    if (!current.timer) current.timer = setTimeout(() => write(client), WRITE_DELAY_MS)
  })
  setInterval(() => {
    if (current.wrote) write(client)
  }, HEARTBEAT_MS).unref?.()
  // Guarded: a throw here would turn a finished run into a crash with a non-zero exit code.
  process.once("exit", () => {
    if (current.wrote) quiet(() => fs.rmSync(current.file, { force: true }))
  })
}

// ---------------------------------------------------------------------------------------------------------
// Reader: a listening server, for the app it serves

let reader: { last: string; sessions: LiveEntry[] } | undefined

export function read(): LiveEntry[] {
  let all: string[] = []
  try {
    all = fs.readdirSync(dir())
  } catch {
    return []
  }
  const now = Date.now()
  // A process killed between writing its temporary file and renaming it leaves the temporary file behind.
  for (const name of all) {
    if (!/^\d+\.json\.[a-z0-9]*\.tmp$/.test(name)) continue
    const where = path.join(dir(), name)
    quiet(() => {
      if (now - fs.statSync(where).mtimeMs > STALE_MS) fs.rmSync(where, { force: true })
    })
  }
  const names = all.filter((name) => /^\d+\.json$/.test(name))
  const files = names.map((name) => {
    try {
      return parse(fs.readFileSync(path.join(dir(), name), "utf8"))
    } catch {
      return undefined
    }
  })
  // A file left by a process that died is removed; one that is only late is skipped.
  for (const file of files) {
    if (!file || file.pid === process.pid || alive(file.pid)) continue
    quiet(() => fs.rmSync(path.join(dir(), `${file.pid}.json`), { force: true }))
  }
  return merge({ files, self: process.pid, now, alive })
}

export function event(sessions: LiveEntry[]) {
  return { payload: { type: EVENT, properties: { sessions } } }
}

/** Watch the other processes' files and publish changes on the global bus. Idempotent. */
export function watch() {
  if (reader) return
  const current = (reader = { last: "[]", sessions: [] as LiveEntry[] })
  // The folder watch. Re-armed when the folder was removed or replaced (a watch on a deleted folder stops
  // reporting without an error on Linux) or when the watch reports an error (Windows, on removal), so the app
  // never falls back to the slow periodic scan for good.
  let watched: { watcher: fs.FSWatcher; ino: number } | undefined
  const arm = () => {
    let ino: number
    try {
      fs.mkdirSync(dir(), { recursive: true, mode: 0o700 })
      ino = fs.statSync(dir()).ino
    } catch {
      return
    }
    if (watched?.ino === ino) return
    const old = watched
    watched = undefined
    if (old) quiet(() => old.watcher.close())
    try {
      const watcher = fs.watch(dir(), { persistent: false }, soon)
      const mine = { watcher, ino }
      watcher.on("error", () => {
        quiet(() => watcher.close())
        if (watched === mine) watched = undefined
        soon()
      })
      watched = mine
    } catch {
      // Without a watcher the periodic scan below still catches up.
    }
  }
  const scan = () => {
    arm()
    const sessions = read()
    const text = JSON.stringify(sessions)
    if (text === current.last) return
    current.last = text
    current.sessions = sessions
    GlobalBus.emit("event", event(sessions))
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const soon = () => {
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      scan()
    }, SCAN_DELAY_MS)
  }
  // Catches files that went stale without a change event (a process that stopped refreshing its file).
  setInterval(scan, HEARTBEAT_MS).unref?.()
  // Cheap check for the processes currently shown: one signal-0 call each, a rescan only when one is gone.
  setInterval(() => {
    if (current.sessions.some((entry) => !alive(entry.pid))) scan()
  }, LIVENESS_MS).unref?.()
  scan()
}

/** The other processes' sessions as last read, or undefined when this process does not watch. */
export function current(): LiveEntry[] | undefined {
  return reader?.sessions
}

export * as SessionLive from "./live"
