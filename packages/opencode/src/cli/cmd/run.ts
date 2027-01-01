import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
// CLI entry point for `opencode run`.
//
// Handles three modes:
//   1. Non-interactive (default): sends a single prompt, streams events to
//      stdout, and exits when the session goes idle.
//   2. Interactive local (`--interactive`): boots the split-footer direct mode
//      with an in-process server (no external HTTP).
//   3. Interactive attach (`--interactive --attach`): connects to a running
//      opencode server and runs interactive mode against it.
//
// Also supports `--command` for slash-command execution, `--format json` for
// raw event streaming, `--continue` / `--session` for session resumption,
// and `--fork` for forking before continuing.
import type { Argv } from "yargs"
import path from "path"
import { pathToFileURL } from "url"
import { Effect } from "effect"
import { UI } from "../ui"
import { effectCmd } from "../effect-cmd"
import { EOL } from "os"
import { Filesystem } from "@/util/filesystem"
import { createOpencodeClient, type OpencodeClient, type ToolPart } from "@opencode-ai/sdk/v2"
import { FormatError, FormatUnknownError } from "../error"
import { INTERACTIVE_INPUT_ERROR, resolveInteractiveStdin } from "./run/runtime.stdin"
import { StartupWatch } from "./run/startup-watch"
import { isSignedOutMessage } from "@/plugin/praex-cloud"
import { headlessRules, isPermissionDenial, scheduleSource, scheduledSession } from "@/schedule/rules"
import { sessionFamily } from "./run/family"
import { joinCommandArguments } from "@/session/command-template"
import { CUT_TITLE } from "@/provider/local-room"

// What the model is told when a call needs approval in a run nobody is watching.
const HEADLESS_REFUSAL =
  "This run is not interactive, so nobody can approve this call. Do not stop: carry on with the job another way, " +
  "with the read, glob, grep, edit and write tools or with a plainer command."

const HEADLESS_DOOM_LOOP_REFUSAL =
  "Stopped a repeating tool-call loop. Do not repeat the same call or cycle again: inspect what actually changed, " +
  "edit the root cause directly, or try a different approach."

// PRAEX_LOOP_FACTS=1: the refusal says what repeated and since when nothing was edited, instead of the same general
// advice every time. Off until a comparison on unseen tasks shows it helps.
function loopRefusal(metadata: Record<string, unknown> | undefined): string {
  const on = process.env.PRAEX_LOOP_FACTS === "1"
  return on && typeof metadata?.advice === "string" ? metadata.advice : HEADLESS_DOOM_LOOP_REFUSAL
}

type ModelInput = Parameters<OpencodeClient["session"]["prompt"]>[0]["model"]

function pick(value: string | undefined): ModelInput | undefined {
  if (!value) return undefined
  const [providerID, ...rest] = value.split("/")
  return {
    providerID,
    modelID: rest.join("/"),
  } as ModelInput
}

// 10-22: stdin that is a pipe nobody closes (a parent process that keeps it open) made `praex run` wait
// for it forever before doing anything. With a prompt on the command line stdin is extra input: it is
// read when it starts within a few seconds and skipped with a note when nothing comes. Without one it
// is the prompt, so the run waits for it and says so.
const STDIN_WAIT_MS = 3000
// How long a run waits, after its last background subagent ended, for that result to start a new turn.
const BACKGROUND_GRACE_MS = 20_000
async function readPipedStdin(hasPrompt: boolean): Promise<string | undefined> {
  const reader = Bun.stdin.stream().getReader()
  const decoder = new TextDecoder()
  const firstRead = reader.read()
  firstRead.catch(() => {})
  const hint = setTimeout(() => {
    if (!hasPrompt) UI.println(UI.Style.TEXT_DIM + "Waiting for the prompt on stdin (end it with ctrl+d)" + UI.Style.TEXT_NORMAL)
  }, STDIN_WAIT_MS)
  const first = hasPrompt
    ? await Promise.race([firstRead, Bun.sleep(STDIN_WAIT_MS).then(() => undefined)])
    : await firstRead
  clearTimeout(hint)
  if (!first) {
    // let go of stdin: the pending read would otherwise keep the reader locked (audit C12)
    await reader.cancel().catch(() => {})
    UI.println(
      UI.Style.TEXT_DIM +
        `Nothing on stdin after ${STDIN_WAIT_MS / 1000} s, continuing without it (use < /dev/null to skip the wait)` +
        UI.Style.TEXT_NORMAL,
    )
    return undefined
  }
  const chunks = [first.done ? "" : decoder.decode(first.value, { stream: true })]
  while (!first.done) {
    const next = await reader.read()
    if (next.done) break
    chunks.push(decoder.decode(next.value, { stream: true }))
  }
  return chunks.join("") + decoder.decode()
}

function resolveRunInput(value?: string, piped?: string): string | undefined {
  if (!value) {
    return piped
  }

  if (!piped) {
    return value
  }

  return value + "\n" + piped
}

type FilePart = {
  type: "file"
  url: string
  filename: string
  mime: string
}

type Inline = {
  icon: string
  title: string
  description?: string
}

type SessionInfo = {
  id: string
  title?: string
  directory?: string
}

