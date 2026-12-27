import { Server } from "@/server/server"
import { InstanceRuntime } from "@/project/instance-runtime"
import { Rpc } from "@/util/rpc"
import { upgrade } from "@/cli/upgrade"
import { Config } from "@/config/config"
import { GlobalBus } from "@/bus/global"
import { SessionLive } from "@/session/live"
import { ServerAuth } from "@/server/auth"
import { writeHeapSnapshot } from "node:v8"
import { Heap } from "@/cli/heap"
import { AppRuntime } from "@/effect/app-runtime"
import { Effect } from "effect"
import { disposeAllInstancesAndEmitGlobalDisposed } from "@/server/global-lifecycle"
import { createRemoteControl, type RemoteStatus } from "@/remote"
import { inProcessDispatch } from "@/remote/in-process"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { permissionModeOf, type PermissionMode } from "@opencode-ai/core/permission/mode"
import { exitTestBrowsers } from "@/hands/local/backend"

Heap.start()

// Bun ends a worker thread at the first failure nobody handles, and the screen would wait for its answers for ever. A
// background task (a plugin's, say) must not take the whole engine with it.
const failed = (error: unknown) =>
  void AppRuntime.runPromise(
    Effect.logError("background task failed", {
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    }),
  ).catch(() => {})
process.on("unhandledRejection", failed)
process.on("uncaughtException", failed)

// This worker is a terminal's, also when it opens a listener (`--port`, `--mdns`): label its sessions before
// Server.listen would claim them for an app (the first label stays).
SessionLive.start("terminal")

// Subscribe to global events and forward them via RPC
GlobalBus.on("event", (event) => {
  Rpc.emit("global.event", event)
})

let server: Awaited<ReturnType<typeof Server.listen>> | undefined
let remote: ReturnType<typeof createRemoteControl> | undefined
// 22 Nov (audit 13): the permission mode the TUI last reported (rpc remoteMode). The Remote Control tunnel puts
// its rules on a session before a phone request makes the model run there. Manual until the TUI says otherwise.
let permissionMode: PermissionMode = "manual"

export const rpc = {
  async fetch(input: { url: string; method: string; headers: Record<string, string>; body?: string }) {
    const headers = { ...input.headers }
    const auth = ServerAuth.header()
    if (auth && !headers["authorization"] && !headers["Authorization"]) {
      headers["Authorization"] = auth
    }
    const request = new Request(input.url, {
      method: input.method,
      headers,
      body: input.body,
    })
    const response = await Server.Default().app.fetch(request)
    const body = await response.text()
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      body,
    }
  },
  snapshot() {
    const result = writeHeapSnapshot("server.heapsnapshot")
    return result
  },
  async server(input: { port: number; hostname: string; mdns?: boolean; cors?: string[]; password?: string }) {
    if (server) await server.stop(true)
    // listeners read auth from env via a fresh ConfigProvider per listen, so
    // setting it here arms Basic auth for the TCP listener without touching
    // the in-process transport (Flag/default config snapshot at module load)
    if (input.password) process.env.OPENCODE_SERVER_PASSWORD = input.password
    server = await Server.listen({ port: input.port, hostname: input.hostname, mdns: input.mdns, cors: input.cors })
    return { url: server.url.toString() }
  },
  async serverStop() {
    if (server) await server.stop(true)
    server = undefined
  },
  async remoteStart(input: { directory: string }) {
    remote ??= createRemoteControl({
      directory: input.directory,
      version: InstallationVersion,
      dispatch: inProcessDispatch,
      mode: () => permissionMode,
      onStatus: (status: RemoteStatus) => Rpc.emit("remote.status", status),
    })
    return remote.start()
  },
  async remoteMode(input: { mode: PermissionMode }) {
    // anything but an exact "auto" is manual
    permissionMode = permissionModeOf(input?.mode)
  },
  async remoteStop() {
    remote?.stop()
  },
  async remoteSession(input: { title?: string; sessionID?: string; directory?: string }) {
    remote?.setSession(input)
  },
  async checkUpgrade(input: { directory: string }) {
    await InstanceRuntime.load({ directory: input.directory })
    await upgrade().catch(() => {})
  },
  async reload() {
    await AppRuntime.runPromise(
      Effect.gen(function* () {
        const cfg = yield* Config.Service
        yield* cfg.invalidate()
        yield* disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true })
      }),
    )
  },
  async shutdown() {
    remote?.stop()
    exitTestBrowsers() // bounded, whatever disposal takes
    try {
      await InstanceRuntime.disposeAllInstances()
    } finally {
      // A worker thread hears neither the process's exit nor its signals, so the test browser ends here.
      // Again after disposal: catches a browser a running tool started meanwhile.
      exitTestBrowsers()
    }
    if (server) await server.stop(true)
  },
}

Rpc.listen(rpc)
