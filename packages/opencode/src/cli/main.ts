import yargs from "yargs"
import { hideBin } from "yargs/helpers"
import { RunCommand } from "./cmd/run"
import { ScheduleCommand } from "./cmd/schedule"
import { PulseCommand } from "./cmd/pulse"
import { GenerateCommand } from "./cmd/generate"
import { ProvidersCommand, LoginCommand, LogoutCommand } from "./cmd/providers"
import { AgentCommand } from "./cmd/agent"
import { UpgradeCommand } from "./cmd/upgrade"
import { UninstallCommand } from "./cmd/uninstall"
import { ModelsCommand } from "./cmd/models"
import { UI } from "./ui"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { FormatError } from "./error"
import { ServeCommand } from "./cmd/serve"
import { DebugCommand } from "./cmd/debug"
import { StatsCommand } from "./cmd/stats"
import { McpCommand } from "./cmd/mcp"
import { DoctorCommand } from "./cmd/doctor"
import { MigrateCommand } from "./cmd/migrate"
import { ExportCommand } from "./cmd/export"
import { ImportCommand } from "./cmd/import"
import { AttachCommand } from "./cmd/attach"
import { TuiThreadCommand } from "./cmd/tui"
import { AcpCommand } from "./cmd/acp"
import { EOL } from "os"
import { WebCommand } from "./cmd/web"
import { PrCommand } from "./cmd/pr"
import { SessionCommand } from "./cmd/session"
import { DbCommand } from "./cmd/db"
import { errorMessage } from "../util/error"
import { PluginCommand } from "./cmd/plug"
import { HandsCommand } from "./cmd/hands"
import { Heap } from "./heap"
import { cleanupOldBinaries } from "@/installation/praex-update"
import { InstallationLocal } from "@opencode-ai/core/installation/version"

const args = hideBin(process.argv)

// Windows: an update moves the running praex.exe aside as praex.exe.<id>.old (it cannot be
// overwritten while it runs). Remove those copies now that nothing should run from them; one
// still open in another terminal is skipped and goes on a later start. Awaited (one folder read)
// so it also happens for commands that exit at once, like --version, but never for more than
// 1.5 s (a slow or network folder); it never throws.
if (process.platform === "win32" && !InstallationLocal)
  await Promise.race([cleanupOldBinaries(), new Promise<void>((resolve) => setTimeout(resolve, 1500).unref())])

function show(out: string, stream: NodeJS.WriteStream = process.stdout) {
  const text = out.trimStart()
  if (!text.startsWith("praex ")) {
    stream.write(UI.logo() + EOL + EOL)
    stream.write(text + EOL)
    return
  }
  stream.write(out)
}

// 10-23: when the reader of our output goes away (a closed pipe), stop quietly like other CLIs instead of
// crashing with an unhandled EPIPE.
for (const stream of [process.stdout, process.stderr])
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE") process.exit(process.exitCode ?? 0)
    throw err
  })

// Resolves once a pipe's reader has taken everything we wrote. A pipe holds little, and process.exit() drops what still
// waits, so a long `praex export <id> | jq` was cut without an error. Only end() waits in Bun (1.4.5): an empty write
// calls back at once and writableLength stays 0. A terminal is left alone: exit handlers may still write to it.
const flushed = (stream: NodeJS.WriteStream) =>
  new Promise<void>((resolve) => (stream.isTTY || stream.destroyed ? resolve() : void stream.end(() => resolve())))

const hidden = <T extends { command?: string | readonly string[]; aliases?: string | readonly string[] }>(cmd: T): T => {
  const names = [cmd.command, cmd.aliases]
    .flat()
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim().split(/\s+/)[0])
  return names.some((n) => args.includes(n)) ? cmd : { ...cmd, describe: false }
}

const cli = yargs(args)
  .parserConfiguration({ "populate--": true })
  .scriptName("praex")
  .wrap(100)
  .help("help", "show help")
  .alias("help", "h")
  .version("version", "show version number", InstallationVersion)
  .alias("version", "v")
  .option("print-logs", {
    describe: "print logs to stderr",
    type: "boolean",
    hidden: true,
  })
  .option("log-level", {
    describe: "log level",
    type: "string",
    choices: ["DEBUG", "INFO", "WARN", "ERROR"],
    hidden: true,
  })
  .option("pure", {
    describe: "run without external plugins",
    type: "boolean",
    hidden: true,
  })
  .option("trust-workspace", {
    describe: "trust this folder's own config for this run, for CI (not saved)",
    type: "boolean",
    hidden: true,
  })
  .middleware(async (opts) => {
    if (opts.printLogs) process.env.OPENCODE_PRINT_LOGS = "1"
    if (opts.logLevel) process.env.OPENCODE_LOG_LEVEL = opts.logLevel
    if (opts.pure) {
      process.env.OPENCODE_PURE = "1"
    }
    // 29 Nov: workspace trust for this run (CI). Set in the environment so the server worker sees it too.
    if (opts.trustWorkspace) process.env.OPENCODE_TRUST_WORKSPACE = "1"

    Heap.start()

    process.env.AGENT = "1"
    process.env.OPENCODE = "1"
    process.env.OPENCODE_PID = String(process.pid)
  })
  .usage("")
  // Everyday commands in --help; server, protocol and maintenance commands still work directly and via `<cmd> --help`.
  .command(TuiThreadCommand)
  .command(RunCommand)
  .command(ScheduleCommand)
  .command(PulseCommand)
  .command(LoginCommand)
  .command(LogoutCommand)
  .command(ModelsCommand)
  .command(ProvidersCommand)
  .command(McpCommand)
  .command(DoctorCommand)
  .command(MigrateCommand)
  .command(UpgradeCommand)
  .command(UninstallCommand)
  .command(hidden(AgentCommand))
  .command(hidden(SessionCommand))
  .command(hidden(StatsCommand))
  .command(hidden(ExportCommand))
  .command(hidden(ImportCommand))
  .command(hidden(PrCommand))
  .command(hidden(PluginCommand))
  .command(hidden(AttachCommand))
  .command(hidden(ServeCommand))
  .command(hidden(WebCommand))
  .command(hidden(AcpCommand))
  .command(hidden(DebugCommand))
  .command(hidden(DbCommand))
  .command(hidden(GenerateCommand))
  .command(HandsCommand)
  .completion("completion", false)
  .fail((msg, err) => {
    if (
      msg?.startsWith("Unknown argument") ||
      msg?.startsWith("Not enough non-option arguments") ||
      msg?.startsWith("Invalid values:")
    ) {
      if (err) throw err
      cli.showHelp((out) => show(out, process.stderr))
    }
    if (err) throw err
    process.exit(1)
  })
  .strict()

try {
  if (args.includes("-h") || args.includes("--help")) {
    await cli.parse(args, (err: Error | undefined, _argv: unknown, out: string) => {
      if (err) throw err
      if (!out) return
      show(out, process.stdout)
    })
  } else {
    await cli.parse()
  }
} catch (e) {
  const formatted = FormatError(e)
  if (formatted) UI.error(formatted)
  if (formatted === undefined) {
    UI.error("Unexpected error" + EOL)
    process.stderr.write(errorMessage(e) + EOL)
  }
  process.exitCode = 1
} finally {
  // Some subprocesses don't react properly to SIGTERM and similar signals.
  // Most notably, some docker-container-based MCP servers don't handle such signals unless
  // run using `docker run --init`.
  // Explicitly exit to avoid any hanging subprocesses.
  await Promise.all([flushed(process.stdout), flushed(process.stderr)])
  process.exit()
}
