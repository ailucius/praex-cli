import type { FileListErrors, FileNode, OpencodeClient } from "@opencode-ai/sdk/v2/client"

// The project root as the tree passes it. The only caller is the file tree store (context/file.tsx wires
// `list: (dir) => listDirectory(sdk().client, dir)`; tree-store.ts listDir calls it with normalizeDir(input)).
// Every screen lists the root as "" (FileTree path="", file.tree.list("") in session.tsx and
// dialog-select-file.tsx, the watcher's parent of a top-level file), and normalizeDir turns the project path,
// "/" and "./" into "" as well. "." and "/" are accepted in case a caller passes them as they are.
const ROOT = new Set(["", ".", "/"])

// The project folder itself is gone (moved or deleted while the app has it open). It keeps the server's
// message, so the tree's toast dedupe sees a repeat of the same missing root as the same failure.
export class ProjectFolderMissingError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause })
    this.name = "ProjectFolderMissingError"
  }
}

// GET /file answers 404 FileNotFoundError for a folder deleted while the tree has it open. List a subfolder as
// empty, so the tree drops its old children, instead of showing an error toast. The project root itself
// throws ProjectFolderMissingError, so the tree's toast names the missing project folder. Any other failure
// (a 404 for an unknown workspace, a 400 for a path to a file) still throws as it is.
export function listDirectory(client: OpencodeClient, dir: string): Promise<FileNode[]> {
  return client.file
    .list({ path: dir })
    .then((x) => x.data ?? [])
    .catch((error: unknown) => {
      if (!isMissingFolder(error)) throw error
      if (ROOT.has(dir)) throw new ProjectFolderMissingError(error)
      return []
    })
}

type ListErrorKey =
  | "toast.file.projectMissing.title"
  | "toast.file.projectMissing.description"
  | "toast.file.listFailed.title"

// The toast for a listing that failed: a missing project folder is named with its path, any other failure
// shows the server's message.
export function listErrorToast(
  error: Error,
  directory: string,
  t: (key: ListErrorKey, params?: Record<string, string>) => string,
) {
  if (error instanceof ProjectFolderMissingError) {
    return {
      variant: "error" as const,
      title: t("toast.file.projectMissing.title"),
      description: t("toast.file.projectMissing.description", { path: directory }),
    }
  }
  return {
    variant: "error" as const,
    title: t("toast.file.listFailed.title"),
    description: error.message,
  }
}

// The SDK wraps an error body into an Error with { status, body } as its cause (error-interceptor.ts).
function isMissingFolder(error: unknown): error is Error {
  if (!(error instanceof Error)) return false
  const cause = error.cause as { status?: number; body?: FileListErrors[404] } | undefined
  if (cause?.status !== 404) return false
  const body = cause.body
  return typeof body === "object" && body !== null && "_tag" in body && body._tag === "FileNotFoundError"
}
