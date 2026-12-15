export * as HomeGuard from "./home-guard"

import fs from "fs"
import path from "path"

/**
 * Search in the home folder builds no index: each search walks the tree on demand, at most `depth` folders
 * deep and stopping after `files` files. ~/dev/app/README.md (depth 3) is found; a file four folders below a
 * project inside home is not, which is what the project folder itself is for.
 */
export const BOUNDS = { depth: 4, files: 5_000 } as const

/**
 * Folders the home walk leaves out, so the file cap goes to work folders. Hidden folders (~/.cache, ~/.local,
 * ~/.var, ...) are already skipped, as ripgrep skips hidden paths unless asked. node_modules is skipped at any
 * depth; the rest only directly in home (a project's own Library folder is kept): macOS app data, downloads,
 * Ubuntu snaps, Windows app data.
 */
export const SKIP: readonly string[] = ["node_modules", "/Library", "/Downloads", "/snap", "/AppData"]

/** The real path of `filepath` (symlinks resolved), or the path itself when it cannot be resolved. */
export function realpath(filepath: string) {
  try {
    return fs.realpathSync(filepath)
  } catch {
    return filepath
  }
}

type Real = (filepath: string) => string

/**
 * True when `directory` is exactly the user's home folder: not a folder inside it, not one above it. Both are
 * compared as real paths (`real`), so a symlinked home (/home -> /var/home on Fedora Atomic) still matches;
 * case is ignored on macOS and Windows. The default `real` leaves paths as they are, which keeps this pure.
 */
export function isHome(
  directory: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
  real: Real = (filepath) => filepath,
) {
  if (!home) return false
  const a = path.resolve(real(path.resolve(directory)))
  const b = path.resolve(real(path.resolve(home)))
  if (platform === "darwin" || platform === "win32") return a.toLowerCase() === b.toLowerCase()
  return a === b
}

/**
 * What a session folder gets. Home gets no recursive file watcher (on Linux nothing in home is skipped, so the
 * whole tree would be watched) and no full file index; any other folder is watched and indexed as before.
 * The server passes `realpath` as `real`.
 */
export function plan(
  directory: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
  real: Real = (filepath) => filepath,
) {
  const atHome = isHome(directory, home, platform, real)
  return { watch: !atHome, index: atHome ? ("bounded" as const) : ("full" as const) }
}