function inline(info: Inline) {
  const suffix = info.description ? UI.Style.TEXT_DIM + ` ${info.description}` + UI.Style.TEXT_NORMAL : ""
  UI.println(UI.Style.TEXT_NORMAL + info.icon, UI.Style.TEXT_NORMAL + info.title + suffix)
}

function block(info: Inline, output?: string) {
  UI.empty()
  inline(info)
  if (!output?.trim()) return
  UI.println(output)
  UI.empty()
}

function formatRunError(error: unknown) {
  return FormatError(error) ?? FormatUnknownError(error)
}

async function tool(part: ToolPart) {
  try {
    const { toolInlineInfo } = await import("./run/tool")
    const next = toolInlineInfo(part)
    if (next.mode === "block") {
      block(next, next.body)
      return
    }

    inline(next)
  } catch {
    inline({
      icon: "\u2699",
      title: part.tool,
    })
  }
}

async function toolError(part: ToolPart) {
  try {
    const { toolInlineInfo } = await import("./run/tool")
    const next = toolInlineInfo(part)
    inline({
      icon: "✗",
      title: `${next.title} failed`,
      ...(next.description && { description: next.description }),
    })
    return
  } catch {
    inline({
      icon: "✗",
      title: `${part.tool} failed`,
    })
  }
}

