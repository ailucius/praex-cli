import { describe, expect, test } from "bun:test"
import * as i18n from "@solid-primitives/i18n"
import type { FileNode, OpencodeClient } from "@opencode-ai/sdk/v2/client"
import { dict as en } from "@/i18n/en"
import { listDirectory, listErrorToast, ProjectFolderMissingError } from "./list"
import { createPathHelpers } from "./path"
import { createFileTreeStore } from "./tree-store"

function node(path: string, type: FileNode["type"]): FileNode {
  return { name: path.split("/").pop() ?? path, path, absolute: `/repo/${path}`, type, ignored: false }
}

// What the app's client (throwOnError) throws for an error answer: an Error with { status, body } as its
// cause (sdk error-interceptor.ts). The opencode server tests pin this shape for GET /file against the
// real server; a fake client is used here because other app tests replace the SDK client module.
function failure(status: number, body: unknown) {
  return new Error("request failed", { cause: { status, body } })
}

// The GET /file answer for a path that does not exist.
function missing(path: string) {
  return failure(404, { _tag: "FileNotFoundError", path, message: `Path not found: ${path}` })
}

function client(answer: (path: string) => FileNode[] | Error) {
  const list = async ({ path }: { path: string }) => {
    const result = answer(path)
    if (result instanceof Error) throw result
    return { data: result }
  }
  return { file: { list } } as unknown as OpencodeClient
}

