import * as http from "node:http"
import { isAbsolute } from "node:path"
import * as tls from "node:tls"
import { createSidecarRemote, type RemoteSessionInfo, type RemoteStartResult, type RemoteState } from "./sidecar-remote"

type NodeHttpWithEnvProxy = typeof http & {
  setGlobalProxyFromEnv: () => void
}

type NodeTlsWithSystemCertificates = typeof tls & {
  getCACertificates: (type: "default" | "system") => string[]
  setDefaultCACertificates: (certificates: string[]) => void
}

type StartCommand = {
  type: "start"
  hostname: string
  port: number
  password: string
  userDataPath: string
  /** Stage 2 item 14 part C (6 Dec): the web build of the app, served to a phone on Remote Control. Absolute. */
  webUIDir?: string
}

type StopCommand = { type: "stop" }
// Remote Control (item 14 part C). `id` pairs each request with its reply.
type RemoteStartCommand = { type: "remote-start"; id: number; directory: string; version?: string }
type RemoteStopCommand = { type: "remote-stop"; id: number }
type RemoteSessionCommand = { type: "remote-session"; info: RemoteSessionInfo }
type SidecarCommand = StartCommand | StopCommand | RemoteStartCommand | RemoteStopCommand | RemoteSessionCommand

type SidecarMessage =
  | { type: "ready" }
  | { type: "stopped" }
  | { type: "error"; error: { message: string; stack?: string } }
  | { type: "remote-result"; id: number; result: RemoteStartResult | RemoteState }
  | { type: "remote-state"; state: RemoteState }

type ParentPort = {
  postMessage(message: SidecarMessage): void
  on(event: "message", listener: (event: { data: unknown }) => void): void
}

type Listener = {
  stop(close?: boolean): void | Promise<void>
}

const parentPort = getParentPort()
let listener: Listener | undefined

const remote = createSidecarRemote({
  load: async () => {
    const server = await import("virtual:opencode-server")
    return { createRemoteControl: server.createRemoteControl, dispatch: server.inProcessDispatch }
  },
  onState: (state) => parentPort.postMessage({ type: "remote-state", state }),
})

parentPort.on("message", (event) => {
  const command = parseCommand(event.data)
  if (!command) return
  if (command.type === "stop") {
    void stop()
    return
  }
  if (command.type === "remote-start") {
    void remoteStart(command)
    return
  }
  if (command.type === "remote-stop") {
    parentPort.postMessage({ type: "remote-result", id: command.id, result: remote.stop() })
    return
  }
  if (command.type === "remote-session") {
    remote.session(command.info)
    return
  }
  void start(command)
})

async function remoteStart(command: RemoteStartCommand) {
  // Never load the server module before start() has armed its password (its flags read the env once, at load).
  const result: RemoteStartResult = listener
    ? await remote.start(command.directory, command.version).catch(() => ({
        ok: false as const,
        code: "connection" as const,
        message: "Couldn't start Remote Control. Check your connection and try again.",
      }))
    : { ok: false, code: "connection", message: "The Praex server is still starting. Try again in a moment." }
  parentPort.postMessage({ type: "remote-result", id: command.id, result })
}

async function start(command: StartCommand) {
  try {
    prepareSidecarEnv(command.password, command.userDataPath, command.webUIDir)
    ensureLoopbackNoProxy()
    useSystemCertificates()
    useEnvProxy()
    const { Server } = await import("virtual:opencode-server")

    listener = await Server.listen({
      port: command.port,
      hostname: command.hostname,
      username: "opencode",
      password: command.password,
      cors: ["oc://renderer"],
    })
    parentPort.postMessage({ type: "ready" })
  } catch (error) {
    parentPort.postMessage({ type: "error", error: serializeError(error) })
    setImmediate(() => process.exit(1))
  }
}

async function stop() {
  try {
    remote.stop()
    await listener?.stop()
  } finally {
    listener = undefined
    parentPort.postMessage({ type: "stopped" })
    setImmediate(() => process.exit(0))
  }
}

function prepareSidecarEnv(password: string, userDataPath: string, webUIDir?: string) {
  Object.assign(process.env, {
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_SERVER_PASSWORD: password,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? userDataPath,
  })
  // the server reads the app from here (packages/opencode/src/server/shared/ui.ts); a relative path is never used
  if (webUIDir && isAbsolute(webUIDir)) process.env.PRAEX_WEB_UI_DIR = webUIDir
}

function ensureLoopbackNoProxy() {
  const loopback = ["127.0.0.1", "localhost", "::1"]
  const upsert = (key: string) => {
    const items = (process.env[key] ?? "")
      .split(",")
      .map((value: string) => value.trim())
      .filter((value: string) => Boolean(value))

    for (const host of loopback) {
      if (items.some((value: string) => value.toLowerCase() === host)) continue
      items.push(host)
    }

    process.env[key] = items.join(",")
  }

  upsert("NO_PROXY")
  upsert("no_proxy")
}

function useSystemCertificates() {
  try {
    const nodeTls = tls as NodeTlsWithSystemCertificates
    nodeTls.setDefaultCACertificates([
      ...new Set([...nodeTls.getCACertificates("default"), ...nodeTls.getCACertificates("system")]),
    ])
  } catch (error) {
    console.warn("failed to load system certificates", error)
  }
}

function useEnvProxy() {
  try {
    ;(http as NodeHttpWithEnvProxy).setGlobalProxyFromEnv()
  } catch (error) {
    console.warn("failed to load proxy environment", error)
  }
}

function parseCommand(value: unknown): SidecarCommand | undefined {
  if (!value || typeof value !== "object") return
  const raw = value as Record<string, unknown>
  if (raw.type === "remote-start" && typeof raw.id === "number" && typeof raw.directory === "string")
    return {
      type: "remote-start",
      id: raw.id,
      directory: raw.directory,
      version: typeof raw.version === "string" ? raw.version : undefined,
    }
  if (raw.type === "remote-stop" && typeof raw.id === "number") return { type: "remote-stop", id: raw.id }
  if (raw.type === "remote-session" && raw.info && typeof raw.info === "object")
    return { type: "remote-session", info: raw.info as RemoteSessionInfo }
  const command = value as Partial<StartCommand | StopCommand>
  if (command.type === "stop") return { type: "stop" }
  if (command.type !== "start") return
  if (typeof command.hostname !== "string") return
  if (typeof command.port !== "number") return
  if (typeof command.password !== "string") return
  if (typeof command.userDataPath !== "string") return
  return {
    type: "start",
    hostname: command.hostname,
    port: command.port,
    password: command.password,
    userDataPath: command.userDataPath,
    webUIDir: typeof command.webUIDir === "string" ? command.webUIDir : undefined,
  }
}

function serializeError(error: unknown) {
  if (error instanceof Error) return { message: error.message, stack: error.stack }
  return { message: String(error) }
}

function getParentPort() {
  const port = process.parentPort as ParentPort | undefined
  if (!port) throw new Error("Sidecar parent port unavailable")
  return port
}
