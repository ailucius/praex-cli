export const DOOM_LOOP_THRESHOLD = 3
export const DOOM_LOOP_MAX_PERIOD = 10
export const DOOM_LOOP_CHURN_WINDOW = 16
export const DOOM_LOOP_CHURN_REPEATS = 4
export const DOOM_LOOP_HISTORY_LIMIT = 32
export const DOOM_LOOP_BOOKKEEPING_CONSECUTIVE = 4
// Refusals with advice a model may ignore in a row before the next one ends the turn. A finished edit sets the count back.
export const DOOM_LOOP_WARNINGS = 3
// The same with edits in between, counted over the calls in sight (DOOM_LOOP_HISTORY_LIMIT messages): editing and
// looping in turns is a loop too.
export const DOOM_LOOP_WARNINGS_SEEN = 6
export const DOOM_LOOP_BOOKKEEPING_WINDOW_REPEATS = 6

const MUTATING_TOOLS = new Set(["edit", "write", "apply_patch"])
const BOOKKEEPING_TOOLS = new Set(["todowrite"])

export type DoomLoopEntry = {
  tool: string
  signature: string
}

export type DoomLoopMatch = {
  kind: "cycle" | "churn"
  period: number
  repeats: number
  window: number
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`
}

function normalizeInput(tool: string, input: unknown): unknown {
  // bash.description is a display label only; rephrasing it must not hide an identical command loop.
  if (tool === "bash" && input && typeof input === "object" && !Array.isArray(input)) {
    const { description: _ignored, ...rest } = input as Record<string, unknown>
    return rest
  }
  return input
}

export function toolCallSignature(tool: string, input: unknown): string {
  const normalized = normalizeInput(tool, input)
  try {
    return `${tool}:${stableStringify(normalized)}`
  } catch {
    return `${tool}:${String(normalized)}`
  }
}

/**
 * Detects repeating tool-call loops at the tail of a chronological call sequence
 * within the current user turn:
 * 1. Exact cycles (period 1..10):
 *    - period 1: 3 consecutive identical calls (A, A, A)
 *    - period 2: 3 consecutive identical pairs (A, B, A, B, A, B)
 *    - period 3..10: 2 consecutive identical cycles (e.g. A..H, A..H)
 * 2. No-progress probe churn:
 *    - 16 consecutive non-mutating calls (no edit/write/apply_patch) where the
 *      latest call has already occurred at least 4 times in that window.
 */
export function detectDoomLoop(entries: readonly DoomLoopEntry[]): DoomLoopMatch | undefined {
  const n = entries.length
  if (n === 0) return undefined

  for (let period = 1; period <= DOOM_LOOP_MAX_PERIOD; period++) {
    const repeats = period <= 2 ? DOOM_LOOP_THRESHOLD : 2
    const window = period * repeats
    if (n < window) continue
    const start = n - window
    let matched = true
    for (let i = 0; i < window - period; i++) {
      if (entries[start + i]?.signature !== entries[start + i + period]?.signature) {
        matched = false
        break
      }
    }
    if (matched) return { kind: "cycle", period, repeats, window }
  }

  // 3. Bookkeeping-only churn (e.g. spamming todowrite with slight rewordings and zero edits).
  const latestEntry = entries[n - 1]
  if (latestEntry && BOOKKEEPING_TOOLS.has(latestEntry.tool)) {
    let consecutive = 0
    for (let i = n - 1; i >= 0; i--) {
      if (entries[i]?.tool === latestEntry.tool) consecutive++
      else break
    }
    if (consecutive >= DOOM_LOOP_BOOKKEEPING_CONSECUTIVE) {
      return { kind: "churn", period: 0, repeats: consecutive, window: consecutive }
    }
  }

  if (n >= DOOM_LOOP_CHURN_WINDOW) {
    const win = entries.slice(-DOOM_LOOP_CHURN_WINDOW)
    const latest = win[win.length - 1]
    if (latest && win.every((e) => !MUTATING_TOOLS.has(e.tool))) {
      let count = 0
      let bookkeepingCount = 0
      for (const e of win) {
        if (e.signature === latest.signature) count++
        if (BOOKKEEPING_TOOLS.has(latest.tool) && e.tool === latest.tool) bookkeepingCount++
      }
      if (count >= DOOM_LOOP_CHURN_REPEATS) {
        return { kind: "churn", period: 0, repeats: count, window: DOOM_LOOP_CHURN_WINDOW }
      }
      if (bookkeepingCount >= DOOM_LOOP_BOOKKEEPING_WINDOW_REPEATS) {
        return { kind: "churn", period: 0, repeats: bookkeepingCount, window: DOOM_LOOP_CHURN_WINDOW }
      }
    }
  }

  return undefined
}

export type LoopCall = {
  tool: string
  input: unknown
  // Undefined while the call has no result (the latest one) and when it failed.
  output?: string
  // The guard already added its advice to this result.
  loop?: boolean
}

/**
 * Whether the next loop gets advice (true) or ends the turn (false), from the turn's calls in order. In 135 of
 * 280 recorded runs this guard ended, the model had gone back to editing after an earlier warning.
 */
export function keepsWarning(calls: readonly LoopCall[]): boolean {
  const edit = calls.findLastIndex((item) => MUTATING_TOOLS.has(item.tool) && item.output !== undefined && !item.loop)
  const warned = (items: readonly LoopCall[]) => items.filter((item) => item.loop).length
  return warned(calls.slice(edit + 1)) < DOOM_LOOP_WARNINGS && warned(calls) < DOOM_LOOP_WARNINGS_SEEN
}

export type LoopFacts = {
  runs: number
  calls: number
  // Whether the two latest finished runs gave the same output. Undefined with fewer than two.
  same: boolean | undefined
  // Calls after the last finished edit, the latest one included. Undefined when there is no edit in sight.
  sinceEdit: number | undefined
  // The calls go back to the start of the turn. Otherwise older ones, and older edits, are out of sight.
  whole: boolean
}

const LOOP_STOPPED = "Stopped a repeating tool-call loop."
// Fewer calls than this without an edit is ordinary checking and not worth a mention.
const LOOP_EDIT_GAP = 8

/** What the guard can say for certain about the latest call, from the turn's calls in order. */
export function loopFacts(calls: readonly LoopCall[], whole: boolean): LoopFacts {
  const latest = calls[calls.length - 1]
  const signature = latest && toolCallSignature(latest.tool, latest.input)
  const runs = calls.filter((item) => toolCallSignature(item.tool, item.input) === signature)
  const outputs = runs.flatMap((item) =>
    item.output === undefined ? [] : [item.loop ? item.output.split(`\n\n${LOOP_STOPPED}`)[0] : item.output],
  )
  const edit = calls.findLastIndex((item) => MUTATING_TOOLS.has(item.tool) && item.output !== undefined)
  return {
    runs: runs.length,
    calls: calls.length,
    same: outputs.length < 2 ? undefined : outputs.at(-1) === outputs.at(-2),
    sinceEdit: edit < 0 ? undefined : calls.length - 1 - edit,
    whole,
  }
}

/**
 * The guard's advice with those facts in it. In recorded runs 93% of the loops came after an edit, about 20 calls
 * later: the model kept checking work that already ran fine. So finishing is one of the ways out.
 */
export function loopAdvice(facts: LoopFacts): string {
  const untouched = facts.sinceEdit === undefined && facts.whole
  const gap = facts.sinceEdit ?? facts.calls
  const seen = [
    `This call ran ${facts.runs} times in your last ${facts.calls} calls`,
    facts.same ? ", with the same output each time" : "",
    untouched ? ", and there is no edit in this turn yet" : gap >= LOOP_EDIT_GAP ? `, and there is no edit in the last ${gap} calls` : "",
    ".",
  ].join("")
  const next =
    facts.same === false
      ? "Its output changes from run to run: find out what makes it change before you run it again."
      : untouched
        ? "Another run will not show anything new. Make the edit with what you know now, or read something you have not read yet."
        : "Another run will not show anything new. If your work does what was asked, finish with a short summary. If it does not, change the code, or check a case you have not checked yet."
  return `${LOOP_STOPPED} ${seen} ${next}`
}
