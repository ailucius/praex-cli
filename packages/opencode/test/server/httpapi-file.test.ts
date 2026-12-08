import { afterEach, describe, expect, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Cause, Context, Effect, Exit, FileSystem, Layer } from "effect"
import * as PlatformError from "effect/PlatformError"
import { HttpServerResponse } from "effect/unstable/http"
import fs from "node:fs/promises"
import path from "path"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { FileNotFoundError } from "../../src/server/routes/instance/httpapi/errors"
import { FilePaths } from "../../src/server/routes/instance/httpapi/groups/file"
import { listFailure } from "../../src/server/routes/instance/httpapi/handlers/file"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

const context = Context.empty() as Context.Context<unknown>

function request(route: string, directory: string, query?: Record<string, string>) {
  const url = new URL(`http://localhost${route}`)
  for (const [key, value] of Object.entries(query ?? {})) {
    url.searchParams.set(key, value)
  }
  return HttpApiApp.webHandler().handler(
    new Request(url, {
      headers: {
        "x-opencode-directory": directory,
      },
    }),
    context,
  )
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("file HttpApi", () => {
  test("serves read endpoints", async () => {
    await using tmp = await tmpdir({ git: true })
    await Bun.write(path.join(tmp.path, "hello.txt"), "hello")

    const [list, content, status] = await Promise.all([
      request(FilePaths.list, tmp.path, { path: "." }),
      request(FilePaths.content, tmp.path, { path: "hello.txt" }),
      request(FilePaths.status, tmp.path),
    ])

    expect(list.status).toBe(200)
    expect(await list.json()).toContainEqual(
      expect.objectContaining({ name: "hello.txt", path: "hello.txt", type: "file" }),
    )

    expect(content.status).toBe(200)
    expect(await content.json()).toMatchObject({ type: "text", content: "hello" })

    expect(status.status).toBe(200)
    expect(await status.json()).toEqual([])
  })

  test("serves search endpoints", async () => {
    await using tmp = await tmpdir({ git: true })
    await Bun.write(path.join(tmp.path, "hello.txt"), "needle")

    const [text, files, symbols] = await Promise.all([
      request(FilePaths.findText, tmp.path, { pattern: "needle" }),
      request(FilePaths.findFile, tmp.path, { query: "hello", type: "file" }),
      request(FilePaths.findSymbol, tmp.path, { query: "hello" }),
    ])

    expect(text.status).toBe(200)
    expect(await text.json()).toContainEqual(expect.objectContaining({ line_number: 1 }))

    expect(files.status).toBe(200)
    expect(await files.json()).toContain("hello.txt")

    expect(symbols.status).toBe(200)
    expect(await symbols.json()).toEqual([])
  })

  test("list on a file path answers 400 Not a directory", async () => {
    await using tmp = await tmpdir({ git: true })
    await Bun.write(path.join(tmp.path, "a.txt"), "a")

    const response = await request(FilePaths.list, tmp.path, { path: "a.txt" })
    const text = await response.text()

    expect(response.status).toBe(400)
    expect(JSON.parse(text)).toEqual({ name: "BadRequest", data: { message: "Not a directory: a.txt", kind: "Query" } })
    expect(text).not.toContain(tmp.path)
  })

  // A listing fails after the checks passed when the path changes in between. A real race cannot be timed
  // in a test, so call the re-check the handler runs on that failure with each changed path.
  test("list re-check after a failed listing", async () => {
    await using outside = await tmpdir()
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "deleted"))
        await Bun.write(path.join(dir, "now-a-file"), "")
        await fs.mkdir(path.join(dir, "inside"))
        await fs.symlink(outside.path, path.join(dir, "out"))
      },
    })
    await fs.rm(path.join(tmp.path, "deleted"), { recursive: true })
    const failure = new Error("listing failed")
    const recheck = async (requested: string) => {
      const exit = await Effect.runPromiseExit(
        listFailure(tmp.path, requested, Cause.die(failure)).pipe(Effect.provide(FSUtil.defaultLayer)),
      )
      if (Exit.isFailure(exit)) return { raised: Cause.squash(exit.cause) }
      const response = HttpServerResponse.toWeb(exit.value)
      return { status: response.status, body: await response.json() }
    }

    // Deleted in between: the 404 a missing path gets.
    const missing = await request(FilePaths.list, tmp.path, { path: "deleted" })
    expect(missing.status).toBe(404)
    const missingBody = await missing.json()
    const { raised } = await recheck("deleted")
    expect(raised).toBeInstanceOf(FileNotFoundError)
    const { _tag, path: notFoundPath, message } = raised as FileNotFoundError
    expect({ _tag, path: notFoundPath, message }).toEqual(missingBody)

    // A symlink retargeted outside in between: the path-escape 400.
    expect(await recheck("out")).toEqual({
      status: 400,
      body: { name: "BadRequest", data: { message: "Path escapes the location", kind: "Query" } },
    })

    // Replaced by a file in between: the 400 a file path gets.
    expect(await recheck("now-a-file")).toEqual({
      status: 400,
      body: { name: "BadRequest", data: { message: "Not a directory: now-a-file", kind: "Query" } },
    })

    // Still a readable folder inside: no client mistake, so the failure is raised again as it was.
    expect((await recheck("inside")).raised).toBe(failure)
  })

  // A filesystem fault (EIO on a dropped mount, say) on a folder that exists is no client mistake: the listing's
  // failure is raised again, so it stays the logged 500 instead of a 400 "Not a directory".
  test("list re-check raises the failure again when stat fails for a reason other than not found", async () => {
    await using tmp = await tmpdir({ git: true, init: (dir) => fs.mkdir(path.join(dir, "inside")) })
    const failure = new Error("listing failed")
    // Stub stat on the platform filesystem the FSUtil layer is built on, so every FSUtil helper sees the fault.
    const faultyStat = FSUtil.layer.pipe(
      Layer.provide(
        Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const real = yield* FileSystem.FileSystem
            return FileSystem.FileSystem.of({
              ...real,
              stat: (target) =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: target,
                  }),
                ),
            })
          }),
        ).pipe(Layer.provide(NodeFileSystem.layer)),
      ),
    )

    const exit = await Effect.runPromiseExit(
      listFailure(tmp.path, "inside", Cause.die(failure)).pipe(Effect.provide(faultyStat)),
    )

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure)
  })
})
