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

// toolDenied lives in packages/ui, shared with the desktop's run receipt (4 Dec).
export { toolDenied, toolStopped } from "@opencode-ai/ui/util/tool-text"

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

// 15 Dec design: tool rows read in plain words, lower-case verb first ("fetched docs.python.org").
export function fetchedHost(url: string | undefined): string {
  if (!url) return "a page"
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

// The longest command a row title shows whole; a longer or multi-line one is cut and shown in full
// in the row's body.
const SHELL_TITLE_MAX = 72

// 18 Dec: a command that has not run yet (still being written, or waiting for approval) is one line:
// "run python3 - <<'EOF' …". It was printed whole above the approval prompt, which shows it too, so a
// 20-line script filled the screen twice.
export function shellPending(command: string | undefined, width: number): string {
  const text = command?.trim()
  if (!text) return "run a command"
  const lines = text.split("\n")
  const first = lines[0]!.trim()
  const more = lines.length > 1
  const room = Math.max(12, Math.floor(width)) - 4 - (more ? 2 : 0)
  const body = first.length > room ? first.slice(0, room - 1).trimEnd() + "…" : first
  return more && !body.endsWith("…") ? `run ${body} …` : `run ${body}`
}

// "ran pytest -q in packages/app". `repeat` says the title had to cut the command, so the body shows it.
export function shellRow(command: string | undefined, workdir: string | undefined): { title: string; repeat: boolean } {
  const where = workdir ? ` in ${workdir}` : ""
  const text = command?.trim()
  if (!text) return { title: `ran a command${where}`, repeat: false }
  const lines = text.split("\n")
  const first = lines[0]!.trim()
  if (lines.length > 1) return { title: `ran ${first.slice(0, SHELL_TITLE_MAX - 2)} …${where}`, repeat: true }
  if (first.length > SHELL_TITLE_MAX)
    return { title: `ran ${first.slice(0, SHELL_TITLE_MAX - 1).trimEnd()}…${where}`, repeat: true }
  return { title: `ran ${first}${where}`, repeat: false }
}

// 18 Dec: a memory row says what has happened, not what is about to. It read "remembered ..." while the
// prompt under it still asked "Save memory?".
export function memoryRow(
  action: string,
  name: string | undefined,
  state: { done: boolean; overwritten?: boolean },
): string {
  if (action === "remember") {
    if (!name) return state.done ? "saved a memory" : "save a memory"
    if (!state.done) return `remember "${name}"`
    return `${state.overwritten ? "updated" : "remembered"} "${name}"`
  }
  if (action === "forget") {
    if (!name) return state.done ? "forgot a memory" : "forget a memory"
    return `${state.done ? "forgot" : "forget"} memory "${name}"`
  }
  if (!name) return state.done ? "checked saved memories" : "check saved memories"
  return `${state.done ? "recalled" : "recall"} memory "${name}"`
}

// 18 Dec: every update of the plan printed the whole checklist again (three times in one short turn). Only
// the newest plan shows its checklist; the earlier ones are the one line "updated the plan".
export function latestPlanPart(
  parts: readonly { id: string; type: string; tool?: string }[],
): string | undefined {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!
    if (part.type === "tool" && part.tool === "todowrite") return part.id
  }
  return undefined
}

