import { realpathSync } from "fs"
import path from "path"
import { LocalContext } from "@/util/local-context"
import { FSUtil } from "@opencode-ai/core/fs-util"
import type * as Project from "./project"

export interface InstanceContext {
  directory: string
  worktree: string
  project: Project.Info
}

export const context = LocalContext.create<InstanceContext>("instance")

/** Resolve symlinks up to the nearest existing ancestor so `./link/newfile` cannot escape workspace bounds. */
function canonicalPath(filepath: string): string {
  const abs = path.resolve(filepath)
  const suffix: string[] = []
  let cur = abs
  while (true) {
    try {
      const real = realpathSync(cur)
      return suffix.length ? path.join(real, ...suffix.reverse()) : real
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return abs
      suffix.push(path.basename(cur))
      cur = parent
    }
  }
}

function containsCanonical(root: string, filepath: string): boolean {
  if (!FSUtil.contains(root, filepath)) return false
  return FSUtil.contains(canonicalPath(root), canonicalPath(filepath))
}

/**
 * Check if a path is within the project boundary.
 * Returns true if path is inside ctx.directory OR ctx.worktree (lexically AND after symlink resolution).
 * Paths within the worktree but outside the working directory should not trigger external_directory permission.
 */
export function containsPath(filepath: string, ctx: InstanceContext): boolean {
  if (containsCanonical(ctx.directory, filepath)) return true
  // Non-git projects set worktree to "/" which would match ANY absolute path.
  // Skip worktree check in this case to preserve external_directory permissions.
  if (ctx.worktree === "/") return false
  return containsCanonical(ctx.worktree, filepath)
}