// A client whose answers for one folder wait until the test settles them, to hold a listing in flight.
function held(ready: FileNode[]) {
  const waiting: Array<(answer: FileNode[] | Error) => void> = []
  const list = ({ path }: { path: string }) => {
    if (path === "") return Promise.resolve({ data: ready })
    return new Promise<{ data: FileNode[] }>((resolve, reject) => {
      waiting.push((answer) => (answer instanceof Error ? reject(answer) : resolve({ data: answer })))
    })
  }
  return {
    sdk: { file: { list } } as unknown as OpencodeClient,
    pending: () => waiting.length,
    settle: (answer: FileNode[] | Error) => waiting.splice(0).forEach((done) => done(answer)),
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function tree(sdk: OpencodeClient, errors: string[], seen: Error[] = []) {
  return createFileTreeStore({
    scope: () => "/repo",
    normalizeDir: (input) => input,
    list: (dir) => listDirectory(sdk, dir),
    onError: (error) => {
      seen.push(error)
      errors.push(error.message)
    },
  })
}

// The English strings as the app resolves them (language.tsx: translator over the flat dictionary).
const t = i18n.translator(() => en, i18n.resolveTemplate) as (
  key: keyof typeof en,
  params?: Record<string, string>,
) => string

describe("file tree listing", () => {
  test("a folder deleted while open lists as empty, with no error toast", async () => {
    let gone = false
    const sdk = client((dir) => {
      if (dir === "") return [node("src", "directory")]
      if (gone) return failure(404, { _tag: "FileNotFoundError", path: dir, message: `Path not found: ${dir}` })
      return [node("src/lib", "directory"), node("src/a.ts", "file")]
    })
    const errors: string[] = []
    const files = tree(sdk, errors)

    await files.listDir("")
    await files.listDir("src")
    expect(files.children("src").map((item) => item.path)).toEqual(["src/lib", "src/a.ts"])

    gone = true
    await files.listDir("src", { force: true })

    expect(errors).toEqual([])
    expect(files.dirState("src")).toMatchObject({ loaded: true, loading: false })
    expect(files.dirState("src")?.error).toBeUndefined()
    expect(files.children("src")).toEqual([])
    expect(files.node("src/a.ts")).toBeUndefined()
    expect(files.node("src/lib")).toBeUndefined()
  })

  test("missing subfolder lists empty", async () => {
    for (const dir of ["src", "src/lib", ".github"]) {
      const sdk = client(() => missing(dir))
      expect(await listDirectory(sdk, dir)).toEqual([])
    }
  })

  test("missing root rethrows as a missing project folder", async () => {
    for (const root of ["", ".", "/"]) {
      const error = missing(root)
      const sdk = client(() => error)
      const thrown = await listDirectory(sdk, root).catch((e: unknown) => e)
      expect(thrown).toBeInstanceOf(ProjectFolderMissingError)
      expect((thrown as Error).cause).toBe(error)
      // The server's message, so a repeat of the same missing root is not news to the toast dedupe.
      expect((thrown as Error).message).toBe(error.message)
    }

    // Through the tree as the app wires it (real normalizeDir): the project folder deleted while open
    // shows the error toast.
    let gone = false
    const error = missing("")
    const sdk = client((dir) => (gone ? error : dir === "" ? [node("src", "directory")] : []))
    const errors: string[] = []
    const seen: Error[] = []
    const files = createFileTreeStore({
      scope: () => "/repo",
      normalizeDir: createPathHelpers(() => "/repo").normalizeDir,
      list: (dir) => listDirectory(sdk, dir),
      onError: (error) => {
        seen.push(error)
        errors.push(error.message)
      },
    })

    await files.listDir("")
    expect(files.children("").map((item) => item.path)).toEqual(["src"])

    gone = true
    await files.listDir("", { force: true })

    expect(errors).toEqual([error.message])
    expect(seen[0]).toBeInstanceOf(ProjectFolderMissingError)
    expect(files.dirState("")?.error).toBe(error.message)
  })

  // Only the project root is a missing project. A subfolder deleted while open lists as empty, never as a
  // missing project and never with a toast.
  test("a deleted subfolder is not a missing project", async () => {
    for (const dir of ["src", "src/lib", ".github"]) {
      const errors: string[] = []
      const files = tree(
        client((path) => (path === "" ? [node("src", "directory")] : missing(path))),
        errors,
      )
      await files.listDir("")
      await files.listDir(dir)
      await files.listDir(dir, { force: true })
      files.collapseDir(dir)
      files.expandDir(dir)
      await tick()

      expect(errors).toEqual([])
      expect(files.dirState(dir)).toMatchObject({ loaded: true, loading: false })
      expect(files.children(dir)).toEqual([])
    }
  })

  test("the toast names a missing project folder", () => {
    const toast = listErrorToast(new ProjectFolderMissingError(missing("")), "/home/dev/shop", t)
    expect(toast).toEqual({
      variant: "error",
      title: "Project folder not found",
      description: "/home/dev/shop was moved or deleted.",
    })
  })

  test("any other listing failure keeps the generic toast with the server's message", () => {
    const failures = [
      failure(404, { name: "NotFoundError", data: { message: "Workspace not found: wrk_x" } }),
      failure(500, { name: "UnknownError", data: { message: "EACCES: permission denied" } }),
      new Error("network error (no response)"),
    ]
    for (const error of failures) {
      expect(listErrorToast(error, "/home/dev/shop", t)).toEqual({
        variant: "error",
        title: "Failed to list files",
        description: error.message,
      })
    }
  })

  // The watcher refreshes the root on every top-level unlink, so deleting the project folder lists the
  // missing root many times, one after another.
  test("a missing root shows one toast while it stays missing", async () => {
    let answer: FileNode[] | Error = [node("src", "directory")]
    const errors: string[] = []
    const seen: Error[] = []
    const files = tree(
      client(() => answer),
      errors,
      seen,
    )
    await files.listDir("")

    const gone = missing("")
    answer = gone
    await files.listDir("", { force: true })
    await files.listDir("", { force: true })
    await files.listDir("", { force: true })

    expect(errors).toEqual([gone.message])
    expect(seen[0]).toBeInstanceOf(ProjectFolderMissingError)
    expect(files.dirState("")?.error).toBe(gone.message)

    // a failure with a different message is news
    const offline = new Error("network error (no response)")
    answer = offline
    await files.listDir("", { force: true })
    expect(errors).toEqual([gone.message, offline.message])
    expect(seen[1]).toBe(offline)

    // and so is the root going missing again after it
    answer = gone
    await files.listDir("", { force: true })
    await files.listDir("", { force: true })
    expect(errors).toEqual([gone.message, offline.message, gone.message])
    expect(seen[2]).toBeInstanceOf(ProjectFolderMissingError)
  })

  test("a success in between re-arms the toast", async () => {
    const gone = missing("")
    let answer: FileNode[] | Error = gone
    const errors: string[] = []
    const files = tree(
      client(() => answer),
      errors,
    )

    await files.listDir("", { force: true })
    answer = [node("src", "directory")]
    await files.listDir("", { force: true })
    expect(files.dirState("")?.error).toBeUndefined()
    answer = gone
    await files.listDir("", { force: true })

    expect(errors).toEqual([gone.message, gone.message])
  })

  // Only the watcher's forced refreshes are deduped. A listing the user starts always answers, so a folder
  // that cannot be listed does not look empty the second time it is opened.
  test("a folder that fails to list toasts again each time the user expands it", async () => {
    const denied = failure(500, { name: "UnknownError", data: { message: "EACCES: permission denied" } })
    const errors: string[] = []
    const files = tree(
      client((dir) => (dir === "" ? [node("data", "directory")] : denied)),
      errors,
    )
    await files.listDir("")
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

    files.expandDir("data")
    await settle()
    files.collapseDir("data")
    files.expandDir("data")
    await settle()

    expect(errors).toEqual([denied.message, denied.message])
    expect(files.dirState("data")?.error).toBe(denied.message)
  })

  // The watcher's forced refresh of a folder can be in flight when the user opens it. The user's listing
  // joins it rather than starting a second request, and must not inherit the refresh's silence.
  test("a user listing that joins a forced refresh still reports its failure once", async () => {
    const denied = failure(500, { name: "UnknownError", data: { message: "EACCES: permission denied" } })
    const server = held([node("data", "directory")])
    const errors: string[] = []
    const files = tree(server.sdk, errors)
    await files.listDir("")

    // The user opens the folder: it fails and toasts.
    files.expandDir("data")
    server.settle(denied)
    await tick()
    expect(errors).toEqual([denied.message])
    files.collapseDir("data")

    // A forced refresh alone that fails the same way stays quiet.
    const quiet = files.listDir("data", { force: true })
    server.settle(denied)
    await quiet
    expect(errors).toEqual([denied.message])

    // The user opens the folder while a forced refresh is in flight: one request, one toast.
    const refresh = files.listDir("data", { force: true })
    files.expandDir("data")
    expect(server.pending()).toBe(1)
    server.settle(denied)
    await refresh
    await tick()
    expect(errors).toEqual([denied.message, denied.message])

    // A forced refresh that joins the user's listing does not silence it either.
    files.collapseDir("data")
    files.expandDir("data")
    const joined = files.listDir("data", { force: true })
    expect(server.pending()).toBe(1)
    server.settle(denied)
    await joined
    expect(errors).toEqual([denied.message, denied.message, denied.message])
    expect(files.dirState("data")).toMatchObject({ loading: false, error: denied.message })
  })

  test("any other failure still reaches the error toast", async () => {
    const failures = [
      // the workspace middleware's 404 is not a missing folder
      failure(404, { name: "NotFoundError", data: { message: "Workspace not found: wrk_x" } }),
      // a path to a file
      failure(400, { name: "BadRequest", data: { message: "Not a directory: README.md" } }),
      failure(500, { name: "UnknownError", data: { message: "Unexpected server error" } }),
      new Error("network error (no response)"),
    ]
    for (const error of failures) {
      const errors: string[] = []
      const files = tree(
        client(() => error),
        errors,
      )

      await files.listDir("src")

      expect(errors).toEqual([error.message])
      expect(files.dirState("src")?.error).toBe(error.message)
    }
  })
})
