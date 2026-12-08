import * as InstanceState from "@/effect/instance-state"
import { FileSystem } from "@opencode-ai/core/filesystem"
import { LocationServiceMap } from "@opencode-ai/core/location-layer"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath, RelativePath } from "@opencode-ai/core/schema"
import { Cause, Effect, Layer, Option } from "effect"
import type { PlatformError } from "effect/PlatformError"
import ignore from "ignore"
import path from "path"
import { HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import { FileNotFoundError } from "../errors"

// The 400 these routes document (BadRequestError) is the legacy body SchemaErrorMiddleware sends for a bad
// query, so a bad path sends that body too: one shape per documented status. The text names no server path
// beyond what the client sent.
function badPath(message: string) {
  return HttpServerResponse.jsonUnsafe({ name: "BadRequest", data: { message, kind: "Query" } }, { status: 400 })
}

function pathEscapes() {
  return badPath("Path escapes the location")
}

// A symlink inside the location can point outside it. The filesystem service compares real paths and
// dies on that; compare them here first so it is the same 400. Call only for a path that exists.
const resolvesOutside = Effect.fnUntraced(function* (directory: string, target: string) {
  const fs = yield* FSUtil.Service
  const [root, real] = yield* Effect.all([fs.realPath(directory), fs.realPath(target)]).pipe(Effect.orDie)
  return !FSUtil.contains(root, real)
})

// Linux follows at most 40 symlinks on one path; so does the walk below.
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
// outside then leads outside whether or not its target exists. undefined for a fault or too many links (a symlink
// loop, which stays a logged 500 like any other broken tree on the server).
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

// Whether a path resolves: "missing" when the existence check says it names nothing (ELOOP counts, and the walk in
// listRefusal then finds the loop and treats it as a fault). Any other failure (EACCES, EIO) is a fault, not a missing
// path, and fails with its error.
const pathPresence = (target: string): Effect.Effect<"present" | "missing", PlatformError, FSUtil.Service> =>
  FSUtil.Service.use((fs) => fs.exists(target)).pipe(
    Effect.map((exists) => (exists ? ("present" as const) : ("missing" as const))),
    Effect.catchIf(namesNothing, () => Effect.succeed("missing" as const)),
  )

// The client mistake that keeps GET /file from listing a path (the filesystem service dies on each), or
// undefined when there is none. The path is the one the client sent, relative to the location. Check it the way
// the service does: it stays inside the location as written, leads inside the location's real folder, exists, and
// is a folder. A fault in a check (EACCES, EIO) is no client mistake: undefined lets the listing run, so its own
// failure is the logged 500. The only failure is the 404 for a missing path.
const listRefusal = Effect.fnUntraced(function* (directory: string, requested: string) {
  const fs = yield* FSUtil.Service
  const target = path.resolve(directory, requested)
  const missing = () => new FileNotFoundError({ path: requested, message: `Path not found: ${requested}` })
  if (!FSUtil.contains(directory, target)) return pathEscapes()
  const presence = yield* pathPresence(target).pipe(Effect.orElseSucceed(() => undefined))
  if (presence === undefined) return undefined
  const root = yield* look(fs.realPath(directory))
  if (root === undefined) return undefined
  if (root === "missing") return yield* missing()
  if (presence === "missing") {
    // Where the path leads, not whether its end exists, tells missing from outside: a symlink to a missing path
    // outside is the same 400 as one to a path outside that exists.
    const end = yield* leadsTo(fs, root.value, path.relative(directory, target).split(path.sep))
    if (end === undefined) return undefined
    if (!FSUtil.contains(root.value, end)) return pathEscapes()
    return yield* missing()
  }
  const real = yield* look(fs.realPath(target))
  if (real === undefined) return undefined
  if (real === "missing") return yield* missing()
  if (!FSUtil.contains(root.value, real.value)) return pathEscapes()
  // The type, "Gone" when it was deleted since the check above, or undefined for a fault (EIO, say). A fault is
  // no client mistake, so it stays the logged 500: the pre-check lets the listing run, and the re-check raises
  // the listing's failure again.
  const type = yield* fs.stat(target).pipe(
    Effect.map((info) => info.type),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("Gone" as const)),
    Effect.orElseSucceed(() => undefined),
  )
  if (type === "Gone") return yield* missing()
  if (type === undefined || type === "Directory") return undefined
  return badPath(`Not a directory: ${requested}`)
})

// A listing failed after listRefusal passed: the path changed in between (a folder deleted, a symlink
// retargeted outside, a folder replaced by a file). Answer what it is now; re-raise any other failure, which
// the error middleware logs and answers with a 500. A re-check that dies is no answer either: the listing's
// failure is raised again, so the log shows its cause and not the re-check's.
export const listFailure = Effect.fnUntraced(function* <E>(
  directory: string,
  requested: string,
  cause: Cause.Cause<E>,
) {
  const refused = yield* listRefusal(directory, requested).pipe(Effect.catchDefect(() => Effect.succeed(undefined)))
  if (refused) return refused
  return yield* Effect.failCause(cause)
})

