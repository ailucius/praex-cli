import type { FileNode, OpencodeClient } from "@opencode-ai/sdk/v2/client"

// GET /file answers 404 FileNotFoundError for a folder deleted while the tree has it open. List it as
// empty, so the tree drops its old children, instead of showing an error toast. Any other failure
// (a 404 for an unknown workspace included) still throws.
export function listDirectory(client: OpencodeClient, dir: string): Promise<FileNode[]> {
  return client.file
    .list({ path: dir })
    .then((x) => x.data ?? [])
    .catch((error: unknown) => {
      if (isMissingFolder(error)) return []
      throw error
    })
}

// The SDK wraps an error body into an Error with { status, body } as its cause (error-interceptor.ts).
function isMissingFolder(error: unknown) {
  if (!(error instanceof Error)) return false
  const cause = error.cause as { status?: unknown; body?: { _tag?: unknown } } | undefined
  return cause?.status === 404 && cause.body?._tag === "FileNotFoundError"
}
