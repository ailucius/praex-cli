import { afterEach, describe, expect, spyOn, test } from "bun:test"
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

// Runs a request and keeps what the server printed meanwhile, so a test can check what a 500 logged.
async function requestWithOutput(route: string, directory: string, query?: Record<string, string>) {
  const output: string[] = []
  const record = (...args: unknown[]) => {
    output.push(args.map((arg) => (typeof arg === "string" ? arg : Bun.inspect(arg))).join(" "))
  }
  const spies = [
    ...(["log", "info", "warn", "error", "debug"] as const).map((name) =>
      spyOn(console, name).mockImplementation(record),
    ),
    ...[process.stdout, process.stderr].map((stream) =>
      spyOn(stream, "write").mockImplementation((chunk: unknown) => {
        output.push(String(chunk))
        return true
      }),
    ),
  ]
  try {
    const response = await request(route, directory, query)
    return { status: response.status, text: await response.text(), output: output.join("\n") }
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
}

// FSUtil on the platform filesystem with some calls replaced, so every FSUtil helper sees the stub.
function stubbedFS(calls: Partial<FileSystem.FileSystem>) {
  return FSUtil.layer.pipe(
    Layer.provide(
      Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const real = yield* FileSystem.FileSystem
          return FileSystem.FileSystem.of({ ...real, ...calls })
        }),
      ).pipe(Layer.provide(NodeFileSystem.layer)),
    ),
  )
}

