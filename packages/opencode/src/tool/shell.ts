import { Effect, Stream } from "effect"
import os from "os"
import { createWriteStream, mkdirSync } from "node:fs"
import * as Tool from "./tool"
import path from "path"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { InstanceState } from "@/effect/instance-state"
import { lazy } from "@/util/lazy"
import { Language, type Node } from "web-tree-sitter"

import { FSUtil } from "@opencode-ai/core/fs-util"
import { fileURLToPath } from "url"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Shell } from "@opencode-ai/core/shell"
import { ShellID } from "./shell/id"

import * as Truncate from "./truncate"
import { Plugin } from "@/plugin"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { ShellPrompt, type Parameters } from "./shell/prompt"
import { BashArity } from "@/permission/arity"
import * as Background from "./shell/background"
import * as Oom from "./shell/oom"
import * as SelfKill from "./shell/self-kill"
import { Sandbox } from "./sandbox"
import { Fence } from "./fence"
import { Global } from "@opencode-ai/core/global"
import { Hash } from "@opencode-ai/core/util/hash"
import { EffectBridge } from "@/effect/bridge"
import type { TaskPromptOps } from "./task"

export { Parameters } from "./shell/prompt"

const MAX_METADATA_LENGTH = 30_000
const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
const FILES = new Set([
  ...CWD,
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "cat",
  // Leave PowerShell aliases out for now. Common ones like cat/cp/mv/rm/mkdir
  // already hit the entries above, and alias normalization should happen in one
  // place later so we do not risk double-prompting.
  "get-content",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "new-item",
  "rename-item",
])
const CMD_FILES = new Set([
  "copy",
  "del",
  "dir",
  "erase",
  "md",
  "mkdir",
  "move",
  "rd",
  "ren",
  "rename",
  "rmdir",
  "type",
])
const FLAGS = new Set(["-destination", "-literalpath", "-path"])
const SWITCHES = new Set(["-confirm", "-debug", "-force", "-nonewline", "-recurse", "-verbose", "-whatif"])

type Part = {
  type: string
  text: string
}

type Scan = {
  dirs: Set<string>
  patterns: Set<string>
  always: Set<string>
}

const resolveWasm = (asset: string) => {
  if (asset.startsWith("file://")) return fileURLToPath(asset)
  if (asset.startsWith("/") || /^[a-z]:/i.test(asset)) return asset
  const url = new URL(asset, import.meta.url)
  return fileURLToPath(url)
}

function parts(node: Node) {
  const out: Part[] = []
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)
    if (!child) continue
    if (child.type === "command_elements") {
      for (let j = 0; j < child.childCount; j++) {
        const item = child.child(j)
        if (!item || item.type === "command_argument_sep" || item.type === "redirection") continue
        out.push({ type: item.type, text: item.text })
      }
      continue
    }
    if (
      child.type !== "command_name" &&
      child.type !== "command_name_expr" &&
      child.type !== "word" &&
      child.type !== "string" &&
      child.type !== "raw_string" &&
      child.type !== "concatenation"
    ) {
      continue
    }
    out.push({ type: child.type, text: child.text })
  }
  return out
}

function source(node: Node) {
  return (node.parent?.type === "redirected_statement" ? node.parent.text : node.text).trim()
}

function commands(node: Node) {
  return node.descendantsOfType("command").filter((child): child is Node => Boolean(child))
}

function unquote(text: string) {
  if (text.length < 2) return text
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1)
  return text
}

function home(text: string) {
  if (text === "~") return os.homedir()
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.join(os.homedir(), text.slice(2))
  return text
}

function envValue(key: string) {
  if (process.platform !== "win32") return process.env[key]
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? process.env[name] : undefined
}

function auto(key: string, cwd: string, shell: string) {
  const name = key.toUpperCase()
  if (name === "HOME") return os.homedir()
  if (name === "PWD") return cwd
  if (name === "PSHOME") return path.dirname(shell)
}

function expand(text: string, cwd: string, shell: string) {
  const out = unquote(text)
    .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$(HOME|PWD|PSHOME)(?=$|[\\/])/gi, (_, key: string) => auto(key, cwd, shell) || "")
  return home(out)
}

