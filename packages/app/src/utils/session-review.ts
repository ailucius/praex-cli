import type { Message } from "@opencode-ai/sdk/v2/client"

// 5 Dec: "Keep" and "Undo this turn" on a turn's receipt, and "Changes not reviewed" on the home.
// The server keeps no review state, and the session's summary counts are always zero in this fork, so the
// app records it from live events: the last turn per session whose diff came back non-empty ("changed"),
// and the turn the person kept or undid ("kept"). Both are stored on this device only.

export type ReviewState = {
  changed: Record<string, string | undefined>
  kept: Record<string, string | undefined>
}

/** Entries kept per record; older sessions fall off first. */
export const REVIEW_LIMIT = 300

/** The turn (user message id) a message.updated event says changed files, if it does. */
export function changedTurn(info: Message) {
  if (info.role !== "user") return undefined
  return (info.summary?.diffs?.length ?? 0) > 0 ? info.id : undefined
}

/**
 * Whether a session has changes nobody kept or undid: its last changing turn is not the kept one and is not
 * undone (a revert at or before that turn hides it).
 */
export function needsReview(state: ReviewState, session: { id: string; revert?: { messageID: string } }) {
  const turn = state.changed[session.id]
  if (!turn || state.kept[session.id] === turn) return false
  const revert = session.revert?.messageID
  return !(revert && revert <= turn)
}

/** The record with at most `limit` entries, dropping the oldest written. */
export function pruned(record: Record<string, string | undefined>, limit = REVIEW_LIMIT) {
  const entries = Object.entries(record).filter((entry): entry is [string, string] => entry[1] !== undefined)
  if (entries.length <= limit) return undefined
  return Object.fromEntries(entries.slice(entries.length - limit))
}
