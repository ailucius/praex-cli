export * as FileSystemSearch from "./search"

import fs from "fs"
import path from "path"
import { Context, Effect, Layer, Scope } from "effect"
import { Fff } from "#fff"
import fuzzysort from "fuzzysort"
import { FileSystem } from "../filesystem"
import { FSUtil } from "../fs-util"
import { Location } from "../location"
import { Ripgrep } from "../ripgrep"
import { RelativePath } from "../schema"
import { Flag } from "../flag/flag"
import { artifact } from "./artifact"
import { Global } from "../global"
import { HomeGuard } from "./home-guard"

export interface Interface {
  readonly find: (input: FileSystem.FindInput) => Effect.Effect<FileSystem.Entry[]>
  readonly glob: (input: FileSystem.GlobInput) => Effect.Effect<readonly FileSystem.Entry[]>
  readonly grep: (input: FileSystem.GrepInput) => Effect.Effect<readonly FileSystem.Match[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/FileSystem/Search") {}

/** Directory entries ("a/", "a/b/") implied by a list of file paths. */
function parents(files: readonly string[]) {
  const directories = new Set<string>()
  for (const file of files) {
    const parts = file.split("/")
    parts.slice(0, -1).forEach((_, index) => directories.add(parts.slice(0, index + 1).join("/") + path.sep))
  }
  return Array.from(directories)
}

function rank(
  location: Location.Interface,
  input: FileSystem.FindInput,
  state: { readonly files: readonly string[]; readonly directories: readonly string[] },
) {
  const items =
    input.type === "file"
      ? state.files
      : input.type === "directory"
        ? state.directories
        : [...state.files, ...state.directories]
  return fuzzysort
    .go(
      input.query,
      items.filter((item) => !artifact(item)),
      { limit: input.limit ?? 50 },
    )
    .map((item) => {
      const relative = item.target
      const type = relative.endsWith(path.sep) ? ("directory" as const) : ("file" as const)
      const clean = type === "directory" ? relative.slice(0, -path.sep.length) : relative
      const absolute = path.resolve(location.directory, clean)
      return new FileSystem.Entry({
        path: RelativePath.make(relative),
        type,
        mime: type === "directory" ? "application/x-directory" : FSUtil.mimeType(absolute),
      })
    })
}

/** glob and grep straight from ripgrep, on demand; `bounds` caps how deep and how many when the caller sets no limit. */
const onDemand = (bounds?: { readonly depth: number; readonly files: number }) =>
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const ripgrep = yield* Ripgrep.Service
    const glob: Interface["glob"] = (input) =>
      Effect.gen(function* () {
        const target = path.resolve(location.directory, input.path ?? ".")
        const info = yield* fs.stat(target).pipe(Effect.orDie)
        const cwd = info.type === "File" ? path.dirname(target) : target
        return yield* ripgrep
          .glob({
            cwd,
            pattern: input.pattern,
            limit: input.limit ?? bounds?.files ?? Number.MAX_SAFE_INTEGER,
            maxDepth: bounds?.depth,
          })
          .pipe(
            Effect.map((result) =>
              result.map(
                (entry) =>
                  new FileSystem.Entry({
                    ...entry,
                    path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, entry.path))),
                  }),
              ),
            ),
            Effect.orDie,
          )
      })
    const grep: Interface["grep"] = (input) =>
      Effect.gen(function* () {
        const target = path.resolve(location.directory, input.path ?? ".")
        const info = yield* fs.stat(target).pipe(Effect.orDie)
        const cwd = info.type === "File" ? path.dirname(target) : target
        return yield* ripgrep
          .grep({
            cwd,
            pattern: input.pattern,
            file: info.type === "File" ? path.basename(target) : undefined,
            include: input.include,
            limit: input.limit ?? bounds?.files ?? Number.MAX_SAFE_INTEGER,
            maxDepth: bounds?.depth,
          })
          .pipe(
            Effect.map((result) =>
              result.map(
                (match) =>
                  new FileSystem.Match({
                    ...match,
                    entry: new FileSystem.Entry({
                      ...match.entry,
                      path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, match.entry.path))),
                    }),
                  }),
              ),
            ),
            Effect.orDie,
          )
      })
    return { glob, grep }
  })

export const ripgrepLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const ripgrep = yield* Ripgrep.Service
    const scope = yield* Scope.Scope
    const state = {
      files: [] as string[],
      directories: [] as string[],
    }
    const directories = new Set<string>()
    yield* ripgrep
      .find({
        cwd: location.directory,
        pattern: "*",
        limit: location.vcs ? Number.MAX_SAFE_INTEGER : 100_000,
        onEntry: (entry) =>
          Effect.sync(() => {
            state.files.push(entry.path)
            const parts = entry.path.split("/")
            parts.slice(0, -1).forEach((_, index) => directories.add(parts.slice(0, index + 1).join("/") + path.sep))
            state.directories = Array.from(directories)
          }),
      })
      .pipe(Effect.orDie, Effect.asVoid, Effect.forkIn(scope))
    const { glob, grep } = yield* onDemand()
    return Service.of({
      glob,
      grep,
      find: (input) => Effect.sync(() => rank(location, input, state)),
    })
  }),
)

/**
 * Search for the home folder: no index is built when the session opens. Each find walks home on demand, at
 * most HomeGuard.BOUNDS.depth folders deep, leaving out HomeGuard.SKIP and hidden folders, and stopping after
 * HomeGuard.BOUNDS.files files; glob and grep
 * carry the same bounds when the caller sets no limit.
 */
