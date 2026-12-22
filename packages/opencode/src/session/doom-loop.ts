export const DOOM_LOOP_THRESHOLD = 3
export const DOOM_LOOP_MAX_PERIOD = 10
export const DOOM_LOOP_CHURN_WINDOW = 16
export const DOOM_LOOP_CHURN_REPEATS = 4
export const DOOM_LOOP_HISTORY_LIMIT = 32
export const DOOM_LOOP_BOOKKEEPING_CONSECUTIVE = 4
// Refusals with advice a model may get in one user turn before the next one ends the turn.
export const DOOM_LOOP_WARNINGS = 3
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
