import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export type SandboxRuntime = "bwrap" | "sandbox-exec" | "none"

export type SandboxDetection = {
  runtime: SandboxRuntime
  available: boolean
  path: string | null
  platform: NodeJS.Platform
  reason?: string
}

export type WrapCommandInput = {
  shell: string
  command: string
  cwd: string
  workspace: string
  extraWritable?: readonly string[]
  tmpDirs?: readonly string[]
  platform?: NodeJS.Platform
  which?: (name: string) => string | null
}

export type WrappedCommand = {
  command: string
  args: string[]
  sandboxed: boolean
  runtime: SandboxRuntime
  warning?: string
}

export function isSandboxEnabled(opts: {
  configSandbox?: boolean
  env?: Record<string, string | undefined>
} = {}): boolean {
  const env = opts.env ?? process.env
  const raw = env.PRAEX_SANDBOX?.trim().toLowerCase()
  if (raw === "0" || raw === "false") return false
  if (raw === "1" || raw === "true") return true
  return opts.configSandbox === true
}

export function detectSandbox(opts: {
  platform?: NodeJS.Platform
  which?: (name: string) => string | null
} = {}): SandboxDetection {
  const platform = opts.platform ?? process.platform
  const which = opts.which ?? ((name: string) => Bun.which(name))

  if (platform === "linux") {
    const found = which("bwrap") || null
    if (found) {
      return { runtime: "bwrap", available: true, path: found, platform }
    }
    return {
      runtime: "none",
      available: false,
      path: null,
      platform,
      reason: "bubblewrap (bwrap) not found in PATH",
    }
  }

  if (platform === "darwin") {
    const found = which("sandbox-exec") || (!opts.which && existsSync("/usr/bin/sandbox-exec") ? "/usr/bin/sandbox-exec" : null)
    if (found) {
      return { runtime: "sandbox-exec", available: true, path: found, platform }
    }
    return {
      runtime: "none",
      available: false,
      path: null,
      platform,
      reason: "sandbox-exec not found",
    }
  }

  return {
    runtime: "none",
    available: false,
    path: null,
    platform,
    reason: `OS shell sandbox is not supported on ${platform}`,
  }
}

function defaultTmpDirs(platform: NodeJS.Platform): string[] {
  if (platform === "darwin") {
    return Array.from(new Set([os.tmpdir(), "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"]))
  }
  return Array.from(new Set([os.tmpdir(), "/tmp", "/var/tmp"]))
}

function isSubpath(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

function escapeSbpl(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
}

export function buildBwrapArgs(input: {
  workspace: string
  cwd: string
  shell: string
  command: string
  extraWritable?: readonly string[]
  tmpDirs?: readonly string[]
}): string[] {
  const workspace = path.resolve(input.workspace)
  const cwd = path.resolve(input.cwd)
  const writable = new Set<string>([workspace])
  if (!isSubpath(cwd, workspace)) writable.add(cwd)
  for (const dir of input.tmpDirs ?? defaultTmpDirs("linux")) {
    const resolved = path.resolve(dir)
    if (resolved !== "/" && existsSync(resolved)) writable.add(resolved)
  }
  for (const extra of input.extraWritable ?? []) {
    const resolved = path.resolve(extra)
    if (resolved !== "/") writable.add(resolved)
  }

  const args: string[] = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]
  for (const dir of writable) {
    args.push("--bind", dir, dir)
  }
  args.push("--chdir", cwd, "--die-with-parent", "--", input.shell, "-c", input.command)
  return args
}

export function buildMacOSSandboxProfile(input: {
  workspace: string
  cwd?: string
  extraWritable?: readonly string[]
  tmpDirs?: readonly string[]
}): string {
  const workspace = path.resolve(input.workspace)
  const cwd = input.cwd ? path.resolve(input.cwd) : workspace
  const writableDirs = new Set<string>([workspace])
  if (!isSubpath(cwd, workspace)) writableDirs.add(cwd)
  for (const dir of input.tmpDirs ?? defaultTmpDirs("darwin")) {
    const resolved = path.resolve(dir)
    if (resolved !== "/") writableDirs.add(resolved)
  }
  for (const extra of input.extraWritable ?? []) {
    const resolved = path.resolve(extra)
    if (resolved !== "/") writableDirs.add(resolved)
  }

  const subpathRules = Array.from(writableDirs)
    .map((dir) => `(subpath "${escapeSbpl(dir)}")`)
    .join(" ")
  const devRules = [
    '(literal "/dev/null")',
    '(literal "/dev/zero")',
    '(literal "/dev/tty")',
    '(literal "/dev/stdout")',
    '(literal "/dev/stderr")',
    '(literal "/dev/dtracehelper")',
  ].join(" ")

  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${subpathRules} ${devRules})`,
  ].join("\n")
}

export function wrapCommand(input: WrapCommandInput): WrappedCommand {
  const platform = input.platform ?? process.platform
  const detection = detectSandbox({ platform, which: input.which })

  if (!detection.available || !detection.path) {
    return {
      command: input.shell,
      args: ["-c", input.command],
      sandboxed: false,
      runtime: "none",
      warning: `OS shell sandbox enabled but unavailable (${detection.reason ?? "runtime missing"}); falling back to direct shell execution.`,
    }
  }

  if (detection.runtime === "bwrap") {
    return {
      command: detection.path,
      args: buildBwrapArgs({
        workspace: input.workspace,
        cwd: input.cwd,
        shell: input.shell,
        command: input.command,
        extraWritable: input.extraWritable,
        tmpDirs: input.tmpDirs,
      }),
      sandboxed: true,
      runtime: "bwrap",
    }
  }

  const profile = buildMacOSSandboxProfile({
    workspace: input.workspace,
    cwd: input.cwd,
    extraWritable: input.extraWritable,
    tmpDirs: input.tmpDirs,
  })
  return {
    command: detection.path,
    args: ["-p", profile, input.shell, "-c", input.command],
    sandboxed: true,
    runtime: "sandbox-exec",
  }
}

export * as Sandbox from "./sandbox"
