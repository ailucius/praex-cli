import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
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
  homeDir?: string
  dataDir?: string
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

function escapeSbpl(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
}

function canonicalizePath(target: string): string {
  const resolved = path.resolve(target)
  try {
    return realpathSync(resolved)
  } catch {
    let cur = resolved
    const tail: string[] = []
    while (true) {
      const parent = path.dirname(cur)
      if (parent === cur) return resolved
      tail.unshift(path.basename(cur))
      cur = parent
      try {
        return path.join(realpathSync(cur), ...tail)
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function assertSafeSandboxPaths(workspaceInput: string, cwdInput: string) {
  const workspace = path.resolve(workspaceInput)
  const canonicalWorkspace = canonicalizePath(workspace)
  if (workspace === "/" || canonicalWorkspace === "/") {
    throw new Error("Refusing to mount '/' writable in OS shell sandbox")
  }
  const cwd = path.resolve(cwdInput)
  const canonicalCwd = canonicalizePath(cwd)
  if (cwd === "/" || canonicalCwd === "/") {
    throw new Error("Refusing to run sandboxed command with working directory '/'")
  }
  return { workspace, canonicalWorkspace, cwd, canonicalCwd }
}

function resolveGitWorktreeDirs(workspace: string, homeDir: string): string[] {
  const dirs: string[] = []
  const dotGit = path.join(workspace, ".git")
  try {
    if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return dirs
    const content = readFileSync(dotGit, "utf8")
    const match = content.match(/^\s*gitdir:\s*(.+?)\s*$/m)
    if (!match?.[1]) return dirs
    const gitdir = path.resolve(workspace, match[1].trim())
    const canonicalGitdir = canonicalizePath(gitdir)
    if (
      gitdir !== "/" &&
      canonicalGitdir !== "/" &&
      canonicalGitdir !== homeDir &&
      existsSync(canonicalGitdir) &&
      statSync(canonicalGitdir).isDirectory()
    ) {
      dirs.push(canonicalGitdir)
      const commonFile = path.join(canonicalGitdir, "commondir")
      if (existsSync(commonFile) && statSync(commonFile).isFile()) {
        const commonRaw = readFileSync(commonFile, "utf8").trim()
        if (commonRaw) {
          const commondir = path.resolve(canonicalGitdir, commonRaw)
          const canonicalCommon = canonicalizePath(commondir)
          if (
            commondir !== "/" &&
            canonicalCommon !== "/" &&
            canonicalCommon !== homeDir &&
            existsSync(canonicalCommon) &&
            statSync(canonicalCommon).isDirectory()
          ) {
            dirs.push(canonicalCommon)
          }
        }
      }
    }
  } catch {
    // Ignore missing or unreadable .git metadata.
  }
  return dirs
}

export function buildBwrapArgs(input: {
  workspace: string
  cwd: string
  shell: string
  command: string
  extraWritable?: readonly string[]
  tmpDirs?: readonly string[]
  homeDir?: string
  dataDir?: string
}): string[] {
  const { canonicalWorkspace, cwd } = assertSafeSandboxPaths(input.workspace, input.cwd)
  const homeDir = path.resolve(input.homeDir ?? os.homedir())
  const writable = new Set<string>([canonicalWorkspace])

  for (const gitDir of resolveGitWorktreeDirs(canonicalWorkspace, homeDir)) {
    writable.add(gitDir)
  }
  for (const dir of input.tmpDirs ?? defaultTmpDirs("linux")) {
    const resolved = path.resolve(dir)
    const canonical = canonicalizePath(resolved)
    if (resolved !== "/" && canonical !== "/" && existsSync(canonical)) {
      writable.add(canonical)
    }
  }
  for (const extra of input.extraWritable ?? []) {
    const resolved = path.resolve(extra)
    const canonical = canonicalizePath(resolved)
    if (resolved !== "/" && canonical !== "/" && existsSync(canonical)) {
      writable.add(canonical)
    }
  }

  const args: string[] = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/dev/shm"]
  for (const dir of writable) {
    args.push("--bind", dir, dir)
  }

  // Hide host credential directories and Praex auth.json after writable binds so they stay inaccessible.
  const secretDirs = [path.join(homeDir, ".ssh"), path.join(homeDir, ".aws"), path.join(homeDir, ".gnupg")]
  const hiddenDirs = new Set<string>()
  for (const dir of secretDirs) {
    try {
      if (existsSync(dir) && statSync(dir).isDirectory()) {
        hiddenDirs.add(dir)
        const canonical = canonicalizePath(dir)
        if (existsSync(canonical) && statSync(canonical).isDirectory()) {
          hiddenDirs.add(canonical)
        }
      }
    } catch {
      // Ignore unreadable host paths.
    }
  }
  for (const dir of hiddenDirs) {
    args.push("--tmpfs", dir)
  }

  const authFiles = new Set<string>([path.join(homeDir, ".local", "share", "praex", "auth.json")])
  if (input.dataDir) {
    authFiles.add(path.join(path.resolve(input.dataDir), "auth.json"))
  } else if (!input.homeDir && process.env.XDG_DATA_HOME) {
    authFiles.add(path.join(path.resolve(process.env.XDG_DATA_HOME), "praex", "auth.json"))
  }
  const hiddenFiles = new Set<string>()
  for (const file of authFiles) {
    try {
      if (existsSync(file) && statSync(file).isFile()) {
        hiddenFiles.add(file)
        const canonical = canonicalizePath(file)
        if (existsSync(canonical) && statSync(canonical).isFile()) {
          hiddenFiles.add(canonical)
        }
      }
    } catch {
      // Ignore unreadable host paths.
    }
  }
  for (const file of hiddenFiles) {
    args.push("--ro-bind", "/dev/null", file)
  }

  args.push("--chdir", cwd, "--die-with-parent", "--", input.shell, "-c", input.command)
  return args
}

export function buildMacOSSandboxProfile(input: {
  workspace: string
  cwd?: string
  extraWritable?: readonly string[]
  tmpDirs?: readonly string[]
  homeDir?: string
}): string {
  const { workspace, canonicalWorkspace } = assertSafeSandboxPaths(input.workspace, input.cwd ?? input.workspace)
  const homeDir = path.resolve(input.homeDir ?? os.homedir())
  const writableDirs = new Set<string>()
  const addWritable = (target: string) => {
    const resolved = path.resolve(target)
    const canonical = canonicalizePath(resolved)
    if (resolved === "/" || canonical === "/") return
    writableDirs.add(canonical)
    if (resolved !== canonical) writableDirs.add(resolved)
  }

  addWritable(workspace)
  for (const gitDir of resolveGitWorktreeDirs(canonicalWorkspace, homeDir)) {
    addWritable(gitDir)
  }
  for (const dir of input.tmpDirs ?? defaultTmpDirs("darwin")) {
    addWritable(dir)
  }
  for (const extra of input.extraWritable ?? []) {
    addWritable(extra)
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
  assertSafeSandboxPaths(input.workspace, input.cwd)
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
        homeDir: input.homeDir,
        dataDir: input.dataDir,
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
    homeDir: input.homeDir,
  })
  return {
    command: detection.path,
    args: ["-p", profile, input.shell, "-c", input.command],
    sandboxed: true,
    runtime: "sandbox-exec",
  }
}

export * as Sandbox from "./sandbox"
