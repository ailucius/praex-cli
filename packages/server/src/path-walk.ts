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
// resolve: the end is missing, so a symlink whose target is missing is followed by its text. A link that points
// outside then leads outside whether or not its target exists. undefined for a fault or too many links (a symlink
// loop, which stays a logged 500 like any other broken tree on the server).
export const leadsTo = (fsutil: FSUtil.Interface, from: string, parts: ReadonlyArray<string>) => {
  let links = 0
  const walk = (start: string, steps: ReadonlyArray<string>): Effect.Effect<string | undefined> =>
    Effect.gen(function* () {
      let at = start
      for (const [index, part] of steps.entries()) {
        if (part === "" || part === ".") continue
        if (part === "..") {
          at = path.dirname(at)
          continue
        }
        const next = path.join(at, part)
        const real = yield* look(fsutil.realPath(next))
        if (real === undefined) return undefined
        if (real !== "missing") {
          at = real.value
          continue
        }
        // `next` does not resolve, so nothing below it exists: the path ends here, or where this symlink points.
        const rest = steps.slice(index + 1)
        const link = yield* look(fsutil.readLink(next))
        if (link === undefined) return undefined
        if (link === "missing") return path.join(next, ...rest)
        if (++links > maxLinks) return undefined
        const target = yield* walk(path.isAbsolute(link.value) ? path.parse(link.value).root : at, segments(link.value))
        return target === undefined ? undefined : path.join(target, ...rest)
      }
      return at
    })
  return walk(from, parts)
}