export const RunCommand = effectCmd({
  command: "run [message..]",
  describe: "run praex with a message",
  // --attach connects to a remote server (no local instance needed); the
  // default path runs an in-process server and needs the project instance.
  instance: (args) => !args.attach,
  // A local one-shot run must reach its session within the startup deadline (run/startup-watch).
  before: (args) => {
    if (!args.attach && !args.interactive) StartupWatch.start()
  },
  // For --dir without --attach, load instance for the resolved target dir.
  // The handler also chdirs (preserving the legacy order: chdir → file resolution).
  directory: (args) => (args.dir && !args.attach ? path.resolve(process.cwd(), args.dir) : process.cwd()),
  builder: (yargs: Argv) =>
    yargs
      .positional("message", {
        describe: "message to send",
        type: "string",
        array: true,
        default: [],
      })
      .option("command", {
        describe: "the command to run, use message for args",
        type: "string",
      })
      .option("continue", {
        alias: ["c"],
        describe: "continue the last session",
        type: "boolean",
      })
      .option("session", {
        alias: ["s"],
        describe: "session id to continue",
        type: "string",
      })
      .option("fork", {
        describe: "fork the session before continuing (requires --continue or --session)",
        type: "boolean",
      })
      .option("share", {
        type: "boolean",
        describe: "share a read-only snapshot of the session on praex.ai when the run finishes",
      })
      .option("model", {
        type: "string",
        alias: ["m"],
        describe: "model to use in the format of provider/model",
      })
      .option("agent", {
        type: "string",
        describe: "agent to use",
      })
      .option("format", {
        type: "string",
        choices: ["default", "json"],
        default: "default",
        describe: "format: default (formatted) or json (raw JSON events)",
      })
      .option("file", {
        alias: ["f"],
        type: "string",
        array: true,
        describe: "file(s) to attach to message",
      })
      .option("title", {
        type: "string",
        describe: "title for the session (uses truncated prompt if no value provided)",
      })
      .option("attach", {
        type: "string",
        describe: "attach to a running praex server (e.g., http://localhost:4096)",
      })
      .option("password", {
        alias: ["p"],
        type: "string",
        describe: "basic auth password (defaults to PRAEX_SERVER_PASSWORD)",
      })
      .option("username", {
        alias: ["u"],
        type: "string",
        describe: "basic auth username (defaults to PRAEX_SERVER_USERNAME)",
      })
      .option("dir", {
        type: "string",
        describe: "directory to run in, path on remote server if attaching",
      })
      .option("port", {
        type: "number",
        describe: "port for the local server (defaults to random port if no value provided)",
      })
      .option("variant", {
        type: "string",
        describe: "model variant (provider-specific reasoning effort, e.g., high, max, minimal)",
      })
      .option("thinking", {
        type: "boolean",
        describe: "show thinking blocks",
      })
      .option("replay", {
        type: "boolean",
        default: true,
        describe: "replay interactive session history on resume and after resize (use --no-replay to disable)",
      })
      .option("replay-limit", {
        type: "number",
        describe: "cap visible interactive replay to the newest N messages",
      })
      .option("interactive", {
        alias: ["i"],
        type: "boolean",
        describe: "run in direct interactive split-footer mode",
        default: false,
      })
      .option("dangerously-skip-permissions", {
        type: "boolean",
        describe: "auto-approve permissions that are not explicitly denied (dangerous!)",
        default: false,
      })
      .option("demo", {
        type: "boolean",
        default: false,
        describe: "enable direct interactive demo slash commands; pass one as the message to run it immediately",
      })
      .option("branch-backtrack", {
        type: "boolean",
        default: false,
        describe: "opt-in CoW workspace + context snapshot backtracking on dead-end loops (PRAEX_BRANCH_BACKTRACK=1)",
      })
      .option("hyper-verify", {
        type: "boolean",
        default: false,
        describe: "run parallel isolated worktree candidates with PatchFusion consensus (plain prompt, 3 tries, no critic by default) and apply the winning patch",
      })
      .option("branches", {
        type: "number",
        default: 3,
        describe: "number of parallel worktree candidates for --hyper-verify (1 to 6)",
      })
      .option("verify-cmd", {
        type: "string",
        describe: "deterministic shell verification command run inside each --hyper-verify worktree",
      })
      .option("escalate-model", {
        type: "string",
        describe: "optional frontier provider/model used for the final escalation branch in --hyper-verify",
      })
      .option("hyper-verify-dry-run", {
        type: "boolean",
        default: false,
        describe: "run --hyper-verify and print the proof receipt without applying the winning patch",
      }),
  handler: Effect.fn("Cli.run")(function* (args) {
    const { Agent } = yield* Effect.promise(() => import("@/agent/agent"))
    const { RuntimeFlags } = yield* Effect.promise(() => import("@/effect/runtime-flags"))
    const { InstanceRef } = yield* Effect.promise(() => import("@/effect/instance-ref"))
    const { ServerAuth } = yield* Effect.promise(() => import("@/server/auth"))
    const agentSvc = yield* Agent.Service
    const flags = yield* RuntimeFlags.Service
    const localInstance = yield* InstanceRef
    StartupWatch.step("starting the run")
    // 29 Nov (workspace trust): a run has nobody to ask, so an untrusted folder's own plugins, MCP servers, tools
    // and permission rules stay off. Say so on stderr (stdout may be JSON) and how to load them in CI.
    if (localInstance && !args.attach) {
      const { Config } = yield* Effect.promise(() => import("@/config/config"))
      const trust = yield* Config.Service.use((svc) => svc.trust()).pipe(
        Effect.provideService(InstanceRef, localInstance),
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      if (trust?.status === "restricted") {
        process.stderr.write(
          [
            `!  Restricted folder: skipped this project's own config that would run code or change permissions:`,
            ...trust.items.map((item) => `   - ${item.text}`),
            `   Pass --trust-workspace (or set PRAEX_TRUST_WORKSPACE=1) to load it, or trust the folder once in the TUI.`,
            "",
          ].join("\n"),
        )
      }
    }
    yield* Effect.promise(async () => {
      const rawMessage = [...args.message, ...(args["--"] || [])].join(" ")
      const thinking = args.interactive ? (args.thinking ?? true) : (args.thinking ?? false)
      // 10-23: a non-interactive local run has nobody watching. 12-08: the session loop (in this process) then
      // answers a top-level turn that used tools and ends on a question with one hidden nudge, since nobody can
      // reply to it (session/nudge.ts, "question").
      if (!args.interactive && !args.attach) process.env.PRAEX_HEADLESS = "1"
      const die = (message: string): never => {
        UI.error(message)
        process.exit(1)
      }
      const dieInteractive = (error: unknown): never => {
        if (error instanceof Error && error.message === INTERACTIVE_INPUT_ERROR) {
          die(error.message)
        }

        throw error
      }

      // 10-22: arguments are quoted only for --command, where a command template splits its arguments
      // ($1, $2). A plain prompt (`praex run "fix the tests"`) used to reach the model wrapped in literal
      // quotes, as if the user had quoted someone else's text.
      const words = [...args.message, ...(args["--"] || [])]
      let message = args.command ? joinCommandArguments(words) : words.join(" ")

      if (args["branch-backtrack"]) {
        process.env.PRAEX_BRANCH_BACKTRACK = "1"
      }

      if (args["hyper-verify"]) {
        if (args.interactive) die("--hyper-verify cannot be used with --interactive")
        if (args.attach) die("--hyper-verify cannot be used with --attach")
        if (args.command) die("--hyper-verify cannot be used with --command")
      }

      if (args.interactive && args.command) {
        die("--interactive cannot be used with --command")
      }

      if (args.demo && !args.interactive) {
        die("--demo requires --interactive")
      }

      if (args.interactive && args.format === "json") {
        die("--interactive cannot be used with --format json")
      }

      if (args["replay-limit"] !== undefined && !args.interactive) {
        die("--replay-limit requires --interactive")
      }

      if (
        args["replay-limit"] !== undefined &&
        (!Number.isInteger(args["replay-limit"]) || args["replay-limit"] <= 0)
      ) {
        die("--replay-limit must be a positive integer")
      }

      if (args.interactive && !process.stdout.isTTY) {
        die("--interactive requires a TTY stdout")
      }

      if (args.interactive) {
        try {
          resolveInteractiveStdin().cleanup?.()
        } catch (error) {
          dieInteractive(error)
        }
      }

      const replay = args.replay || args["replay-limit"] !== undefined

      const root = Filesystem.resolve(process.env.PWD ?? process.cwd())
      const directory = (() => {
        if (!args.dir) return args.attach ? undefined : root
        if (args.attach) return args.dir

        try {
          process.chdir(path.isAbsolute(args.dir) ? args.dir : path.join(root, args.dir))
          return process.cwd()
        } catch {
          UI.error("Failed to change directory to " + args.dir)
          process.exit(1)
        }
      })()
      const attachHeaders = args.attach
        ? ServerAuth.headers({ password: args.password, username: args.username })
        : undefined
      const attachSDK = (dir?: string) => {
        return createOpencodeClient({
          baseUrl: args.attach!,
          directory: dir,
          headers: attachHeaders,
        })
      }

      const files: FilePart[] = []
      if (args.file) {
        const list = Array.isArray(args.file) ? args.file : [args.file]

        for (const filePath of list) {
          const resolvedPath = path.resolve(args.attach ? root : (directory ?? root), filePath)
          if (!(await Filesystem.exists(resolvedPath))) {
            UI.error(`File not found: ${filePath}`)
            process.exit(1)
          }

          const mime = (await Filesystem.isDir(resolvedPath)) ? "application/x-directory" : "text/plain"

          files.push({
            type: "file",
            url: pathToFileURL(resolvedPath).href,
            filename: path.basename(resolvedPath),
            mime,
          })
        }
      }

      const hasPrompt = message.trim().length > 0 || !!args.command
      // the wait for a prompt on stdin is the user's, not startup
      const watched = StartupWatch.running()
      if (!hasPrompt) StartupWatch.stop()
      StartupWatch.step("reading stdin")
      const piped = process.stdin.isTTY ? undefined : await readPipedStdin(hasPrompt)
      if (watched && !StartupWatch.running()) StartupWatch.start()
      message = resolveRunInput(message, piped) ?? ""
      const initialInput = resolveRunInput(rawMessage, piped)

      if (message.trim().length === 0 && !args.command && !args.interactive) {
        UI.error("You must provide a message or a command")
        process.exit(1)
      }

      if (args.fork && !args.continue && !args.session) {
        UI.error("--fork requires --continue or --session")
        process.exit(1)
      }

      const rules: PermissionV1.Ruleset = args.interactive
        ? []
        : headlessRules({ mayLeave: Boolean(args["dangerously-skip-permissions"]) })

      // 10 Dec: a scheduled run (started by the OS scheduler, env PRAEX_SESSION_SOURCE=schedule:<name>) is local and
      // headless: its session is tagged with the source and the scheduled rules come first, so the headless denies
      // (question, plan) still win over the auto allow. Without the env var nothing here changes.
      const scheduled = scheduledSession(rules, !args.interactive && !args.attach ? scheduleSource() : undefined)

      function title() {
        if (args.title === undefined) return
        if (args.title !== "") return args.title
        return message.slice(0, 50) + (message.length > 50 ? "..." : "")
      }

      async function session(sdk: OpencodeClient): Promise<SessionInfo | undefined> {
        if (args.session) {
          const current = await sdk.session
            .get({
              sessionID: args.session,
            })
            .catch(() => undefined)

          if (!current?.data) {
            UI.error("Session not found")
            process.exit(1)
          }

          if (args.fork) {
            const forked = await sdk.session.fork({
              sessionID: args.session,
            })
            const id = forked.data?.id
            if (!id) {
              return
            }

            return {
              id,
              title: forked.data?.title ?? current.data.title,
              directory: forked.data?.directory ?? current.data.directory,
            }
          }

          return {
            id: current.data.id,
            title: current.data.title,
            directory: current.data.directory,
          }
        }

        const base = args.continue ? (await sdk.session.list()).data?.find((item) => !item.parentID) : undefined

        if (base && args.fork) {
          const forked = await sdk.session.fork({
            sessionID: base.id,
          })
          const id = forked.data?.id
          if (!id) {
            return
          }

          return {
            id,
            title: forked.data?.title ?? base.title,
            directory: forked.data?.directory ?? base.directory,
          }
        }

        if (base) {
          return {
            id: base.id,
            title: base.title,
            directory: base.directory,
          }
        }

        const name = title()
        const result = await sdk.session.create({
          title: name,
          permission: [...scheduled.permission],
          ...(scheduled.metadata ? { metadata: scheduled.metadata } : {}),
        })
        const id = result.data?.id
        if (!id) {
          return
        }

        return {
          id,
          title: result.data?.title ?? name,
          directory: result.data?.directory,
        }
      }

      // --share: a read-only snapshot once the run is done (Praex Share is never live or automatic).
      async function share(sdk: OpencodeClient, sessionID: string) {
        if (!args.share) return
        const res = await sdk.session.share({ sessionID }).catch((error) => ({ error, data: undefined }))
        if (res.data?.share?.url) {
          UI.println(UI.Style.TEXT_INFO_BOLD + "~  " + res.data.share.url)
          return
        }
        const error = res.error as { message?: string; data?: { message?: string } } | undefined
        UI.println(UI.Style.TEXT_DANGER_BOLD + "!  " + (error?.message || error?.data?.message || "Couldn't share this session."))
      }
      // Interactive runs share with /share, at the moment the user picks.
      const noShare = async () => {}

      async function createFreshSession(
        sdk: OpencodeClient,
        input: { agent: string | undefined; model: ModelInput | undefined; variant: string | undefined },
      ): Promise<SessionInfo> {
        const result = await sdk.session.create({
          title: args.title !== undefined && args.title !== "" ? args.title : undefined,
          agent: input.agent,
          model: input.model
            ? {
                providerID: input.model.providerID,
                id: input.model.modelID,
                variant: input.variant,
              }
            : undefined,
          permission: [...rules],
        })
        const id = result.data?.id
        if (!id) {
          throw new Error("Failed to create session")
        }

        return {
          id,
          title: result.data?.title,
        }
      }

      async function current(sdk: OpencodeClient): Promise<string> {
        if (!args.attach) {
          return directory ?? root
        }

        const next = await sdk.path
          .get()
          .then((x) => x.data?.directory)
          .catch(() => undefined)
        if (next) {
          return next
        }

        UI.error("Failed to resolve remote directory")
        process.exit(1)
      }

      async function localAgent() {
        if (!args.agent) return undefined
        const name = args.agent

        const entry = await Effect.runPromise(
          agentSvc.get(name).pipe(Effect.provideService(InstanceRef, localInstance)),
        )
        if (!entry) {
          UI.println(
            UI.Style.TEXT_WARNING_BOLD + "!",
            UI.Style.TEXT_NORMAL,
            `agent "${name}" not found. Falling back to default agent`,
          )
          return undefined
        }
        if (entry.mode === "subagent") {
          UI.println(
            UI.Style.TEXT_WARNING_BOLD + "!",
            UI.Style.TEXT_NORMAL,
            `agent "${name}" is a subagent, not a primary agent. Falling back to default agent`,
          )
          return undefined
        }
        return name
      }

      async function attachAgent(sdk: OpencodeClient) {
        if (!args.agent) return undefined
        const name = args.agent

        const modes = await sdk.app
          .agents(undefined, { throwOnError: true })
          .then((x) => x.data ?? [])
          .catch(() => undefined)

        if (!modes) {
          UI.println(
            UI.Style.TEXT_WARNING_BOLD + "!",
            UI.Style.TEXT_NORMAL,
            `failed to list agents from ${args.attach}. Falling back to default agent`,
          )
          return undefined
        }

        const agent = modes.find((a) => a.name === name)
        if (!agent) {
          UI.println(
            UI.Style.TEXT_WARNING_BOLD + "!",
            UI.Style.TEXT_NORMAL,
            `agent "${name}" not found. Falling back to default agent`,
          )
          return undefined
        }

        if (agent.mode === "subagent") {
          UI.println(
            UI.Style.TEXT_WARNING_BOLD + "!",
            UI.Style.TEXT_NORMAL,
            `agent "${name}" is a subagent, not a primary agent. Falling back to default agent`,
          )
          return undefined
        }

        return name
      }

      async function pickAgent(sdk: OpencodeClient) {
        if (!args.agent) return undefined
        if (args.attach) {
          return attachAgent(sdk)
        }

        return localAgent()
      }

      async function execute(sdk: OpencodeClient) {
        // Check --model before a session exists: a typo gets one clean line instead of a stack
        // trace and an empty session. The same list gives the header its display name.
        StartupWatch.step("loading providers and models")
        const providers = await sdk.config
          .providers()
          .then((x) => x.data?.providers)
          .catch(() => undefined)
        const names = new Map<string, string>(
          (providers ?? []).flatMap((p) => Object.entries(p.models).map(([id, m]) => [`${p.id}/${id}`, m.name] as const)),
        )
        if (args.model && providers && !names.has(args.model))
          die(`Model not found: ${args.model}. Run \`praex models\` to see the list.`)

        StartupWatch.step("creating the session")
        const sess = await session(sdk)
        StartupWatch.stop()
        if (!sess?.id) {
          UI.error("Session not found")
          process.exit(1)
        }
        const sessionID = sess.id

        function emit(type: string, data: Record<string, unknown>) {
          if (args.format === "json") {
            process.stdout.write(
              JSON.stringify({
                type,
                timestamp: Date.now(),
                sessionID,
                ...data,
              }) + EOL,
            )
            return true
          }
          return false
        }

        // Consume one subscribed event stream for the active session and mirror it
        // to stdout/UI. `client` is passed explicitly because attach mode may
        // rebind the SDK to the session's directory after the subscription is
        // created, and replies issued from inside the loop must use that client.
        async function loop(client: OpencodeClient, events: Awaited<ReturnType<typeof sdk.event.subscribe>>) {
          const toggles = new Map<string, boolean>()
          let error: string | undefined
          let retried: number | undefined
          // 10-28: a subagent the model started in the background reports back as a new turn when it ends. The run
          // waits for those turns instead of exiting at the first idle and dropping them. `idleAt` is when the
          // session last went idle while subagents were out; once they have all ended and no new turn starts within
          // BACKGROUND_GRACE_MS (a cancelled subagent sends nothing back), the run exits.
          const pending = new Set<string>()
          let idleAt: number | undefined
          // 10 Dec: this session and the subagent sessions under it; their asks are answered below too
          const family = sessionFamily(sessionID)

          for await (const event of events.stream) {
            if (idleAt !== undefined && pending.size === 0 && Date.now() - idleAt > BACKGROUND_GRACE_MS) break
            family.observe(event)

            if (event.type === "message.part.updated") {
              const part = event.properties.part
              if (
                part.sessionID === sessionID &&
                part.type === "tool" &&
                part.tool === "task" &&
                part.state.status === "completed" &&
                part.state.metadata?.background === true &&
                typeof part.state.metadata.sessionId === "string"
              )
                pending.add(part.state.metadata.sessionId)
            }
            if (event.type === "session.status" && pending.has(event.properties.sessionID)) {
              if (event.properties.status.type === "idle") {
                pending.delete(event.properties.sessionID)
                if (idleAt !== undefined) idleAt = Date.now()
              }
              continue
            }
            if (
              event.type === "session.status" &&
              event.properties.sessionID === sessionID &&
              event.properties.status.type === "busy"
            )
              idleAt = undefined

            if (
              event.type === "message.updated" &&
              event.properties.sessionID === sessionID &&
              event.properties.info.role === "assistant" &&
              args.format !== "json" &&
              toggles.get("start") !== true
            ) {
              UI.empty()
              const info = event.properties.info
              UI.println(`> ${info.agent} · ${names.get(`${info.providerID}/${info.modelID}`) ?? info.modelID}`)
              UI.empty()
              toggles.set("start", true)
            }

            if (event.type === "message.part.updated") {
              const part = event.properties.part
              // 10 Dec: a deny rule never asks, so a refused call (an outward command) shows up here, not at
              // permission.asked. One in a subagent counts too; the rest of a subagent's output is not shown.
              if (
                family.has(part.sessionID) &&
                part.type === "tool" &&
                part.state.status === "error" &&
                (part.state.metadata?.denied === true || isPermissionDenial(part.state.error))
              ) {
                const input = part.state.input as Record<string, unknown>
                const target = typeof input.command === "string" ? input.command : typeof input.filePath === "string" ? input.filePath : "*"
                emit("permission.refused", { permission: part.tool, patterns: [target], kind: "denied" })
              }
              if (part.sessionID !== sessionID) continue

              if (part.type === "tool" && (part.state.status === "completed" || part.state.status === "error")) {
                if (emit("tool_use", { part })) continue
                if (part.state.status === "completed") {
                  await tool(part)
                  continue
                }
                await toolError(part)
                UI.error(part.state.error)
              }

              if (
                part.type === "tool" &&
                part.tool === "task" &&
                part.state.status === "running" &&
                args.format !== "json"
              ) {
                if (toggles.get(part.id) === true) continue
                await tool(part)
                toggles.set(part.id, true)
              }

              if (part.type === "step-start") {
                if (emit("step_start", { part })) continue
              }

              if (part.type === "step-finish") {
                if (emit("step_finish", { part })) continue
              }

              if (part.type === "text" && part.time?.end) {
                if (emit("text", { part })) continue
                const text = part.text.trim()
                if (!text) continue
                if (!process.stdout.isTTY) {
                  process.stdout.write(text + EOL)
                  continue
                }
                UI.empty()
                UI.println(text)
                UI.empty()
              }

              if (part.type === "reasoning" && part.time?.end && thinking) {
                if (emit("reasoning", { part })) continue
                const text = part.text.trim()
                if (!text) continue
                const line = `Thinking: ${text}`
                if (process.stdout.isTTY) {
                  UI.empty()
                  UI.println(`${UI.Style.TEXT_DIM}\u001b[3m${line}\u001b[0m${UI.Style.TEXT_NORMAL}`)
                  UI.empty()
                  continue
                }
                process.stdout.write(line + EOL)
              }
            }

            // Everything else shown as a note in the app stays there; this one means the answer cannot be trusted.
            if (event.type === "tui.toast.show" && event.properties.title === CUT_TITLE) {
              if (args.format !== "json")
                UI.println(`${UI.Style.TEXT_WARNING_BOLD}!${UI.Style.TEXT_NORMAL} ${event.properties.message}`)
              continue
            }

            if (event.type === "session.error") {
              const props = event.properties
              if (props.sessionID !== sessionID || !props.error) continue
              let err = String(props.error.name)
              if ("data" in props.error && props.error.data && "message" in props.error.data) {
                err = String(props.error.data.message)
              }
              error = error ? error + EOL + err : err
              if (emit("error", { error: props.error })) continue
              // 10-22: the signed-out text leaves the how to the client; in a shell it is `praex login`.
              UI.error(isSignedOutMessage(err) ? `${err} Run \`praex login\` to sign in.` : err)
            }

            if (
              event.type === "session.status" &&
              event.properties.sessionID === sessionID &&
              event.properties.status.type === "idle"
            ) {
              if (pending.size === 0) break
              idleAt = Date.now()
              continue
            }

            // A model that is waking up (or a provider that keeps failing) would otherwise look
            // like a frozen terminal: say why we are waiting and when the next try is.
            if (
              event.type === "session.status" &&
              event.properties.sessionID === sessionID &&
              event.properties.status.type === "retry" &&
              event.properties.status.attempt !== retried
            ) {
              const status = event.properties.status
              retried = status.attempt
              if (emit("retry", { status })) continue
              const wait = Math.max(0, Math.round((status.next - Date.now()) / 1000))
              UI.println(
                UI.Style.TEXT_WARNING_BOLD + "~",
                UI.Style.TEXT_NORMAL + `${status.message.replace(/\.$/, "")} · retrying in ${wait}s (attempt ${status.attempt})`,
              )
            }

            if (event.type === "permission.asked") {
              const permission = event.properties
              if (!family.has(permission.sessionID)) continue

              if (permission.permission === "doom_loop" && backtrackManager?.canBacktrack()) {
                let refusalMsg = loopRefusal(permission.metadata)
                try {
                  const rewound = backtrackManager.backtrack({
                    hypothesis: `Repeating loop on ${permission.patterns.join(", ") || "tool"}`,
                    failureKind: "doom_loop",
                    errorSignature: `doom_loop triggered (${permission.patterns.join(", ")})`,
                    commandsTried: permission.patterns,
                  })
                  refusalMsg = `${refusalMsg}\n\n${rewound.formattedNote}`
                } catch (err) {
                  UI.error(`branch-backtrack rollback failed: ${err instanceof Error ? err.message : String(err)}`)
                }
                await client.permission.reply({
                  requestID: permission.id,
                  reply: "reject",
                  message: refusalMsg,
                })
              } else if (args["dangerously-skip-permissions"]) {
                await client.permission.reply({
                  requestID: permission.id,
                  reply: "once",
                })
              } else {
                UI.println(
                  UI.Style.TEXT_WARNING_BOLD + "!",
                  UI.Style.TEXT_NORMAL +
                    `permission requested: ${permission.permission} (${permission.patterns.join(", ")}); auto-rejecting`,
                )
                emit("permission.refused", {
                  permission: permission.permission,
                  patterns: permission.patterns,
                  kind: "asked",
                })
                // a refusal without a message ends the turn; with one the model is told why and carries on
                const refusalMsg = permission.permission === "doom_loop" ? loopRefusal(permission.metadata) : HEADLESS_REFUSAL
                await client.permission.reply({
                  requestID: permission.id,
                  reply: "reject",
                  message: refusalMsg,
                })
              }
            }
          }
          return error
        }
        const cwd = args.attach ? (directory ?? sess.directory ?? (await current(sdk))) : (directory ?? root)
        const client = args.attach ? attachSDK(cwd) : sdk
        let backtrackManager: import("@/session/branch-backtrack").BranchBacktrackManager | undefined
        if (!args.attach && !args.interactive) {
          const { BranchBacktrackManager, isBranchBacktrackEnabled } = await import("@/session/branch-backtrack")
          if (isBranchBacktrackEnabled()) {
            try {
              backtrackManager = new BranchBacktrackManager({ repoDir: cwd })
              backtrackManager.checkpoint("headless-run-start")
            } catch {
              backtrackManager = undefined
            }
          }
        }

        // Validate agent if specified
        const agent = await pickAgent(client)

        if (!args.interactive) {
          const events = await client.event.subscribe()
          const completed = loop(client, events).catch((e) => {
            // Show the message, not a stack trace.
            UI.error(FormatError(e) ?? (e instanceof Error && e.message ? e.message : formatRunError(e)))
            process.exitCode = 1
          })
          // 10 Dec: a scheduled run's session says when the run ended, so the session list (another process) can tell a
          // finished run from one still going.
          async function ended() {
            if (!scheduled.metadata) return
            await client.session
              .update({ sessionID, metadata: { ...scheduled.metadata, ended: Date.now() } })
              .catch(() => undefined)
          }
          async function finish() {
            if (args.attach) return
            const error = await completed
            if (error) process.exitCode = 1
            await ended()
            await share(client, sessionID)
          }

          if (args.command) {
            const result = await client.session.command({
              sessionID,
              agent,
              model: args.model,
              command: args.command,
              arguments: message,
              variant: args.variant,
            })
            if (result.error) {
              if (!emit("error", { error: result.error })) UI.error(formatRunError(result.error))
              process.exitCode = 1
              await ended()
              return
            }
            await finish()
            return
          }

          const model = pick(args.model)
          const result = await client.session.prompt({
            sessionID,
            agent,
            model,
            variant: args.variant,
            parts: [...files, { type: "text", text: message }],
          })
          if (result.error) {
            if (!emit("error", { error: result.error })) UI.error(formatRunError(result.error))
            process.exitCode = 1
            await ended()
            return
          }
          await finish()
          return
        }

        const model = pick(args.model)
        const { runInteractiveMode } = await import("./run/runtime")
        try {
          await runInteractiveMode({
            sdk: client,
            directory: cwd,
            sessionID,
            sessionTitle: sess.title,
            resume: Boolean(args.session || args.continue) && !args.fork,
            replay,
            replayLimit: args["replay-limit"],
            agent,
            model,
            variant: args.variant,
            files,
            initialInput,
            createSession: createFreshSession,
            thinking,
            backgroundSubagents: flags.experimentalBackgroundSubagents,
            demo: args.demo,
          })
        } catch (error) {
          dieInteractive(error)
        }
        return
      }

      if (args.interactive && !args.attach && !args.session && !args.continue) {
        const model = pick(args.model)
        const { runInteractiveLocalMode } = await import("./run/runtime")
        const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const { Server } = await import("@/server/server")
          const request = new Request(input, init)
          const headers = new Headers(request.headers)
          const auth = ServerAuth.header()
          if (auth) headers.set("Authorization", auth)
          return Server.Default().app.fetch(new Request(request, { headers }))
        }) as typeof globalThis.fetch

        try {
          return await runInteractiveLocalMode({
            directory: directory ?? root,
            fetch: fetchFn,
            resolveAgent: localAgent,
            session,
            share: noShare,
            createSession: createFreshSession,
            agent: args.agent,
            model,
            variant: args.variant,
            replay,
            replayLimit: args["replay-limit"],
            files,
            initialInput,
            thinking,
            backgroundSubagents: flags.experimentalBackgroundSubagents,
            demo: args.demo,
          })
        } catch (error) {
          dieInteractive(error)
        }
      }

      if (args["hyper-verify"]) {
        // Parent startup is complete; child branches run their own StartupWatch deadlines.
        StartupWatch.stop()
        if (!message.trim()) {
          die("You must provide a prompt message when using --hyper-verify")
        }
        const { spawn } = await import("node:child_process")
        const {
          runHyperVerify,
          buildBlindCriticPrompt,
          parseCriticVerdict,
          formatHyperVerifyReceipt,
        } = await import("@/session/hyper-verify")
        const targetRepo = directory ?? root
        const baseCliArgs =
          process.argv[1] &&
          !process.argv[1].startsWith("/$bunfs/") &&
          !/^[A-Za-z]:[/\\]~BUN[/\\]/i.test(process.argv[1])
            ? [process.argv[1]]
            : []
        const spawnHeadless = (opts: {
          cwd: string
          prompt: string
          model?: string
          agent?: string
          allowSkipPerms: boolean
        }) =>
          new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
            const cmdArgs = [
              ...baseCliArgs,
              "run",
              "--dir",
              opts.cwd,
              ...(opts.model ? ["--model", opts.model] : []),
              ...(args.variant ? ["--variant", args.variant] : []),
              ...(opts.agent ? ["--agent", opts.agent] : args.agent ? ["--agent", args.agent] : []),
              ...(opts.allowSkipPerms ? ["--dangerously-skip-permissions"] : []),
              ...(args["branch-backtrack"] && opts.agent !== "plan" ? ["--branch-backtrack"] : []),
            ]
            const child = spawn(process.execPath, cmdArgs, {
              cwd: opts.cwd,
              env: { ...process.env, PRAEX_HEADLESS: "1" },
              stdio: ["pipe", "pipe", "pipe"],
            })
            child.stdin?.end(opts.prompt)
            const MAX_OUT = 512 * 1024
            let stdout = ""
            let stderr = ""
            child.stdout?.on("data", (d) => {
              stdout += String(d)
              if (stdout.length > MAX_OUT) stdout = stdout.slice(-MAX_OUT)
            })
            child.stderr?.on("data", (d) => {
              stderr += String(d)
              if (stderr.length > MAX_OUT) stderr = stderr.slice(-MAX_OUT)
            })
            child.once("error", (err) => resolve({ exitCode: 1, stdout, stderr: stderr + String(err) }))
            child.once("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }))
          })

        const report = await runHyperVerify({
          repoDir: targetRepo,
          task: message,
          branches: args.branches,
          primaryModel: args.model,
          escalateModel: args["escalate-model"],
          verifyCommand: args["verify-cmd"],
          dryRun: args["hyper-verify-dry-run"],
          plainPrompt: process.env.PRAEX_HYPER_VERIFY_STRATEGIES !== "1",
          autoVerify: process.env.PRAEX_HYPER_VERIFY_AUTO === "1",
          usePatchFusion: process.env.PRAEX_HYPER_VERIFY_NO_PATCHFUSION !== "1",
          executeAdversarialCommand: false,
          solveBranch: async ({ worktreeDir, prompt, model }) => {
            const res = await spawnHeadless({
              cwd: worktreeDir,
              prompt,
              model,
              allowSkipPerms: Boolean(args["dangerously-skip-permissions"]),
            })
            return {
              exitCode: res.exitCode,
              error: res.exitCode !== 0 ? (res.stderr.trim() || `exit ${res.exitCode}`).slice(-400) : undefined,
            }
          },
          runCritic:
            process.env.PRAEX_HYPER_VERIFY_CRITIC === "1"
              ? async (criticInput, worktreeDir) => {
                  const criticPrompt = buildBlindCriticPrompt(criticInput)
                  const res = await spawnHeadless({
                    cwd: worktreeDir,
                    prompt: criticPrompt,
                    model: args.model,
                    agent: "plan",
                    allowSkipPerms: false,
                  })
                  if (res.exitCode !== 0 || !res.stdout.trim()) {
                    return {
                      verdict: "ERROR",
                      findings: [
                        `Critic subprocess failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(-240)}`,
                      ],
                    }
                  }
                  return parseCriticVerdict(res.stdout)
                }
              : undefined,
        })

        if (args.format === "json") {
          process.stdout.write(JSON.stringify(report, null, 2) + "\n")
        } else {
          process.stdout.write(formatHyperVerifyReceipt(report) + "\n")
        }
        if (!report.winner || (!report.applyOutcome.applied && !report.applyOutcome.dryRun)) {
          process.exitCode = 1
        }
        return
      }

      if (args.attach) {
        const sdk = attachSDK(directory)
        return await execute(sdk)
      }

      const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const { Server } = await import("@/server/server")
        const request = new Request(input, init)
        const headers = new Headers(request.headers)
        const auth = ServerAuth.header()
        if (auth) headers.set("Authorization", auth)
        return Server.Default().app.fetch(new Request(request, { headers }))
      }) as typeof globalThis.fetch
      const sdk = createOpencodeClient({
        baseUrl: "http://opencode.internal",
        fetch: fetchFn,
        directory,
      })
      await execute(sdk)
    })
  }),
})
