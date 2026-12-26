import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Fence } from "./fence"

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
  /** Also no network, no other processes and no foreign sockets (see ./fence). Linux only; ignored elsewhere. */
  fence?: Fence.Input
}

export type WrappedCommand = {
  command: string
  args: string[]
  sandboxed: boolean
  runtime: SandboxRuntime
  warning?: string
}

/** off, files (write limits only, `true`) or fenced (`"auto"`: commands run without asking, see ./fence). */
export type SandboxMode = "off" | "files" | "fenced"

type ModeInput = { configSandbox?: boolean | "auto"; env?: Record<string, string | undefined> }

export function sandboxMode(opts: ModeInput = {}): SandboxMode {
  const raw = (opts.env ?? process.env).PRAEX_SANDBOX?.trim().toLowerCase()
  if (raw === "0" || raw === "false") return "off"
  if (raw === "1" || raw === "true") return "files"
  if (raw === "auto" || opts.configSandbox === "auto") return "fenced"
  return opts.configSandbox === true ? "files" : "off"
}

export function isSandboxEnabled(opts: ModeInput = {}): boolean {
  return sandboxMode(opts) !== "off"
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

function isLink(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink()
  } catch {
    return false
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

type GitProtection = {
  // Folders that may not be moved away (a new .git in the same place would bring its own hooks).
  pinned: string[]
  hooks: string[]
  files: string[]
}

// Git runs what is in its hooks and in its config (core.hooksPath, core.fsmonitor, aliases, filters), and later that
// happens outside the sandbox. So both stay read-only, together with the files that say where they are.
function gitProtection(workspace: string, homeDir: string): GitProtection {
  const none: GitProtection = { pinned: [], hooks: [], files: [] }
  const dotGit = path.join(workspace, ".git")
  try {
    const stat = lstatSync(dotGit)
    if (stat.isDirectory()) {
      return {
        pinned: [dotGit],
        hooks: [path.join(dotGit, "hooks")],
        files: [path.join(dotGit, "config"), path.join(dotGit, "config.worktree")],
      }
    }
    // A link's target is outside the workspace, where nothing is writable, or inside it as a plain folder.
    if (!stat.isFile()) return none
    const [gitdir, linked] = resolveGitWorktreeDirs(workspace, homeDir)
    if (!gitdir) return { ...none, files: [dotGit] }
    const common = linked ?? gitdir
    return {
      pinned: Array.from(new Set([gitdir, common])),
      hooks: [path.join(common, "hooks")],
      files: [
        dotGit,
        path.join(common, "config"),
        ...(linked ? [path.join(gitdir, "commondir")] : []),
        path.join(gitdir, "config.worktree"),
      ],
    }
  } catch {
    return none
  }
}

const GIT_REFUSED =
  /(\.git\/(config|hooks)\b|'?\.git'?\s+to\b).*(Read-only file system|Device or resource busy|Operation not permitted)/

// The system's own message ("Device or resource busy") does not say why, so the model would try again.
export function gitHint(output: string): string | undefined {
  if (!output.split("\n").some((line) => GIT_REFUSED.test(line))) return undefined
  return "The shell sandbox keeps .git/config and .git/hooks read-only, because Git runs what is in them. Commits, branches, merges and stashes work. If this change is needed, ask the user to run the command."
}

const SECRET_DIRS = [".ssh", ".aws", ".gnupg"]

function secretPaths(input: { homeDir?: string; dataDir?: string }) {
  const homeDir = path.resolve(input.homeDir ?? os.homedir())
  const files = new Set<string>([path.join(homeDir, ".local", "share", "praex", "auth.json")])
  if (input.dataDir) {
    files.add(path.join(path.resolve(input.dataDir), "auth.json"))
  } else if (!input.homeDir && process.env.XDG_DATA_HOME) {
    files.add(path.join(path.resolve(process.env.XDG_DATA_HOME), "praex", "auth.json"))
  }
  return { dirs: SECRET_DIRS.map((dir) => path.join(homeDir, dir)), files: Array.from(files) }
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
  fence?: Fence.Input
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
  if (input.fence) args.push(...Fence.before(input.dataDir ?? path.join(homeDir, ".local", "share", "praex")))
  for (const dir of writable) {
    args.push("--bind", dir, dir)
  }

  const git = gitProtection(canonicalWorkspace, homeDir)
  // A mount point cannot be moved or replaced from inside.
  for (const dir of git.pinned) {
    args.push("--bind", dir, dir)
  }
  for (const file of git.files) {
    if (existsSync(file)) args.push("--ro-bind", canonicalizePath(file), canonicalizePath(file))
  }
  for (const dir of git.hooks) {
    if (existsSync(dir)) args.push("--ro-bind", canonicalizePath(dir), canonicalizePath(dir))
    // Missing: an empty read-only folder, so it cannot be created with something in it. A dangling link is left alone.
    else if (!isLink(dir)) args.push("--tmpfs", dir, "--remount-ro", dir)
  }

  // Hide host credential directories and Praex auth.json after writable binds so they stay inaccessible.
  const secrets = secretPaths(input)
  const hiddenDirs = new Set<string>()
  for (const dir of secrets.dirs) {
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

  const hiddenFiles = new Set<string>()
  for (const file of secrets.files) {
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

  if (input.fence) args.push(...Fence.after(input.fence, homeDir))

  args.push("--chdir", cwd, "--die-with-parent", "--", input.shell, "-c", input.command)
  return args
}

export function buildMacOSSandboxProfile(input: {
  workspace: string
  cwd?: string
  extraWritable?: readonly string[]
  tmpDirs?: readonly string[]
  homeDir?: string
  dataDir?: string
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

  // In a profile the last matching rule wins, so the exceptions come after the workspace is allowed.
  const both = (paths: readonly string[]) => Array.from(new Set(paths.flatMap((item) => [item, canonicalizePath(item)])))
  const rules = (kind: "subpath" | "literal", paths: readonly string[]) =>
    both(paths).map((item) => `(${kind} "${escapeSbpl(item)}")`)
  const git = gitProtection(canonicalWorkspace, homeDir)
  const secrets = secretPaths(input)
  const readOnly = [...rules("subpath", git.hooks), ...rules("literal", git.files)]

  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${subpathRules} ${devRules})`,
    ...(readOnly.length ? [`(deny file-write* ${readOnly.join(" ")})`] : []),
    ...(git.pinned.length ? [`(deny file-write-unlink ${rules("literal", git.pinned).join(" ")})`] : []),
    `(deny file-read* file-write* ${[...rules("subpath", secrets.dirs), ...rules("literal", secrets.files)].join(" ")})`,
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
        fence: input.fence,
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
    dataDir: input.dataDir,
  })
  return {
    command: detection.path,
    args: ["-p", profile, input.shell, "-c", input.command],
    sandboxed: true,
    runtime: "sandbox-exec",
  }
}

export * as Sandbox from "./sandbox"