export const fileHandlers = HttpApiBuilder.group(InstanceHttpApi, "file", (handlers) =>
  Effect.gen(function* () {
    const ripgrep = yield* Ripgrep.Service
    const locations = yield* LocationServiceMap

    const filesystem = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      return yield* effect.pipe(
        Effect.provide(
          locations.get(Location.Ref.make({ directory: AbsolutePath.make((yield* InstanceState.context).directory) })),
        ),
      )
    })

    const findText = Effect.fn("FileHttpApi.findText")(function* (ctx: { query: { pattern: string } }) {
      return (yield* ripgrep
        .grep({ cwd: (yield* InstanceState.context).directory, pattern: ctx.query.pattern, limit: 10 })
        .pipe(Effect.orDie)).map((match) => ({
        path: { text: match.entry.path },
        lines: { text: match.text },
        line_number: match.line,
        absolute_offset: match.offset,
        submatches: match.submatches.map((submatch) => ({
          match: { text: submatch.text },
          start: submatch.start,
          end: submatch.end,
        })),
      }))
    })

    const findFile = Effect.fn("FileHttpApi.findFile")(function* (ctx: {
      query: { query: string; dirs?: "true" | "false"; type?: "file" | "directory"; limit?: number }
    }) {
      const directory = (yield* InstanceState.context).directory
      const limit = ctx.query.limit ?? 10
      const type = ctx.query.type ?? (ctx.query.dirs === "false" ? "file" : undefined)
      const started = performance.now()
      const found = yield* filesystem(FileSystem.Service.use((fs) => fs.find({ query: ctx.query.query, limit, type })))
      yield* Effect.logInfo("find file", {
        query: ctx.query.query,
        type,
        directory,
        limit,
        results: found.length,
        duration: Math.round(performance.now() - started),
      })
      return found.map((item) => item.path)
    })

    const findSymbol = Effect.fn("FileHttpApi.findSymbol")(function* () {
      return []
    })

    const list = Effect.fn("FileHttpApi.list")(function* (ctx: { query: { path: string } }) {
      const directory = (yield* InstanceState.context).directory
      const refused = yield* listRefusal(directory, ctx.query.path)
      if (refused) return refused
      return yield* filesystem(
        Effect.gen(function* () {
          const fs = yield* FileSystem.Service
          const raw = yield* FSUtil.Service
          const location = yield* Location.Service
          const ignored = ignore()
          const gitignore = yield* raw
            .readFileString(path.join(location.project.directory, ".gitignore"))
            .pipe(Effect.catch(() => Effect.succeed("")))
          if (gitignore) ignored.add(gitignore)
          const ignorefile = yield* raw
            .readFileString(path.join(location.project.directory, ".ignore"))
            .pipe(Effect.catch(() => Effect.succeed("")))
          if (ignorefile) ignored.add(ignorefile)
          return (yield* fs.list({ path: RelativePath.make(ctx.query.path) })).map((item) => ({
            name: path.basename(item.path),
            path: item.path,
            absolute: path.resolve(location.directory, item.path),
            type: item.type,
            ignored: ignored.ignores(
              path.relative(location.project.directory, path.resolve(location.directory, item.path)) +
                (item.type === "directory" ? "/" : ""),
            ),
          }))
        }),
      ).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => listFailure(directory, ctx.query.path, cause),
        ),
      )
    })

    const content = Effect.fn("FileHttpApi.content")(function* (ctx: { query: { path: string } }) {
      const directory = (yield* InstanceState.context).directory
      const file = path.resolve(directory, ctx.query.path)
      if (!FSUtil.contains(directory, file)) return pathEscapes()
      if (!(yield* FSUtil.Service.use((fs) => fs.existsSafe(file)))) return { type: "text" as const, content: "" }
      if (yield* resolvesOutside(directory, file)) return pathEscapes()
      return yield* filesystem(
        FileSystem.Service.use((fs) => fs.read({ path: RelativePath.make(ctx.query.path) })),
      ).pipe(
        Effect.flatMap((item) =>
          Effect.gen(function* () {
            const text = item.content.includes(0)
              ? Option.none<string>()
              : yield* Effect.sync(() => new TextDecoder("utf-8", { fatal: true }).decode(item.content)).pipe(
                  Effect.option,
                )
            return { item, text }
          }),
        ),
        Effect.map(({ item, text }) =>
          Option.isSome(text)
            ? { type: "text" as const, content: text.value.trim() }
            : {
                type: "binary" as const,
                content: Buffer.from(item.content).toString("base64"),
                encoding: "base64" as const,
                mimeType: item.mime,
              },
        ),
      )
    })

    const status = Effect.fn("FileHttpApi.status")(function* () {
      return []
    })

    return handlers
      .handle("findText", findText)
      .handle("findFile", findFile)
      .handle("findSymbol", findSymbol)
      .handle("list", list)
      .handle("content", content)
      .handle("status", status)
  }),
).pipe(Layer.provide(LocationServiceMap.layer))
