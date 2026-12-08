import { FSUtil } from "@opencode-ai/core/fs-util"
import { Effect } from "effect"
import type { PlatformError } from "effect/PlatformError"
import path from "path"

// How the file routes tell a path that names nothing from one that leads outside the location, and both from a fault.
// The /api file handler and the legacy /file handler both check paths with it.

// Linux follows at most 40 symlinks on one path; so does the walk below.
const maxLinks = 40

// Whether a failed filesystem call says the path names nothing: ENOENT (NotFound), ENOTDIR and ELOOP (BadResource), a
// NUL byte (BadArgument), or a name too long (ENAMETOOLONG, which the platform reports as Unknown, so it is read from
// the error's code). Any other failure (EACCES, EIO) is a fault.
export const namesNothing = (error: PlatformError) => {
  const reason = error.reason
  if (reason._tag === "NotFound" || reason._tag === "BadResource" || reason._tag === "BadArgument") return true
  const cause = reason.cause
  return (
    reason._tag === "Unknown" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "ENAMETOOLONG"
  )
}

// What one filesystem call says about a path: its result, "missing" when the path names nothing, or undefined for a
// fault such as EACCES or EIO.
export const look = <A>(effect: Effect.Effect<A, PlatformError>) =>
  effect.pipe(
    Effect.map((value) => ({ value })),
    Effect.catch((error) => Effect.succeed(namesNothing(error) ? ("missing" as const) : undefined)),
  )

// The parts of a symlink's text after its root. A backslash separates parts only on Windows.
const segments = (text: string) => text.slice(path.parse(text).root.length).split(path.sep === "/" ? "/" : /[\\/]/)

// Where `parts` lead from the real folder `from`, following symlinks as the system does, for a path that does not
// resolve or whose resolution faults. A symlink whose target is missing, or whose resolution faults, is followed by
// its text. In a real folder outside `from`, every way the system stops there leads outside, whatever the text says
// after: a name that is not there, a `..` out of something that is no folder, a fault (EACCES, EIO, or a `..` out of a
// folder the server may not search). So does too many links (a symlink loop) once the walk has been outside at all.
// An answer then does not tell a missing name outside from a file, a loop or a folder the server may not search
// there. What stays observable is what the system itself follows back in, as the walk does: a searchable real folder
// outside (reached by a link, or left by a `..`) and a link outside that points into `from`. A fault in a folder
// inside `from`, or a loop that never left it, gives undefined: a broken tree on the server, which stays a logged 500.
export const leadsTo = (fsutil: FSUtil.Interface, from: string, parts: ReadonlyArray<string>) => {
  let links = 0
  // The first real folder outside `from` the walk has been in. The folders above `from` count only when the walk
  // reads a link in one: a link that names the location from the root of the filesystem, or climbs out with .. and
  // back, passes them on its way in without leaving.
  let left: string | undefined
  const reach = (at: string) => {
    if (left === undefined && !FSUtil.overlaps(from, at)) left = at
  }
  // A walk ends at a path (resolved, or missing inside `from`), outside (it stopped in the real folder `at` outside
  // `from`, or on too many links after it had been outside: whatever the rest of the path says, it has left, so every
  // walk above keeps that folder as it is), or undefined (it stopped inside without having left).
  type End = { readonly end: string } | { readonly outside: string } | undefined
  const stopped = (at: string): End => (FSUtil.contains(from, at) ? undefined : { outside: at })
  const walk = (start: string, steps: ReadonlyArray<string>): Effect.Effect<End> =>
    Effect.gen(function* () {
      let at = start
      for (const [index, part] of steps.entries()) {
        if (part === "" || part === ".") continue
        if (part === "..") {
          // Looking `..` up in `at` takes the right to search `at`, and `at` must be a folder: the text alone checks
          // neither. Outside `from`, a `..` the system refuses stops the walk there. stat gets the path as written:
          // the platform's realPath folds the `..` away before the system sees it.
          if (!FSUtil.contains(from, at)) {
            const up = yield* look(fsutil.stat(`${at}${path.sep}..`))
            if (up === undefined || up === "missing") return stopped(at)
          }
          at = path.dirname(at)
          reach(at)
          continue
        }
        const next = path.join(at, part)
        const real = yield* look(fsutil.realPath(next))
        if (real !== undefined && real !== "missing") {
          at = real.value
          reach(at)
          continue
        }
        // `next` does not resolve, or its resolution faults: a symlink leads where its text points. Otherwise a
        // `next` that does not resolve inside `from` is the end (nothing below it exists); outside `from`, or after a
        // fault, the walk stops here.
        const rest = steps.slice(index + 1)
        const link = yield* look(fsutil.readLink(next))
        if (link === "missing" && real === "missing" && FSUtil.contains(from, at)) {
          return { end: path.join(next, ...rest) }
        }
        if (link === undefined || link === "missing") return stopped(at)
        if (left === undefined && !FSUtil.contains(from, at)) left = at
        if (++links > maxLinks) return left === undefined ? undefined : { outside: left }
        const target = yield* walk(path.isAbsolute(link.value) ? path.parse(link.value).root : at, segments(link.value))
        if (target === undefined || "outside" in target) return target
        return { end: path.join(target.end, ...rest) }
      }
      return { end: at }
    })
  return walk(from, parts).pipe(
    Effect.map((result) => (result === undefined ? undefined : "outside" in result ? result.outside : result.end)),
  )
}
