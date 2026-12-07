import { describe, expect, test } from "bun:test"
import type { FileNode, OpencodeClient } from "@opencode-ai/sdk/v2/client"
import { listDirectory } from "./list"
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

function client(answer: (path: string) => FileNode[] | Error) {
  const list = async ({ path }: { path: string }) => {
    const result = answer(path)
    if (result instanceof Error) throw result
    return { data: result }
  }
  return { file: { list } } as unknown as OpencodeClient
}

function tree(sdk: OpencodeClient, errors: string[]) {
  return createFileTreeStore({
    scope: () => "/repo",
    normalizeDir: (input) => input,
    list: (dir) => listDirectory(sdk, dir),
    onError: (message) => errors.push(message),
  })
}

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

  test("any other failure still reaches the error toast", async () => {
    const failures = [
      // the workspace middleware's 404 is not a missing folder
      failure(404, { name: "NotFoundError", data: { message: "Workspace not found: wrk_x" } }),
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
