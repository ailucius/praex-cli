import { FileSystem } from "@opencode-ai/core/filesystem"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { RelativePath } from "@opencode-ai/core/schema"
import { Cause, Effect, Layer } from "effect"
import { HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import path from "path"
import { Api } from "../api"
import { InvalidRequestError, PathNotFoundError } from "../errors"
import { response } from "../groups/location"
import { leadsTo, look } from "../path-walk"

// The client mistake that keeps the filesystem service from serving `requested` (the path as the client sent it,
// relative to the location) as a file or a directory, or undefined when there is none. The service dies with plain
// errors whose text is no contract, so check first, the way it checks: the path stays inside the location as
// written, it leads inside the location's real folder, it exists, and it has the type asked for. A fault in the
// check itself (EACCES, EIO) is no client mistake: undefined lets the service call run and fail as it does. A path
// that has already left the location's real folder when it stops (a fault, a loop, or a missing name there) is the
// escape, so the answer does not tell what stopped it out there. Only what the system itself follows back in shows
// (a searchable folder or a link outside that leads into the location; see leadsTo).
const refusal = Effect.fnUntraced(function* (fsutil: FSUtil.Interface, requested: string, type: "File" | "Directory") {
  const directory = (yield* Location.Service).directory
  const absolute = path.resolve(directory, requested)
  const escapes = () => new InvalidRequestError({ message: "Path escapes the location" })
  const missing = () => new PathNotFoundError({ path: requested, message: `Path not found: ${requested}` })
  if (!FSUtil.contains(directory, absolute)) return escapes()
  const root = yield* look(fsutil.realPath(directory))
  if (root === undefined || root === "missing") return undefined
  const real = yield* look(fsutil.realPath(absolute))
  if (real === undefined || real === "missing") {
    // Where the path leads tells missing (or a fault) inside from outside.
    const end = yield* leadsTo(fsutil, root.value, path.relative(directory, absolute).split(path.sep))
    if (end === undefined) return undefined
    if (!FSUtil.contains(root.value, end)) return escapes()
    return real === "missing" ? missing() : undefined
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