export const homeLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const ripgrep = yield* Ripgrep.Service
    const { glob, grep } = yield* onDemand(HomeGuard.BOUNDS)
    return Service.of({
      glob,
      grep,
      find: (input) =>
        ripgrep
          .find({
            cwd: location.directory,
            pattern: "*",
            limit: HomeGuard.BOUNDS.files,
            maxDepth: HomeGuard.BOUNDS.depth,
            exclude: HomeGuard.SKIP,
          })
          .pipe(
            Effect.map((entries) => {
              const files = entries.map((entry) => entry.path as string)
              return rank(location, input, { files, directories: parents(files) })
            }),
            Effect.catch((cause) =>
              Effect.logWarning("home file search failed", { cause: String(cause) }).pipe(Effect.as([])),
            ),
          ),
    })
  }),
)

export const fffLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const result = yield* Effect.try({
      try: () =>
        Fff.create({
          basePath: location.directory,
          aiMode: true,
          enableFsRootScanning: true,
          enableHomeDirScanning: true,
        }),
      catch: (cause) => cause,
    }).pipe(Effect.orDie)
    if (!result.ok) {
      // A deleted/renamed project directory must not kill instance bootstrap:
      // the app bootstraps every known project, and one stale path 500-ing
      // /agent takes down the whole home screen. Degrade to empty results.
      const missing = yield* Effect.sync(() => !fs.existsSync(location.directory))
      if (!missing) return yield* Effect.die(result.error)
      yield* Effect.logWarning("file search disabled: project directory missing", {
        directory: location.directory,
      })
      return Service.of({
        glob: () => Effect.succeed([]),
        grep: () => Effect.succeed([]),
        find: () => Effect.succeed([]),
      })
    }
    yield* Effect.addFinalizer(() => Effect.sync(() => result.value.destroy()).pipe(Effect.ignore))
    return Service.of({
      glob: (input) =>
        Effect.sync(() => {
          const prefix = input.path?.replaceAll("\\", "/").replace(/\/$/, "")
          const found = result.value.glob(prefix ? `${prefix}/${input.pattern}` : input.pattern, {
            pageIndex: 0,
            pageSize: input.limit,
          })
          if (!found.ok) throw found.error
          return found.value.items.map((item) => {
            const absolute = path.resolve(location.directory, item.relativePath)
            return new FileSystem.Entry({
              path: RelativePath.make(item.relativePath.replaceAll("\\", "/")),
              type: "file",
              mime: FSUtil.mimeType(absolute),
            })
          })
        }),
      grep: (input) =>
        Effect.sync(() => {
          const prefix = input.path?.replaceAll("\\", "/").replace(/\/$/, "")
          const found = result.value.grep(
            [prefix ? `${prefix}/**` : undefined, input.include, input.pattern]
              .filter((value) => value !== undefined)
              .join(" "),
            { mode: "regex", pageSize: input.limit, timeBudgetMs: 1_500 },
          )
          if (!found.ok) throw found.error
          return found.value.items.map((match) => {
            const bytes = Buffer.from(match.lineContent)
            return new FileSystem.Match({
              entry: new FileSystem.Entry({
                path: RelativePath.make(match.relativePath.replaceAll("\\", "/")),
                type: "file",
                mime: FSUtil.mimeType(match.relativePath),
              }),
              line: match.lineNumber,
              offset: match.byteOffset,
              text: match.lineContent.length > 2_000 ? match.lineContent.slice(0, 2_000) + "..." : match.lineContent,
              submatches: match.matchRanges.map(([start, end]) => ({
                text: bytes.subarray(start, end).toString("utf8"),
                start,
                end,
              })),
            })
          })
        }),
      find: (input) =>
        Effect.sync(() => {
          // asks for more than the limit: artifacts are dropped below
          const options = { pageIndex: 0, pageSize: (input.limit ?? 50) * 3 }
          const items = (() => {
            if (input.type === "file") {
              const found = result.value.fileSearch(input.query.trim(), options)
              if (!found.ok) throw found.error
              return found.value.items.map((item, index) => ({
                path: item.relativePath,
                type: "file" as const,
                score: found.value.scores[index]?.total ?? 0,
              }))
            }
            if (input.type === "directory") {
              const found = result.value.directorySearch(input.query.trim(), options)
              if (!found.ok) throw found.error
              return found.value.items.map((item, index) => ({
                path: item.relativePath,
                type: "directory" as const,
                score: found.value.scores[index]?.total ?? 0,
              }))
            }
            const found = result.value.mixedSearch(input.query.trim(), options)
            if (!found.ok) throw found.error
            return found.value.items.map((item, index) => ({
              path: item.item.relativePath,
              type: item.type,
              score: found.value.scores[index]?.total ?? 0,
            }))
          })()
          return items
            .filter((item) => !artifact(item.path))
            .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
            .slice(0, input.limit ?? 50)
            .map((item) => {
              const relative = item.path.replaceAll("\\", "/").replace(/\/$/, "")
              const absolute = path.resolve(location.directory, relative)
              return new FileSystem.Entry({
                path: RelativePath.make(relative + (item.type === "directory" ? path.sep : "")),
                type: item.type,
                mime: item.type === "directory" ? "application/x-directory" : FSUtil.mimeType(absolute),
              })
            })
        }),
    })
  }),
)

export const defaultLayer = Layer.unwrap(
  Effect.gen(function* () {
    const location = yield* Location.Service
    if (HomeGuard.plan(location.directory, Global.Path.home, process.platform, HomeGuard.realpath).index === "bounded")
      return homeLayer
    return Flag.OPENCODE_DISABLE_FFF || !Fff.available() ? ripgrepLayer : fffLayer
  }),
)
