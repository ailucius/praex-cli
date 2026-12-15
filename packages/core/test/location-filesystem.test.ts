import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Exit, Layer } from "effect"
import { FileSystem } from "@opencode-ai/core/filesystem"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { AbsolutePath, RelativePath } from "@opencode-ai/core/schema"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const provide = (directory: string) =>
  Effect.provide(
    FileSystem.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          FSUtil.defaultLayer,
          Ripgrep.defaultLayer,
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) }))),
        ),
      ),
    ),
  )

const withTmp = <A, E, R>(f: (directory: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(Effect.flatMap((tmp) => f(tmp.path)))

describe("FileSystem", () => {
  it.live("reads text and binary files", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "text.txt"), "hello"))
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "data.bin"), Buffer.from([0, 1, 2])))
        const service = yield* FileSystem.Service
        const text = yield* service.read({ path: RelativePath.make("text.txt") })
        const binary = yield* service.read({ path: RelativePath.make("data.bin") })
        expect(new TextDecoder().decode(text.content)).toBe("hello")
        expect(text.mime).toBe("text/plain")
        expect(binary.content).toEqual(new Uint8Array([0, 1, 2]))
      }).pipe(provide(directory)),
    ),
  )

  it.live("lists direct children", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.join(directory, "src")))
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "README.md"), "# Test"))
        const entries = yield* (yield* FileSystem.Service).list()
        expect(entries.map((entry) => ({ path: entry.path, type: entry.type }))).toEqual([
          { path: RelativePath.make("src" + path.sep), type: "directory" },
          { path: RelativePath.make("README.md"), type: "file" },
        ])
      }).pipe(provide(directory)),
    ),
  )

  it.live("in the home folder, find walks on demand and stops at the depth bound", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const deep = path.join(directory, "a", "b", "c", "d", "e")
        yield* Effect.promise(() => fs.mkdir(deep, { recursive: true }))
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "a", "shallow-needle.txt"), ""))
        yield* Effect.promise(() => fs.writeFile(path.join(deep, "deep-needle.txt"), ""))
        const previous = process.env.OPENCODE_TEST_HOME
        process.env.OPENCODE_TEST_HOME = directory
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previous === undefined) delete process.env.OPENCODE_TEST_HOME
            else process.env.OPENCODE_TEST_HOME = previous
          }),
        )
        const found = yield* Effect.gen(function* () {
          return yield* (yield* FileSystem.Service).find({ query: "needle", type: "file" })
        }).pipe(provide(directory))
        expect(found.map((entry) => entry.path)).toEqual([RelativePath.make(path.join("a", "shallow-needle.txt"))])
      }),
    ),
  )

  it.live("in the home folder, find skips hidden, dependency, download and app-data folders", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const skipped = [
          ".cache/pip",
          ".local/share/app",
          ".var/app",
          "node_modules/pkg",
          "Library/Caches",
          "Downloads",
          "snap/core",
          "AppData/Local",
          "dev/app/node_modules/pkg",
        ]
        const kept = ["dev/app", "dev/app/Library", "notes"]
        for (const dir of [...skipped, ...kept])
          yield* Effect.promise(() => fs.mkdir(path.join(directory, dir), { recursive: true }))
        for (const dir of skipped)
          yield* Effect.promise(() => fs.writeFile(path.join(directory, dir, "junk-needle.txt"), ""))
        for (const dir of kept)
          yield* Effect.promise(() => fs.writeFile(path.join(directory, dir, "work-needle.txt"), ""))
        const previous = process.env.OPENCODE_TEST_HOME
        process.env.OPENCODE_TEST_HOME = directory
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previous === undefined) delete process.env.OPENCODE_TEST_HOME
            else process.env.OPENCODE_TEST_HOME = previous
          }),
        )
        const found = yield* Effect.gen(function* () {
          return yield* (yield* FileSystem.Service).find({ query: "needle", type: "file", limit: 50 })
        }).pipe(provide(directory))
        expect(found.map((entry) => String(entry.path)).sort()).toEqual(
          kept.map((dir) => path.join(dir, "work-needle.txt")).sort(),
        )
      }),
    ),
  )

  it.live("a home reached through a symlink is still treated as home", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const real = path.join(directory, "real-home")
        const link = path.join(directory, "home-link")
        const deep = path.join(real, "a", "b", "c", "d", "e")
        yield* Effect.promise(() => fs.mkdir(deep, { recursive: true }))
        yield* Effect.promise(() => fs.symlink(real, link))
        yield* Effect.promise(() => fs.writeFile(path.join(real, "a", "shallow-needle.txt"), ""))
        yield* Effect.promise(() => fs.writeFile(path.join(deep, "deep-needle.txt"), ""))
        const previous = process.env.OPENCODE_TEST_HOME
        process.env.OPENCODE_TEST_HOME = link
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previous === undefined) delete process.env.OPENCODE_TEST_HOME
            else process.env.OPENCODE_TEST_HOME = previous
          }),
        )
        const found = yield* Effect.gen(function* () {
          return yield* (yield* FileSystem.Service).find({ query: "needle", type: "file" })
        }).pipe(provide(real))
        expect(found.map((entry) => entry.path)).toEqual([RelativePath.make(path.join("a", "shallow-needle.txt"))])
      }),
    ),
  )

  it.live("rejects lexical escapes", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const result = yield* (yield* FileSystem.Service)
          .read({ path: RelativePath.make("../outside.txt") })
          .pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
      }).pipe(provide(directory)),
    ),
  )
})
