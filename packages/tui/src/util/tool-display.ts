export function webSearchProviderLabel(provider: unknown) {
  if (provider === "parallel") return "Parallel Web Search"
  if (provider === "exa") return "Exa Web Search"
  return "Web Search"
}

export function toolDisplayMetadata(state: unknown): Record<string, unknown> {
  if (!state || typeof state !== "object" || Array.isArray(state)) return {}
  if (!("status" in state) || state.status === "pending") return {}
  if (!("structured" in state) || !state.structured || typeof state.structured !== "object") return {}
  if (Array.isArray(state.structured)) return {}
  return state.structured as Record<string, unknown>
}

/** A call the user or a permission rule turned down: struck through on screen, not shown as a failure. */
export function toolDenied(error: string | undefined, metadata?: Record<string, unknown>): boolean {
  // The server marks calls a permission rule denied (the chat folder deny has no "specified a rule" text).
  if (metadata?.denied === true) return true
  if (!error) return false
  return (
    error.includes("QuestionRejectedError") ||
    error.includes("rejected permission") ||
    error.includes("specified a rule") ||
    error.includes("user dismissed")
  )
}

/**
 * One plain line for a tool call that failed, shown under its row so a failure is never silent.
 * The first sentence of the error, cut to fit; the full text opens on click.
 */
export function toolFailureLine(error: string | undefined, limit = 96): string | undefined {
  const first = error
    ?.split("\n")
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^(Error|AI_\w+Error|\w+Error): /, "")
  if (!first) return undefined
  // a long line is cut at its first sentence, then at the limit
  const sentence = first.length > limit ? (first.match(/^.*?[.!?](?=\s+\p{Lu})/u)?.[0] ?? first) : first
  const text = sentence.replace(/[.:]+$/, "")
  const room = limit - "Failed: ".length
  return `Failed: ${text.length > room ? text.slice(0, room - 1).trimEnd() + "…" : text}`
}
