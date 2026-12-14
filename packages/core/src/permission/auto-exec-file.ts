// Pure matcher for files that execute code automatically when a shell starts, git runs,
// a package manager installs dependencies, or an editor opens a workspace.
// Zero Node/Bun runtime imports so both core, opencode, and TUI code can use it directly.

export type AutoExecCategory = "shell" | "git" | "package" | "hook" | "editor"

export type AutoExecMatch = {
  category: AutoExecCategory
  reason: string
  path: string
}

const SHELL_INIT_FILES = new Set([
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".profile",
  ".kshrc",
  "config.fish",
])

const PACKAGE_CONFIG_FILES = new Set([".npmrc", ".yarnrc", ".yarnrc.yml", ".pypirc"])

const HOOK_CONFIG_FILES = new Set([".pre-commit-config.yaml"])

function splitSegments(filePath: string): string[] {
  const isAbsolute = filePath.startsWith("/") || filePath.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(filePath)
  const raw = filePath.toLowerCase().split(/[\\/]/)
  const out: string[] = []
  for (const segment of raw) {
    if (!segment || segment === ".") continue
    if (segment === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") {
        // Keep Windows drive letter root intact (e.g. "c:").
        if (!(out.length === 1 && /^[a-z]:$/.test(out[0]!))) {
          out.pop()
        }
      } else if (!isAbsolute) {
        out.push("..")
      }
      continue
    }
    out.push(segment)
  }
  return out
}

function endsWithSegments(parts: readonly string[], suffix: readonly string[]): boolean {
  if (parts.length < suffix.length) return false
  const offset = parts.length - suffix.length
  for (let i = 0; i < suffix.length; i++) {
    if (parts[offset + i] !== suffix[i]) return false
  }
  return true
}

function hasFolderSubpath(parts: readonly string[], folderChain: readonly string[]): boolean {
  if (parts.length <= folderChain.length) return false
  outer: for (let i = 0; i < parts.length - folderChain.length; i++) {
    for (let j = 0; j < folderChain.length; j++) {
      if (parts[i + j] !== folderChain[j]) continue outer
    }
    return true
  }
  return false
}

export function matchAutoExecFile(filePath: string): AutoExecMatch | undefined {
  const parts = splitSegments(filePath)
  if (parts.length === 0) return undefined
  const basename = parts[parts.length - 1]!

  if (SHELL_INIT_FILES.has(basename)) {
    return {
      category: "shell",
      path: filePath,
      reason: `Changes a shell startup file, which runs automatically in new terminals (${filePath})`,
    }
  }

  if (basename === ".gitconfig" || endsWithSegments(parts, [".git", "config"]) || endsWithSegments(parts, [".config", "git", "config"])) {
    return {
      category: "git",
      path: filePath,
      reason: `Changes git configuration, which can execute commands automatically (${filePath})`,
    }
  }

  if (hasFolderSubpath(parts, [".git", "hooks"])) {
    return {
      category: "git",
      path: filePath,
      reason: `Changes a git hook, which executes automatically on git actions (${filePath})`,
    }
  }

  if (HOOK_CONFIG_FILES.has(basename) || hasFolderSubpath(parts, [".husky"])) {
    return {
      category: "hook",
      path: filePath,
      reason: `Changes git hook configuration, which executes automatically on commit or push (${filePath})`,
    }
  }

  if (PACKAGE_CONFIG_FILES.has(basename) || endsWithSegments(parts, [".cargo", "config.toml"])) {
    return {
      category: "package",
      path: filePath,
      reason: `Changes package manager or build settings, which can execute code automatically (${filePath})`,
    }
  }

  if (endsWithSegments(parts, [".vscode", "tasks.json"]) || endsWithSegments(parts, [".vscode", "settings.json"])) {
    return {
      category: "editor",
      path: filePath,
      reason: `Changes editor settings or tasks, which can execute commands automatically (${filePath})`,
    }
  }

  return undefined
}

export function isAutoExecFile(filePath: string): boolean {
  return matchAutoExecFile(filePath) !== undefined
}

export function autoExecFileGuard(paths: readonly string[]): string | undefined {
  for (const filePath of paths) {
    const match = matchAutoExecFile(filePath)
    if (match) return match.reason
  }
  return undefined
}