function provider(text: string) {
  const match = text.match(/^([A-Za-z]+)::(.*)$/)
  if (match) {
    if (match[1].toLowerCase() !== "filesystem") return
    return match[2]
  }
  const prefix = text.match(/^([A-Za-z]+):(.*)$/)
  if (!prefix) return text
  if (prefix[1].length === 1) return text
  return
}

function dynamic(text: string, ps: boolean) {
  if (text.startsWith("(") || text.startsWith("@(")) return true
  if (text.includes("$(") || text.includes("${") || text.includes("`")) return true
  if (ps) return /\$(?!env:)/i.test(text)
  return text.includes("$")
}

function prefix(text: string) {
  const match = /[?*[]/.exec(text)
  if (!match) return text
  if (match.index === 0) return
  return text.slice(0, match.index)
}

function pathArgs(list: Part[], ps: boolean, cmd = false) {
  if (!ps) {
    return list
      .slice(1)
      .filter(
        (item) =>
          !item.text.startsWith("-") &&
          !(cmd && item.text.startsWith("/")) &&
          !(list[0]?.text === "chmod" && item.text.startsWith("+")),
      )
      .map((item) => item.text)
  }

  const out: string[] = []
  let want = false
  for (const item of list.slice(1)) {
    if (want) {
      out.push(item.text)
      want = false
      continue
    }
    if (item.type === "command_parameter") {
      const flag = item.text.toLowerCase()
      if (SWITCHES.has(flag)) continue
      want = FLAGS.has(flag)
      continue
    }
    out.push(item.text)
  }
  return out
}

function preview(text: string) {
  if (text.length <= MAX_METADATA_LENGTH) return text
  return "...\n\n" + text.slice(-MAX_METADATA_LENGTH)
}

const parse = Effect.fn("ShellTool.parse")(function* (command: string, ps: boolean) {
  const tree = yield* Effect.promise(() => parser().then((p) => (ps ? p.ps : p.bash).parse(command)))
  if (!tree) throw new Error("Failed to parse command")
  return tree
})

const ask = Effect.fn("ShellTool.ask")(function* (
  ctx: Tool.Context,
  scan: Scan,
  input: { command: string; description: string; cwd: string },
  where?: "fenced" | "outside",
) {
  const description = where === "outside" ? `Outside the sandbox: ${input.description}` : input.description
  if (scan.dirs.size > 0) {
    const directories = Array.from(scan.dirs)
    const globs = directories.map((dir) => {
      if (process.platform === "win32") return FSUtil.normalizePathPattern(path.join(dir, "*"))
      return path.join(dir, "*")
    })
    yield* ctx.ask({
      permission: "external_directory",
      patterns: globs,
      always: globs,
      metadata: {
        command: input.command,
        description,
        directories,
        patterns: globs,
      },
    })
  }

  const patterns = scan.patterns.size === 0 && where === "outside" ? [input.command] : Array.from(scan.patterns)
  if (patterns.length === 0) return
  yield* ctx.ask({
    permission: ShellID.ToolID,
    patterns,
    always: Array.from(scan.always),
    ...(where === "fenced" ? { fenced: true } : {}),
    metadata: {
      command: input.command,
      description,
      ...(where === "outside" ? { outside: true } : {}),
      // Where it runs: the destructive-action guard resolves relative paths against it.
      cwd: input.cwd,
    },
  })
})

function cmd(
  shell: string,
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  sandbox?: { enabled: boolean; workspace: string; fence?: Fence.Input },
): { process: ReturnType<typeof ChildProcess.make>; warning?: string; sandboxed: boolean } {
  if (process.platform === "win32" && Shell.ps(shell)) {
    return {
      process: ChildProcess.make(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
        cwd,
        env,
        stdin: "ignore",
        detached: false,
      }),
      sandboxed: false,
      ...(sandbox?.enabled
        ? { warning: "OS shell sandbox enabled but unavailable (OS shell sandbox is not supported on win32); falling back to direct shell execution." }
        : {}),
    }
  }

  const wrappedCommand = Oom.wrap(shell, command)
  if (sandbox?.enabled) {
    try {
      mkdirSync(Truncate.DIR, { recursive: true })
    } catch {
      // Ignore; Sandbox.buildBwrapArgs verifies existsSync before binding extraWritable dirs.
    }
    const wrapped = Sandbox.wrapCommand({
      shell,
      command: wrappedCommand,
      cwd,
      workspace: sandbox.workspace,
      extraWritable: [Truncate.DIR],
      ...(sandbox.fence ? { fence: sandbox.fence, dataDir: Global.Path.data } : {}),
    })
    if (wrapped.sandboxed) {
      return {
        process: ChildProcess.make(wrapped.command, wrapped.args, {
          cwd,
          env,
          stdin: "ignore",
          detached: process.platform !== "win32",
        }),
        sandboxed: true,
      }
    }
    return {
      process: ChildProcess.make(wrappedCommand, [], {
        shell,
        cwd,
        env,
        stdin: "ignore",
        detached: process.platform !== "win32",
      }),
      sandboxed: false,
      warning: wrapped.warning,
    }
  }

  return {
    process: ChildProcess.make(wrappedCommand, [], {
      shell,
      cwd,
      env,
      stdin: "ignore",
      detached: process.platform !== "win32",
    }),
    sandboxed: false,
  }
}
const parser = lazy(async () => {
  const { Parser } = await import("web-tree-sitter")
  const { default: treeWasm } = await import("web-tree-sitter/tree-sitter.wasm" as string, {
    with: { type: "wasm" },
  })
  const treePath = resolveWasm(treeWasm)
  await Parser.init({
    locateFile() {
      return treePath
    },
  })
  const { default: bashWasm } = await import("tree-sitter-bash/tree-sitter-bash.wasm" as string, {
    with: { type: "wasm" },
  })
  const { default: psWasm } = await import("tree-sitter-powershell/tree-sitter-powershell.wasm" as string, {
    with: { type: "wasm" },
  })
  const bashPath = resolveWasm(bashWasm)
  const psPath = resolveWasm(psWasm)
  const [bashLanguage, psLanguage] = await Promise.all([Language.load(bashPath), Language.load(psPath)])
  const bash = new Parser()
  bash.setLanguage(bashLanguage)
  const ps = new Parser()
  ps.setLanguage(psLanguage)
  return { bash, ps }
})

