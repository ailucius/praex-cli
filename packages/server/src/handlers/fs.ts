import { FileSystem } from "@opencode-ai/core/filesystem"
import { RelativePath } from "@opencode-ai/core/schema"
import { Cause, Effect } from "effect"
import { PlatformError } from "effect/PlatformError"
import { HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Api } from "../api"
import { PathNotFoundError } from "../errors"
import { response } from "../groups/location"

// The filesystem service dies on every failure. "No such file" becomes the 404; any other failure, such as
// permission denied or an I/O error, keeps its logged 500.
const isMissing = <E>(cause: Cause.Cause<E>) =>
  cause.reasons.some(
    (reason) =>
      Cause.isDieReason(reason) && reason.defect instanceof PlatformError && reason.defect.reason._tag === "NotFound",
  )

export const FileSystemHandler = HttpApiBuilder.group(Api, "server.fs", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handleRaw("fs.read", (ctx) =>
        Effect.gen(function* () {
          // The path as the client sent it, relative to the location.
          const requested = decodeURIComponent(new URL(ctx.request.url, "http://localhost").pathname.slice(13))
          const file = yield* Effect.catchCauseIf(
            (yield* FileSystem.Service).read({ path: RelativePath.make(requested) }),
            isMissing,
            () => Effect.fail(new PathNotFoundError({ path: requested, message: `Path not found: ${requested}` })),
          )
          return HttpServerResponse.uint8Array(file.content, { contentType: file.mime })
        }),
      )
      .handle("fs.list", (ctx) =>
        response(
          Effect.gen(function* () {
            const fs = yield* FileSystem.Service
            return yield* fs.list(ctx.query)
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
)
