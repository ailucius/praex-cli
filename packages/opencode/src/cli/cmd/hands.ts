import os from "node:os"
import path from "node:path"
import type { Argv } from "yargs"
import { Effect } from "effect"
import { Config } from "@/config/config"
import { cmd } from "./cmd"
import { effectCmd } from "../effect-cmd"
import { HandsClient } from "../../hands/client"
import { HandsError } from "../../hands/errors"
import {
  EXTENSION_IDS,
  hostStatus,
  install,
  isInstalled,
  uninstall,
} from "../../hands/install"

const isCompiled = () => Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN")

/** The program the launcher runs: this binary when compiled, bun plus the entry file from source. */
function launchTarget(): { binary: string; args: string[] } {
  if (isCompiled()) return { binary: process.execPath, args: [] }
  return { binary: process.execPath, args: ["run", path.resolve(import.meta.dir, "../../index.ts")] }
}

type SessionRow = { session?: unknown; title?: unknown; tabs?: unknown }
type ExtensionState = { version?: unknown; sessions?: unknown } | null | undefined

/** What `praex hands status` prints about a connected extension: its version, then one line per session. */
export function statusLines(state: ExtensionState): string[] {
  const version = typeof state?.version === "string" && state.version ? `, version ${state.version}` : ""
  const lines = [`Browser extension: connected${version}`]
  if (!Array.isArray(state?.sessions)) return lines
  const sessions = state.sessions as SessionRow[]
  lines.push(`Connected sessions: ${sessions.length || "none"}`)
  for (const row of sessions) {
    const name = typeof row?.title === "string" && row.title ? row.title : String(row?.session ?? "unknown")
    const tabs = Number(row?.tabs) || 0
    lines.push(`  ${name}: ${tabs} ${tabs === 1 ? "tab" : "tabs"}`)
  }
  return lines
}

/** What a successful `praex hands install` prints. */
export function installLines(browsers: string[]): string[] {
  return [
    `Host registered for: ${browsers.join(", ")}`,
    "Next, in chrome://extensions turn on Developer mode, choose Load unpacked and pick packages/hands-extension/dist. Then praex hands status shows the connection.",
    "Any process running as your user can use the local Hands socket. It never leaves this computer.",
  ]
}

export async function runStatus(opts: {
  platform: NodeJS.Platform
  home: string
  socket?: string
  print: (line: string) => void
}) {
  const { browsers, moved } = hostStatus({ platform: opts.platform, home: opts.home })
  opts.print(`Browsers with the host installed: ${browsers.length ? browsers.join(", ") : "none"}`)
  if (moved) opts.print("The praex binary moved. Run praex hands install again.")
  let client: HandsClient
  try {
    client = await HandsClient.connect({ socket: opts.socket, timeoutMs: 500 })
  } catch (error) {
    if (error instanceof HandsError && error.code !== "not_running") opts.print(error.message)
    else opts.print("Browser extension: not connected")
    return
  }
  try {
    const state = await client.call<ExtensionState>("", "state", {}, { timeoutMs: 2000 })
    for (const line of statusLines(state)) opts.print(line)
  } catch {
    opts.print("Browser extension: connected")
  } finally {
    client.close()
  }
}

const InstallCommand = effectCmd({
  command: "install",
  describe: "register the browser host and turn on browser control",
  instance: false,
  handler: Effect.fn("Cli.hands.install")(function* () {
    const { binary, args } = launchTarget()
    const res = install({
      platform: process.platform,
      home: os.homedir(),
      binary,
      args,
      extensionIds: EXTENSION_IDS,
      onlyExisting: true,
    })
    if (!res.browsers.length) {
      console.log("No Chromium browser profile was found. Open Chrome once, then run praex hands install again.")
      return
    }
    const config = yield* Config.Service
    yield* config.updateGlobal({ hands: { enabled: true } })
    for (const line of installLines(res.browsers)) console.log(line)
  }),
})

const StatusCommand = cmd({
  command: "status",
  describe: "show the host, the extension and connected sessions",
  handler: async () => {
    await runStatus({ platform: process.platform, home: os.homedir(), print: (line) => console.log(line) })
  },
})

const UninstallHandsCommand = effectCmd({
  command: "uninstall",
  describe: "remove the browser host and turn off browser control",
  instance: false,
  handler: Effect.fn("Cli.hands.uninstall")(function* () {
    const res = uninstall({ platform: process.platform, home: os.homedir() })
    const config = yield* Config.Service
    yield* config.updateGlobal({ hands: { enabled: false } })
    console.log(res.removed.length ? `Removed ${res.removed.length} item(s).` : "Nothing to remove.")
    if (!isInstalled({ platform: process.platform, home: os.homedir() })) console.log("Browser control is off.")
  }),
})

const HostCommand = cmd({
  command: "host",
  describe: false,
  handler: async () => {
    const { runHost } = await import("../../hands/host")
    await runHost({ stdin: process.stdin, stdout: process.stdout })
    process.exit(0)
  },
})

export const HandsCommand = cmd({
  command: "hands",
  describe: false,
  builder: (yargs: Argv) =>
    yargs
      .command(InstallCommand)
      .command(StatusCommand)
      .command(UninstallHandsCommand)
      .command(HostCommand)
      .demandCommand(1, "Run praex hands install, status or uninstall."),
  handler: () => {},
})