export const ShellTool = Tool.define(
  ShellID.ToolID,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const spawner = yield* ChildProcessSpawner
    const fs = yield* FSUtil.Service
    const trunc = yield* Truncate.Service
    const plugin = yield* Plugin.Service
    const flags = yield* RuntimeFlags.Service
    const defaultTimeoutMs = flags.bashDefaultTimeoutMs ?? 2 * 60 * 1000

    const cygpath = Effect.fn("ShellTool.cygpath")(function* (shell: string, text: string) {
      const lines = yield* spawner
        .lines(ChildProcess.make(shell, ["-lc", 'cygpath -w -- "$1"', "_", text]))
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      const file = lines[0]?.trim()
      if (!file) return
      return FSUtil.normalizePath(file)
    })

    const resolvePath = Effect.fn("ShellTool.resolvePath")(function* (text: string, root: string, shell: string) {
      if (process.platform === "win32") {
        if (Shell.posix(shell) && text.startsWith("/") && FSUtil.windowsPath(text) === text) {
          const file = yield* cygpath(shell, text)
          if (file) return file
        }
        return FSUtil.normalizePath(path.resolve(root, FSUtil.windowsPath(text)))
      }
      return path.resolve(root, text)
    })

    const argPath = Effect.fn("ShellTool.argPath")(function* (arg: string, cwd: string, ps: boolean, shell: string) {
      const text = ps ? expand(arg, cwd, shell) : home(unquote(arg))
      const file = text && prefix(text)
      if (!file || dynamic(file, ps)) return
      const next = ps ? provider(file) : file
      if (!next) return
      return yield* resolvePath(next, cwd, shell)
    })

    const collect = Effect.fn("ShellTool.collect")(function* (
      root: Node,
      cwd: string,
      ps: boolean,
      shell: string,
      instance: InstanceContext,
    ) {
      const scan: Scan = {
        dirs: new Set<string>(),
        patterns: new Set<string>(),
        always: new Set<string>(),
      }
      const shellKind = ShellID.toKind(Shell.name(shell))

      for (const node of commands(root)) {
        const command = parts(node)
        const tokens = command.map((item) => item.text)
        const cmd = ps || shellKind === "cmd" ? tokens[0]?.toLowerCase() : tokens[0]

        if (cmd && (FILES.has(cmd) || (shellKind === "cmd" && CMD_FILES.has(cmd)))) {
          for (const arg of pathArgs(command, ps, shellKind === "cmd")) {
            const resolved = yield* argPath(arg, cwd, ps, shell)
            yield* Effect.logInfo("resolved path", { arg, resolved })
            if (!resolved || containsPath(resolved, instance)) continue
            const dir = (yield* fs.isDir(resolved)) ? resolved : path.dirname(resolved)
            scan.dirs.add(dir)
          }
        }

        if (tokens.length && (!cmd || !CWD.has(cmd))) {
          scan.patterns.add(source(node))
          const always = BashArity.always(tokens, source(node))
          if (always) scan.always.add(always)
        }
      }

      return scan
    })

    const shellEnv = Effect.fn("ShellTool.shellEnv")(function* (ctx: Tool.Context, cwd: string) {
      const extra = yield* plugin.trigger(
        "shell.env",
        { cwd, sessionID: ctx.sessionID, callID: ctx.callID },
        { env: {} },
      )
      const base: NodeJS.ProcessEnv = { ...process.env }
      // Never leak the local sidecar admin HTTP credentials into AI-executed shell commands.
      delete base.OPENCODE_SERVER_PASSWORD
      delete base.OPENCODE_SERVER_USERNAME
      return {
        ...base,
        ...extra.env,
      }
    })

    const run = Effect.fn("ShellTool.run")(function* (
      input: {
        shell: string
        command: string
        cwd: string
        env: NodeJS.ProcessEnv
        timeout: number
        description: string
        workspace: string
        sandboxEnabled: boolean
        fence?: Fence.Input
      },
      ctx: Tool.Context,
    ) {
      const limits = yield* trunc.limits()
      const out = Truncate.collector(limits.maxLines, limits.maxBytes)
      let full = ""
      let last = ""
      let file = ""
      let sink: ReturnType<typeof createWriteStream> | undefined
      let expired = false
      let aborted = false

      const closeSink = Effect.fnUntraced(function* () {
        const stream = sink
        if (!stream) return
        sink = undefined
        if (stream.destroyed || stream.closed) return
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              let settled = false
              const done = () => {
                if (settled) return
                settled = true
                stream.off("close", done)
                stream.off("error", done)
                stream.off("finish", done)
                resolve()
              }
              stream.once("close", done)
              stream.once("error", done)
              stream.once("finish", done)
              stream.end(done)
            }),
        ).pipe(Effect.catch(() => Effect.void))
      })

      yield* ctx.metadata({
        metadata: {
          output: "",
          description: input.description,
        },
      })

      let sandboxWarning: string | undefined
      let sandboxed = false
      const code: number | null = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(closeSink)
          const built = cmd(input.shell, input.command, input.cwd, input.env, {
            enabled: input.sandboxEnabled,
            workspace: input.workspace,
            fence: input.fence,
          })
          sandboxWarning = built.warning
          sandboxed = built.sandboxed
          if (sandboxWarning) yield* Effect.logWarning(sandboxWarning)
          const handle = yield* spawner.spawn(built.process)

          yield* Effect.forkScoped(
            Stream.runForEach(Stream.decodeText(handle.all), (chunk) => {
              out.push(chunk)
              last = preview(last + chunk)

              if (file) {
                sink?.write(chunk)
              } else {
                full += chunk
                if (Buffer.byteLength(full, "utf-8") > limits.maxBytes) {
                  return trunc.write(full).pipe(
                    Effect.andThen((next) =>
                      Effect.sync(() => {
                        file = next
                        const stream = createWriteStream(next, { flags: "a" })
                        stream.on("error", () => {
                          if (sink === stream) sink = undefined
                        })
                        sink = stream
                        full = ""
                      }),
                    ),
                    Effect.andThen(
                      ctx.metadata({
                        metadata: {
                          output: last,
                          description: input.description,
                        },
                      }),
                    ),
                  )
                }
              }

              return ctx.metadata({
                metadata: {
                  output: last,
                  description: input.description,
                },
              })
            }),
          )

          const abort = Effect.callback<void>((resume) => {
            if (ctx.abort.aborted) return resume(Effect.void)
            const handler = () => resume(Effect.void)
            ctx.abort.addEventListener("abort", handler, { once: true })
            return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
          })

          const timeout = Effect.sleep(`${input.timeout + 100} millis`)

          const exit = yield* Effect.raceAll([
            handle.exitCode.pipe(Effect.map((code) => ({ kind: "exit" as const, code }))),
            abort.pipe(Effect.map(() => ({ kind: "abort" as const, code: null }))),
            timeout.pipe(Effect.map(() => ({ kind: "timeout" as const, code: null }))),
          ])

          if (exit.kind === "abort") {
            aborted = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
          }
          if (exit.kind === "timeout") {
            expired = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
          }

          return exit.kind === "exit" ? exit.code : null
        }),
      ).pipe(Effect.orDie)

      const meta: string[] = []
      if (sandboxWarning) meta.push(sandboxWarning)
      if (expired) {
        meta.push(
          `shell tool terminated command after exceeding timeout ${input.timeout} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.`,
        )
      }
      if (aborted) meta.push("User aborted the command")
      const kept = out.done()
      const gitHint = sandboxed ? Sandbox.gitHint(out.recent()) : undefined
      if (gitHint) meta.push(gitHint)
      const fenceHint = input.fence && code !== 0 && !gitHint && !aborted ? Fence.hint(out.recent()) : undefined
      if (fenceHint) meta.push(fenceHint)
      // Other jobs can keep printing after a kill message, so look at all the recent output, not only the kept end.
      // It is the whole output when nothing was cut.
      if (!aborted && !expired && Oom.killed(code, out.recent())) meta.push(Oom.KILLED_HINT)
      // Without a file yet, the whole output is still in `full` (it is only dropped once the file exists).
      if (!file && kept.cut) file = yield* trunc.write(full)

      let output = kept.cut
        ? [kept.head, Truncate.divider(kept, file), kept.tail].filter(Boolean).join("\n\n")
        : kept.head
      if (!output) output = "(no output)"

      if (meta.length > 0) {
        output += "\n\n<shell_metadata>\n" + meta.join("\n") + "\n</shell_metadata>"
      }
      return {
        title: input.description,
        metadata: {
          output: last || preview(output),
          exit: code,
          description: input.description,
          truncated: kept.cut,
          ...(kept.cut ? { outputPath: file } : {}),
        },
        output,
      }
    })

    // 10-28: background=true (see ./shell/background). Starts, answers at once, and reports the exit to the session.
    const runInBackground = Effect.fn("ShellTool.background")(function* (
      shell: string,
      cwd: string,
      params: Parameters,
      ctx: Tool.Context,
      sandbox: { workspace: string; enabled: boolean },
    ) {
      const ops = ctx.extra?.promptOps as TaskPromptOps | undefined
      const bridge = yield* EffectBridge.make()
      const env = yield* shellEnv(ctx, cwd)
      const started = Background.start({
        shell,
        command: params.command,
        cwd,
        env,
        owner: ctx.sessionID,
        sandbox: { enabled: sandbox.enabled, workspace: sandbox.workspace, extraWritable: [Truncate.DIR] },
        onExit: (exit) => {
          // stopped with a signal or the cancel tool: the agent's own doing, and it already knows
          if (exit.signal || exit.stopped || !ops) return
          const text = [
            `<background_command pid="${started.pid}" state="exited" code="${exit.code}">`,
            `<description>${params.description}</description>`,
            `<log>${started.log}</log>`,
            "<last_output>",
            exit.tail || "(no output)",
            "</last_output>",
            "</background_command>",
          ].join("\n")
          bridge.fork(
            ops
              .prompt({ sessionID: ctx.sessionID, agent: ctx.agent, parts: [{ type: "text", synthetic: true, text }] })
              .pipe(Effect.ignore),
          )
        },
      })
      if (started.warning) yield* Effect.logWarning(started.warning)
      let output = [
        `Started in the background: ${params.description}`,
        `pid: ${started.pid}`,
        `log: ${started.log}`,
        `Read the log to check on it. Stop it with the cancel tool (id ${started.pid}) or: ${Background.stopHint(started.pid)}`,
        "You get a message when it exits on its own; do not wait for it with sleep.",
      ].join("\n")
      if (started.warning) {
        output += `\n\n<shell_metadata>\n${started.warning}\n</shell_metadata>`
      }
      return {
        title: params.description,
        metadata: { output, exit: null, description: params.description, truncated: false },
        output,
      }
    })

    return () =>
      Effect.gen(function* () {
        const cfg = yield* config.get()
        const shell = Shell.acceptable(cfg.shell)
        const name = Shell.name(shell)
        const limits = yield* trunc.limits()
        const mode = Sandbox.sandboxMode({ configSandbox: cfg.sandbox })
        const fenced = mode === "fenced" && Fence.ready()
        if (mode === "fenced" && !fenced)
          yield* Effect.logWarning("sandbox auto is not available on this system, shell commands ask as usual")
        const prompt = ShellPrompt.render(name, process.platform, limits, defaultTimeoutMs, fenced)
        yield* Effect.logInfo("shell tool using shell", { shell })

        return {
          description: prompt.description,
          parameters: prompt.parameters,
          execute: (params: Parameters, ctx: Tool.Context) =>
            Effect.gen(function* () {
              const instanceCtx = yield* InstanceState.context
              const cwd = params.workdir
                ? yield* resolvePath(params.workdir, instanceCtx.directory, shell)
                : instanceCtx.directory
              if (params.timeout !== undefined && params.timeout < 0) {
                throw new Error(`Invalid timeout value: ${params.timeout}. Timeout must be a positive number.`)
              }
              const timeout = params.timeout ?? defaultTimeoutMs
              const ps = Shell.ps(shell)
              const where = !fenced ? undefined : params.outside || params.background ? "outside" : "fenced"
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const tree = yield* Effect.acquireRelease(parse(params.command, ps), (tree) =>
                    Effect.sync(() => tree.delete()),
                  )
                  if (!ps && process.platform !== "win32") {
                    // 12-19: a kill by name or pattern that would also hit this session is not run (self-kill.ts).
                    const refused = SelfKill.check(
                      commands(tree.rootNode).map((node) => parts(node).map((item) => item.text)),
                    )
                    if (refused) throw new Error(refused)
                  }
                  const scan = yield* collect(tree.rootNode, cwd, ps, shell, instanceCtx)
                  if (!containsPath(cwd, instanceCtx)) scan.dirs.add(cwd)
                  yield* ask(ctx, scan, { ...params, cwd }, where)
                }),
              )

              const workspace =
                instanceCtx.worktree && instanceCtx.worktree !== "/" ? instanceCtx.worktree : instanceCtx.directory
              // With the fence, "outside" means outside all of it; without it, `true` keeps its write limits.
              const sandboxEnabled = where ? where === "fenced" : mode !== "off"

              if (params.background) {
                return yield* runInBackground(shell, cwd, params, ctx, { workspace, enabled: sandboxEnabled })
              }

              return yield* run(
                {
                  shell,
                  command: params.command,
                  cwd,
                  env: yield* shellEnv(ctx, cwd),
                  timeout,
                  description: params.description,
                  workspace,
                  sandboxEnabled,
                  ...(where === "fenced"
                    ? { fence: { cache: path.join(Global.Path.cache, "fence", Hash.fast(workspace)) } }
                    : {}),
                },
                ctx,
              )
            }),
        }
      })
  }),
)
