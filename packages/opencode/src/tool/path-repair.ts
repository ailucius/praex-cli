// Finds the file a model meant when the path it gave does not exist.
//
// Two mistakes are common with small models. They mis-copy the working folder (`/home/u/praex/next-level/2026-12`
// for `/home/u/praex-next-level-2026-12`: separators, dashes and spaces come out wrong while the letters and
// digits stay), and they give a bare file name that lives somewhere below the working folder. Both end as
// "file not found", or worse as a request for access to a folder that does not exist. This helper maps such a
// path back into the working folder when there is exactly one answer, and otherwise says nothing.

import fs from "node:fs"
import path from "node:path"

/** letters and digits only, lower case: what survives a mis-copied path */
export function squash(text: string) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")
}

export type Entry = { name: string; dir: boolean }

export type Probe = {
  /** true when the path exists */
  exists: (target: string) => boolean
  /** entries of a folder, or an empty list when it cannot be read */
  list: (dir: string) => Entry[]
}

/** the real file system; a folder reached through a link is not walked */
export const disk: Probe = {
  exists: (target) => fs.existsSync(target),
  list: (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).map((item) => ({ name: item.name, dir: item.isDirectory() }))
    } catch {
      return []
    }
  },
}

const SKIP = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".next", "target"])
const WALK_LIMIT = 4000

// splits a path into the front part that spells the working folder and what follows it
function split(given: string, directory: string) {
  if (!path.isAbsolute(given)) return undefined
  const want = squash(directory)
  if (!want) return undefined
  const normal = path.normalize(given)
  const parts = normal.split(path.sep).filter(Boolean)
  // the shortest front part that spells the working folder
  for (let cut = 1; cut <= parts.length; cut++) {
    const spelt = squash(parts.slice(0, cut).join(""))
    if (spelt.length > want.length) return undefined
    if (spelt !== want) continue
    let front = normal
    for (let up = cut; up < parts.length; up++) front = path.dirname(front)
    return { front, rest: parts.slice(cut) }
  }
  return undefined
}

/**
 * A path whose front part is the working folder written wrongly: returns the same path inside the real working
 * folder. The part after the working folder is kept as given, so this also works for a file that is still to be
 * written.
 */
export function insideWorkdir(given: string, directory: string): string | undefined {
  const found = split(given, directory)
  if (!found) return undefined
  const fixed = path.join(directory, ...found.rest)
  return fixed === path.normalize(given) ? undefined : fixed
}

// the same, but only when the folder as the model wrote it is not a real folder of its own
function misspelt(given: string, directory: string, probe: Probe): string | undefined {
  const found = split(given, directory)
  if (!found || probe.exists(found.front)) return undefined
  return path.join(directory, ...found.rest)
}

function within(target: string, directory: string) {
  const relative = path.relative(directory, target)
  return !relative.startsWith("..") && !path.isAbsolute(relative)
}

/** The one file below `directory` with this base name, or undefined when there is none or more than one. */
export function uniqueByName(name: string, directory: string, probe: Probe): string | undefined {
  const base = path.basename(name)
  if (!base || base === "." || base === "..") return undefined
  const found: string[] = []
  const queue = [directory]
  let seen = 0
  while (queue.length && seen < WALK_LIMIT && found.length < 2) {
    const dir = queue.shift()!
    for (const item of probe.list(dir)) {
      seen++
      if (SKIP.has(item.name)) continue
      const full = path.join(dir, item.name)
      if (item.name === base) found.push(full)
      else if (item.dir) queue.push(full)
    }
  }
  return found.length === 1 ? found[0] : undefined
}

/**
 * The existing file that was meant by a path that does not exist, or undefined.
 *
 * @param given the path as the model gave it (absolute, or relative to the working folder)
 * @param directory the working folder
 */
export function closest(given: string, directory: string, probe: Probe = disk): string | undefined {
  const absolute = path.isAbsolute(given) ? path.normalize(given) : path.resolve(directory, given)
  if (probe.exists(absolute)) return undefined
  const moved = misspelt(absolute, directory, probe)
  if (moved && probe.exists(moved)) return moved
  // a bare name, or a path inside the working folder that leads nowhere: the only file of that name below it
  const meant = moved ?? absolute
  if (!within(meant, directory)) return undefined
  const match = uniqueByName(meant, directory, probe)
  return match && match !== absolute ? match : undefined
}

export type Resolved = {
  /** the absolute path to use */
  path: string
  /** set when the path was repaired: a sentence for the model */
  note?: string
}

function note(given: string, used: string, directory: string) {
  return `Note: ${given} does not exist. ${used} was used instead. ${hint(directory)}`
}

/** For a tool that needs a file that exists (read, edit). */
export function existing(given: string, directory: string, probe: Probe = disk): Resolved {
  const absolute = path.isAbsolute(given) ? given : path.resolve(directory, given)
  const found = closest(given, directory, probe)
  return found ? { path: found, note: note(given, found, directory) } : { path: absolute }
}

/** For a tool that may create the file (write): only a mis-copied working folder is repaired. */
export function target(given: string, directory: string, probe: Probe = disk): Resolved {
  const absolute = path.isAbsolute(given) ? given : path.resolve(directory, given)
  if (probe.exists(absolute)) return { path: absolute }
  const moved = misspelt(path.normalize(absolute), directory, probe)
  return moved && moved !== path.normalize(absolute) ? { path: moved, note: note(given, moved, directory) } : { path: absolute }
}

/**
 * True when the folder the path would be in does not exist. For a path outside the working folder there is then
 * nothing to ask access for. A missing file in a folder that does exist still goes through the access question.
 */
export function nowhere(absolute: string, probe: Probe = disk) {
  return !probe.exists(path.dirname(absolute))
}

/** What the model is told when a path was not found and could not be repaired. */
export function hint(directory: string) {
  return `The working folder is ${directory}. Give paths relative to it, or absolute paths that start with it exactly as written here.`
}

export * as PathRepair from "./path-repair"
