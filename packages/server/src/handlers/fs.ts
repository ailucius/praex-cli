import { FileSystem } from "@opencode-ai/core/filesystem"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { RelativePath } from "@opencode-ai/core/schema"
import { Cause, Effect, Layer } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import path from "path"
import { Api } from "../api"
import { InvalidRequestError, PathNotFoundError } from "../errors"
import { response } from "../groups/location"

// Linux follows at most 40 symlinks on one path; so does the check below.
const maxLinks = 40

// Whether a failed filesystem call says the path names nothing: ENOENT (NotFound), ENOTDIR and ELOOP (BadResource), a
// NUL byte (BadArgument), or a name too long (ENAMETOOLONG, which the platform reports as Unknown, so it is read from
// the error's code). Any other failure (EACCES, EIO) is a fault.
const namesNothing = (error: PlatformError) => {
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
const look = <A>(effect: Effect.Effect<A, PlatformError>) =>
  effect.pipe(
    Effect.map((value) => ({ value })),
    Effect.catch((error) => Effect.succeed(namesNothing(error) ? ("missing" as const) : undefined)),
  )

// The parts of a symlink's text after its root. A backslash separates parts only on Windows.
const segments = (text: string) => text.slice(path.parse(text).root.length).split(path.sep === "/" ? "/" : /[\\/]/)

// Where `parts` lead from the real folder `from`, following symlinks as the system does, for a path that does not
// resolve: the end is missing, so a symlink whose target is missing is followed by its text. A link that points
// outside then leads outside whether or not its target exists. undefined for a fault or too many links.
const leadsTo = (fsutil: FSUtil.Interface, from: string, parts: ReadonlyArray<string>) => {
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

// The client mistake that keeps the filesystem service from serving `requested` (the path as the client sent it,
// relative to the location) as a file or a directory, or undefined when there is none. The service dies with plain
// errors whose text is no contract, so check first, the way it checks: the path stays inside the location as
// written, it leads inside the location's real folder, it exists, and it has the type asked for. A fault in the
// check itself (EACCES, EIO) is no client mistake: undefined lets the service call run and fail as it does.
const refusal = Effect.fnUntraced(function* (fsutil: FSUtil.Interface, requested: string, type: "File" | "Directory") {
  const directory = (yield* Location.Service).directory
  const absolute = path.resolve(directory, requested)
  const escapes = () => new InvalidRequestError({ message: "Path escapes the location" })
  const missing = () => new PathNotFoundError({ path: requested, message: `Path not found: ${requested}` })
  if (!FSUtil.contains(directory, absolute)) return escapes()
  const root = yield* look(fsutil.realPath(directory))
  if (root === undefined || root === "missing") return undefined
  const real = yield* look(fsutil.realPath(absolute))
  if (real === undefined) return undefined
  if (real === "missing") {
    const end = yield* leadsTo(fsutil, root.value, path.relative(directory, absolute).split(path.sep))
    if (end === undefined) return undefined
    return FSUtil.contains(root.value, end) ? missing() : escapes()
  }
  if (!FSUtil.contains(root.value, real.value)) return escapes()
  const info = yield* look(fsutil.stat(real.value))
  if (info === undefined) return undefined
  if (info === "missing") return missing()
  if (info.value.type === type) return undefined
  return new InvalidRequestError({ message: `${type === "File" ? "Not a file" : "Not a directory"}: ${requested}` })
})

// Run a filesystem service call on `requested` unless the path is a client mistake. When the call fails after the
// check passed, the path changed in between (deleted, retargeted, replaced): answer what it is now, or re-raise the
// failure, which the error middleware logs and answers with a 500.
const checked = <A, E, R>(
  fsutil: FSUtil.Interface,
  requested: string,
  type: "File" | "Directory",
  call: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const refused = yield* refusal(fsutil, requested, type)
    if (refused) return yield* Effect.fail(refused)
    return yield* call.pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          Effect.gen(function* () {
            const again = yield* refusal(fsutil, requested, type)
            if (again) return yield* Effect.fail(again)
            return yield* Effect.failCause(cause)
          }),
      ),
    )
  })

export const FileSystemHandler = HttpApiBuilder.group(Api, "server.fs", (handlers) =>
  Effect.gen(function* () {
    const fsutil = yield* FSUtil.Service
    return handlers
      .handleRaw("fs.read", (ctx) =>
        Effect.gen(function* () {
          // The path as the client sent it, relative to the location.
          const requested = decodeURIComponent(new URL(ctx.request.url, "http://localhost").pathname.slice(13))
          const fs = yield* FileSystem.Service
          const file = yield* checked(fsutil, requested, "File", fs.read({ path: RelativePath.make(requested) }))
          return HttpServerResponse.uint8Array(file.content, { contentType: file.mime })
        }),
      )
      .handle("fs.list", (ctx) =>
        response(
          Effect.gen(function* () {
            const fs = yield* FileSystem.Service
            return yield* checked(fsutil, ctx.query.path ?? ".", "Directory", fs.list(ctx.query))
          }),
        ),
      )
      .handle("fs.find", (ctx) =>
        response(
          Effect.gen(function* () {
            const fs = yield* FileSystem.Service
            return yield* fs.find(ctx.query)
          }),
        ),
      )
  }),
).pipe(Layer.provide(FSUtil.defaultLayer))