// A call that fails the way the Node filesystem reports a fault: EACCES is PermissionDenied, EIO is Unknown.
function fault(tag: PlatformError.SystemErrorTag, method: string) {
  return (target: string) =>
    Effect.fail(PlatformError.systemError({ _tag: tag, module: "FileSystem", method, pathOrDescriptor: target }))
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

  // Only a path that does not resolve (ENOENT, ENOTDIR) is missing. A fault in the existence check (EACCES on a
  // parent, EIO on a dropped mount) is no client mistake: the listing's failure is raised again, so it stays the
  // logged 500 instead of a 404.
  test("list re-check raises the failure again when the existence check faults", async () => {
    await using tmp = await tmpdir({ git: true, init: (dir) => fs.mkdir(path.join(dir, "inside")) })
    for (const tag of ["PermissionDenied", "Unknown"] as const) {
      const failure = new Error(`listing failed (${tag})`)
      const exit = await Effect.runPromiseExit(
        listFailure(tmp.path, "inside/sub", Cause.die(failure)).pipe(
          Effect.provide(stubbedFS({ exists: fault(tag, "access") })),
        ),
      )
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause), tag).toBe(failure)
    }
  })

  // A fault in the re-check itself must not take the listing's place: the response is the listing's 500, and the
  // cause the error middleware logs is the listing's, not the re-check's.
  test("list re-check raises the listing's failure when its own realPath fails", async () => {
    await using tmp = await tmpdir({ git: true, init: (dir) => fs.mkdir(path.join(dir, "inside")) })
    const failure = new Error("listing failed")
    const realPaths = {
      fails: fault("Unknown", "realPath"),
      dies: (target: string) => Effect.die(new Error(`FileSystem.realPath died (${target})`)),
    }
    for (const [how, realPath] of Object.entries(realPaths)) {
      const exit = await Effect.runPromiseExit(
        listFailure(tmp.path, "inside", Cause.die(failure)).pipe(Effect.provide(stubbedFS({ realPath }))),
      )
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause), how).toBe(failure)
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause), how).not.toContain("FileSystem.realPath")
    }
  })

  // Deleted between the existence check and the type check: the 404 a missing path gets.
  test("list re-check answers 404 when the path is gone by the type check", async () => {
    await using tmp = await tmpdir({ git: true, init: (dir) => fs.mkdir(path.join(dir, "inside")) })
    const exit = await Effect.runPromiseExit(
      listFailure(tmp.path, "inside", Cause.die(new Error("listing failed"))).pipe(
        Effect.provide(stubbedFS({ stat: fault("NotFound", "stat") })),
      ),
    )
    const raised = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
    expect(raised).toBeInstanceOf(FileNotFoundError)
    expect(raised instanceof FileNotFoundError && { path: raised.path, message: raised.message }).toEqual({
      path: "inside",
      message: "Path not found: inside",
    })
  })

  // The type check reads the path the check resolved, not the symlink again: a link retargeted outside between the
  // two must not show the type of what it points to now. The stub resolves the link to a folder inside while it
  // points to a file outside, as if it was swapped right after.
  test("list re-check takes the type of the path it resolved, not of the link again", async () => {
    await using outside = await tmpdir({ init: (dir) => Bun.write(path.join(dir, "secret.txt"), "secret") })
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "inside"))
        await fs.symlink(path.join(outside.path, "secret.txt"), path.join(dir, "swapped"))
      },
    })
    const link = path.join(tmp.path, "swapped")
    const failure = new Error("listing failed")
    const exit = await Effect.runPromiseExit(
      listFailure(tmp.path, "swapped", Cause.die(failure)).pipe(
        Effect.provide(
          stubbedFS({ realPath: (target) => Effect.succeed(target === link ? path.join(tmp.path, "inside") : target) }),
        ),
      ),
    )
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure)
  })

  // A folder the server may not read, or a path under a folder it may not search, is no client mistake whether or
  // not the path exists: the logged 500 of the listing's own failure, not the existence check's, and not a 404.
  ;(process.platform === "win32" || process.getuid?.() === 0 ? test.skip : test)(
    "list answers a logged 500 for a folder the server may not read, or a path under it",
    async () => {
      await using tmp = await tmpdir({
        git: true,
        init: async (dir) => {
          await fs.mkdir(path.join(dir, "locked", "inner"), { recursive: true })
          await fs.chmod(path.join(dir, "locked"), 0o000)
        },
        dispose: (dir) => fs.chmod(path.join(dir, "locked"), 0o755),
      })

      for (const requested of ["locked", "locked/inner", "locked/missing"]) {
        const { status, text, output } = await requestWithOutput(FilePaths.list, tmp.path, { path: requested })
        expect(status, requested).toBe(500)
        const body = JSON.parse(text)
        expect(body, requested).toMatchObject({ name: "UnknownError" })
        expect(output, requested).toContain(body.data.ref)
        expect(output, requested).toMatch(/EACCES|PermissionDenied/)
        expect(output, requested).not.toContain("FileSystem.access")
      }
    },
  )

  test("list on a path through a file answers 404, like a missing path", async () => {
    await using tmp = await tmpdir({ git: true, init: (dir) => Bun.write(path.join(dir, "a", "b.txt"), "b") })

    for (const requested of ["a/b.txt/sub", "a/missing"]) {
      const response = await request(FilePaths.list, tmp.path, { path: requested })
      expect(response.status, requested).toBe(404)
      expect(await response.json(), requested).toMatchObject({
        path: requested,
        message: `Path not found: ${requested}`,
      })
    }
  })

  // A NUL byte or a name too long names no folder, like a missing one: the 404, with nothing logged.
  test("list answers 404 for a path with a NUL byte or a name too long", async () => {
    await using tmp = await tmpdir({ git: true })

    for (const requested of ["a\u0000b", "x".repeat(300)]) {
      const { status, text, output } = await requestWithOutput(FilePaths.list, tmp.path, { path: requested })
      expect(status, requested).toBe(404)
      expect(JSON.parse(text), requested).toMatchObject({ path: requested, message: `Path not found: ${requested}` })
      expect(output, requested).not.toMatch(/\bERROR\b/)
    }
  })

  // A path that leads outside the location answers one 400 whether or not its target exists (live, dangling,
  // chained, or a relative link climbing out with ..), so the answer tells nothing about paths outside. A dangling
  // symlink whose target stays inside is a missing path. A symlink loop is a broken tree on the server, like EIO:
  // the logged 500, as on /api.
  test("list answers one 400 for a path that leads outside, whether or not its target exists", async () => {
    await using outside = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "secret.txt"), "secret")
        await fs.mkdir(path.join(dir, "folder"))
      },
    })
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await fs.symlink(path.join(outside.path, "secret.txt"), path.join(dir, "secret-link"))
        await fs.symlink(path.join(outside.path, "missing.txt"), path.join(dir, "dangling-link"))
        await fs.symlink("dangling-link", path.join(dir, "chain-link"))
        await fs.symlink(path.relative(dir, path.join(outside.path, "missing.txt")), path.join(dir, "relative-link"))
        await fs.symlink(outside.path, path.join(dir, "out"))
        await fs.symlink("missing-inside", path.join(dir, "dangling-inside"))
        await fs.symlink("self", path.join(dir, "self"))
      },
    })

    const answers = await Promise.all(
      ["secret-link", "dangling-link", "chain-link", "relative-link", "out/folder", "out/missing"].map(
        async (requested) => {
          const response = await request(FilePaths.list, tmp.path, { path: requested })
          return { requested, status: response.status, text: await response.text() }
        },
      ),
    )
    expect(JSON.parse(answers[0].text)).toEqual({
      name: "BadRequest",
      data: { message: "Path escapes the location", kind: "Query" },
    })
    for (const answer of answers) {
      expect(answer.status, answer.requested).toBe(400)
      expect(answer.text, answer.requested).toBe(answers[0].text)
      expect(answer.text, answer.requested).not.toContain(tmp.path)
      expect(answer.text, answer.requested).not.toContain(outside.path)
    }

    const inside = await request(FilePaths.list, tmp.path, { path: "dangling-inside" })
    expect(inside.status).toBe(404)
    expect(await inside.json()).toMatchObject({ path: "dangling-inside", message: "Path not found: dangling-inside" })

    const loop = await requestWithOutput(FilePaths.list, tmp.path, { path: "self" })
    expect(loop.status).toBe(500)
    expect(loop.output).toContain(JSON.parse(loop.text).data.ref)
  })

  // A folder is no file: the documented 400 that names the path as sent, not a logged 500.
  test("content on a folder answers 400 Not a file", async () => {
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await Bun.write(path.join(dir, "folder", "inner.txt"), "inner")
        await fs.symlink(path.join(dir, "folder"), path.join(dir, "inside-link"))
      },
    })

    for (const requested of ["folder", "inside-link", "."]) {
      const { status, text, output } = await requestWithOutput(FilePaths.content, tmp.path, { path: requested })
      expect(status, requested).toBe(400)
      expect(JSON.parse(text), requested).toEqual({
        name: "BadRequest",
        data: { message: `Not a file: ${requested}`, kind: "Query" },
      })
      expect(text, requested).not.toContain(tmp.path)
      expect(output, requested).not.toMatch(/\bERROR\b/)
    }
  })

  // As on GET /file, a path that leads outside answers one 400 whether or not its target exists, so the answer
  // tells nothing about paths outside. A file that is missing inside still reads as empty text, as this route always
  // answered: a dangling symlink that stays inside, a path through a file, a NUL byte and a name too long included.
  // A symlink loop is a broken tree on the server: the logged 500, as on GET /file.
  test("content answers one 400 for a path that leads outside, and empty text for a missing file inside", async () => {
    await using outside = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "secret.txt"), "secret")
        await fs.mkdir(path.join(dir, "folder"))
      },
    })
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await Bun.write(path.join(dir, "hello.txt"), "hello")
        await fs.symlink(path.join(outside.path, "secret.txt"), path.join(dir, "secret-link"))
        await fs.symlink(path.join(outside.path, "missing.txt"), path.join(dir, "dangling-link"))
        await fs.symlink("dangling-link", path.join(dir, "chain-link"))
        await fs.symlink(path.relative(dir, path.join(outside.path, "missing.txt")), path.join(dir, "relative-link"))
        await fs.symlink(outside.path, path.join(dir, "out"))
        await fs.symlink("missing-inside", path.join(dir, "dangling-inside"))
        await fs.symlink("self", path.join(dir, "self"))
      },
    })
    const sibling = path.relative(tmp.path, outside.path)

    const answers = await Promise.all(
      [
        "secret-link",
        "dangling-link",
        "chain-link",
        "relative-link",
        "out",
        "out/secret.txt",
        "out/missing.txt",
        "out/folder",
        path.join(sibling, "secret.txt"),
        path.join(sibling, "missing.txt"),
      ].map(async (requested) => {
        const response = await request(FilePaths.content, tmp.path, { path: requested })
        return { requested, status: response.status, text: await response.text() }
      }),
    )
    expect(JSON.parse(answers[0].text)).toEqual({
      name: "BadRequest",
      data: { message: "Path escapes the location", kind: "Query" },
    })
    for (const answer of answers) {
      expect(answer.status, answer.requested).toBe(400)
      expect(answer.text, answer.requested).toBe(answers[0].text)
      expect(answer.text, answer.requested).not.toContain(tmp.path)
      expect(answer.text, answer.requested).not.toContain(outside.path)
    }

    for (const requested of [
      "missing.txt",
      "no/such/file.txt",
      "dangling-inside",
      "hello.txt/x",
      "a\u0000b",
      "x".repeat(300),
    ]) {
      const { status, text, output } = await requestWithOutput(FilePaths.content, tmp.path, { path: requested })
      expect(status, requested).toBe(200)
      expect(JSON.parse(text), requested).toEqual({ type: "text", content: "" })
      expect(output, requested).not.toMatch(/\bERROR\b/)
    }

    const loop = await requestWithOutput(FilePaths.content, tmp.path, { path: "self" })
    expect(loop.status).toBe(500)
    expect(loop.output).toContain(JSON.parse(loop.text).data.ref)
  })

  // A fault is no client mistake. A file the server may not read, or one in a folder it may not search, is the
  // logged 500, as on GET /file; it does not read as a missing file.
  ;(process.platform === "win32" || process.getuid?.() === 0 ? test.skip : test)(
    "content keeps a logged 500 for a file the server may not read",
    async () => {
      await using tmp = await tmpdir({
        git: true,
        init: async (dir) => {
          await Bun.write(path.join(dir, "locked.txt"), "locked")
          await fs.chmod(path.join(dir, "locked.txt"), 0o000)
          await Bun.write(path.join(dir, "locked", "inner.txt"), "inner")
          await fs.chmod(path.join(dir, "locked"), 0o000)
        },
        dispose: (dir) => fs.chmod(path.join(dir, "locked"), 0o755),
      })

      for (const requested of ["locked.txt", "locked/inner.txt"]) {
        const { status, text, output } = await requestWithOutput(FilePaths.content, tmp.path, { path: requested })
        expect(status, requested).toBe(500)
        const body = JSON.parse(text)
        expect(body, requested).toMatchObject({ name: "UnknownError" })
        expect(output, requested).toContain(body.data.ref)
        expect(output, requested).toMatch(/EACCES|PermissionDenied/)
      }
    },
  )

  // A path that has already left the location is the escape 400 even when a fault follows outside (a folder the
  // server may not search, a symlink loop): a logged 500 there would tell that something exists out there. So is a
  // symlink loop that passes outside, wherever the walk gives up on it, and a path that names something missing
  // outside, or climbs out of something there that is no folder, whatever its text says after. Only a searchable
  // folder outside is followed back in, as the system follows it: a missing file there keeps each route's missing
  // answer, as does a link that climbs out of the location itself with .. and back. A loop that never leaves stays
  // the logged 500, even when its link names the location by an absolute path or climbs out with .. and back.
  test("an outside path that hits a fault outside answers the escape 400 on /file/content and /file", async () => {
    await using outside = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "secret.txt"), "secret")
        await Bun.write(path.join(dir, "locked", "x.txt"), "x")
        await fs.chmod(path.join(dir, "locked"), 0o000)
        await fs.symlink("loop", path.join(dir, "loop"))
        await fs.mkdir(path.join(dir, "open"))
      },
      dispose: (dir) => fs.chmod(path.join(dir, "locked"), 0o755),
    })
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await Bun.write(path.join(dir, "hello.txt"), "hello")
        await fs.symlink(outside.path, path.join(dir, "out"))
        await fs.symlink(path.join(outside.path, "locked", "x.txt"), path.join(dir, "locked-link.txt"))
        await fs.symlink(path.join(outside.path, "loop"), path.join(dir, "loop-link"))
        await fs.symlink(path.join("..", path.basename(dir), "missing.txt"), path.join(dir, "back"))
        // Faults outside on locked-link.txt, then climbs back as text: the fault outside decides.
        const climb = ["locked-link.txt", "..", "..", path.basename(dir), "missing.txt"].join(path.sep)
        await fs.symlink(climb, path.join(dir, "climb-link"))
        // Out of an outside name by .. and back in to missing.txt (and hello.txt, the "2" links): a folder the server
        // may not search (LA), nothing (LB), a searchable folder (LO), a loop (LL), a file (LF). SB climbs out of the
        // location into a missing sibling and back.
        const up = (name: string, end: string) => ["out", name, "..", "..", path.basename(dir), end].join(path.sep)
        for (const [link, name] of [
          ["LA", "locked"],
          ["LB", "absent"],
          ["LO", "open"],
          ["LL", "loop"],
          ["LF", "secret.txt"],
        ]) {
          await fs.symlink(up(name, "missing.txt"), path.join(dir, link))
          await fs.symlink(up(name, "hello.txt"), path.join(dir, `${link}2`))
        }
        await fs.symlink(["..", "ghost", "..", path.basename(dir), "missing.txt"].join(path.sep), path.join(dir, "SB"))
        // Loops that pass outside: two links (a, b), and three (c1, c2, c3) with two of them inside.
        await fs.symlink(path.join(outside.path, "b"), path.join(dir, "a"))
        await fs.symlink(path.join(outside.path, "c2"), path.join(dir, "c1"))
        await fs.symlink("c1", path.join(dir, "c3"))
        // Loops that never leave; out/back-in/self reaches `self` through a folder outside.
        await fs.symlink("self", path.join(dir, "self"))
        await fs.symlink(path.join(dir, "abs-self"), path.join(dir, "abs-self"))
        await fs.symlink(path.join("..", path.basename(dir), "climb-self"), path.join(dir, "climb-self"))
      },
    })
    await fs.symlink(tmp.path, path.join(outside.path, "back-in"))
    await fs.symlink(path.join(tmp.path, "a"), path.join(outside.path, "b"))
    await fs.symlink(path.join(tmp.path, "c3"), path.join(outside.path, "c2"))
    // Mode 000 stops neither root nor Windows, so the permission shapes run only where mode 000 holds.
    const permissionsHold = process.platform !== "win32" && process.getuid?.() !== 0
    const shapes = [
      "out/secret.txt",
      "out/missing.txt",
      "out/locked",
      ...(permissionsHold
        ? ["out/locked/x.txt", "out/locked/missing.txt", "locked-link.txt", "climb-link", "LA", "LA2"]
        : []),
      "out/loop",
      "loop-link",
      "LB",
      "LB2",
      "LL",
      "LL2",
      "LF",
      "LF2",
      "SB",
      "a",
      "out/b",
      "c1",
      "c3",
      "out/c2",
      "out/back-in/self",
    ]

    for (const route of [FilePaths.content, FilePaths.list]) {
      const escape = await requestWithOutput(route, tmp.path, { path: "out/secret.txt" })
      expect(JSON.parse(escape.text), route).toEqual({
        name: "BadRequest",
        data: { message: "Path escapes the location", kind: "Query" },
      })
      for (const requested of shapes) {
        const { status, text, output } = await requestWithOutput(route, tmp.path, { path: requested })
        expect(status, `${route} ${requested}`).toBe(400)
        expect(text, `${route} ${requested}`).toBe(escape.text)
        expect(text, `${route} ${requested}`).not.toContain(outside.path)
        expect(output, `${route} ${requested}`).not.toContain("ERROR (#")
      }
      for (const requested of ["abs-self", "climb-self"]) {
        const loop = await requestWithOutput(route, tmp.path, { path: requested })
        expect(loop.status, `${route} ${requested}`).toBe(500)
        expect(loop.output, `${route} ${requested}`).toContain(JSON.parse(loop.text).data.ref)
      }
    }

    for (const requested of ["back", "out/back-in/missing.txt", "LO"]) {
      const content = await requestWithOutput(FilePaths.content, tmp.path, { path: requested })
      expect(content.status, requested).toBe(200)
      expect(JSON.parse(content.text), requested).toEqual({ type: "text", content: "" })
      expect(content.output, requested).not.toContain("ERROR (#")
      const list = await requestWithOutput(FilePaths.list, tmp.path, { path: requested })
      expect(list.status, requested).toBe(404)
      expect(JSON.parse(list.text), requested).toMatchObject({
        path: requested,
        message: `Path not found: ${requested}`,
      })
      expect(list.output, requested).not.toContain("ERROR (#")
    }

    // Through a searchable folder outside and back in, an existing file inside reads as it is.
    const content = await requestWithOutput(FilePaths.content, tmp.path, { path: "LO2" })
    expect(content.status).toBe(200)
    expect(JSON.parse(content.text)).toEqual({ type: "text", content: "hello" })
    const list = await requestWithOutput(FilePaths.list, tmp.path, { path: "LO2" })
    expect(list.status).toBe(400)
    expect(JSON.parse(list.text)).toEqual({
      name: "BadRequest",
      data: { message: "Not a directory: LO2", kind: "Query" },
    })
  })
})
