import { parseCommentNote, readCommentMetadata } from "@/utils/comment-note"
import { AssistantMessage, Part, SessionStatus, SnapshotFileDiff, UserMessage } from "@opencode-ai/sdk/v2"
import { groupParts, PartGroup, renderable } from "@opencode-ai/ui/message-part"
import { runReceipt, type ReceiptLine } from "@opencode-ai/ui/util/run-receipt"
import { shortThoughts, workCounts } from "@opencode-ai/ui/util/run-summary"

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false
    return true
  }
  const keysA = Object.keys(a as Record<string, unknown>)
  const keysB = Object.keys(b as Record<string, unknown>)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false
  }
  return true
}

function taggedClass<Tag extends string>(tag: Tag) {
  return class<A extends Record<string, unknown> = Record<string, never>> {
    readonly _tag: Tag = tag
    constructor(props?: A) {
      if (props) Object.assign(this, props)
    }
  } as unknown as new <A extends Record<string, unknown> = Record<string, never>>(
    ...args: keyof A extends never ? [props?: A] : [props: A]
  ) => { readonly _tag: Tag } & Readonly<A>
}

export type SummaryDiff = SnapshotFileDiff & { file: string }

// 10-24 (audit C09): the agent loop's hidden nudges are user messages made only of synthetic text. They continue
// the person's turn: no user row, and their replies belong to the turn before.
export const syntheticOnly = (parts: Part[]) => parts.length > 0 && parts.every((p) => p.type === "text" && p.synthetic)

type TurnMessage = { readonly id: string; readonly role: string; readonly parentID?: string }

// Each hidden nudge's id, mapped to the person's turn it continues. A nudge with no real turn before it opens its own.
export function turnOwners(messages: readonly TurnMessage[], parts: (messageID: string) => Part[]) {
  const owners = new Map<string, string>()
  let lastReal: string | undefined
  for (const message of messages) {
    if (message.role !== "user") continue
    if (lastReal && syntheticOnly(parts(message.id))) owners.set(message.id, lastReal)
    else lastReal = message.id
  }
  return owners
}

// 5 Dec (review): the turn still running is the person's, not the hidden nudge the loop just sent, or the turn
// would fold into "Worked for" and show its receipt while it is still working.
export function activeTurnID(input: {
  messages: readonly TurnMessage[]
  /** The user message the reply being written answers, looked up by the caller. */
  pendingParent?: TurnMessage
  busy: boolean
  owners: ReadonlyMap<string, string>
}) {
  const owner = (id: string) => input.owners.get(id) ?? id
  if (input.pendingParent?.role === "user") return owner(input.pendingParent.id)
  if (!input.busy) return undefined
  const last = input.messages.findLast((message) => message.role === "user")
  return last ? owner(last.id) : undefined
}

export type TimelineRowMap = {
  CommentStrip: {
    userMessageID: string
    previousUserMessage: boolean
  }
  UserMessage: {
    userMessageID: string
    anchor: boolean
    previousUserMessage: boolean
  }
  TurnDivider: {
    userMessageID: string
    label: "compaction" | "interrupted" | "cutoff"
  }
  AssistantPart: {
    userMessageID: string
    group: PartGroup
    previousAssistantPart: boolean
  }
  WorkSummary: TimelineWorkSummary
  RunReceipt: TimelineRunReceipt
  Thinking: { userMessageID: string }
  Retry: { userMessageID: string }
  DiffSummary: { userMessageID: string; diffs: SummaryDiff[] }
  Error: { userMessageID: string; text: string }
  BottomSpacer: {}
}

// 4 Dec (stage 1 run view): a finished turn that used tools folds its steps into one "Worked for 38s" line
// with what the work was; clicking it brings the rows back as they were. Plain counts so rows compare by value.
// 5 Dec: whether it is open is read from the turn view where it is drawn, not kept here; a row that changes is
// re-created in the list and its button loses keyboard focus.
type TimelineWorkSummary = {
  userMessageID: string
  durationMs: number | undefined
  read: number
  searched: number
  edited: number
  ran: number
  fetched: number
  webSearched: number
}

// The run receipt under the answer (the terminal's, from packages/ui): what the turn changed, ran, could not
// run and installed. "Review" on the Changed line opens the changed-files card that used to sit there.
type TimelineRunReceipt = {
  userMessageID: string
  lines: ReceiptLine[]
  diffs: boolean
}

// What the person opened in a turn: its folded steps, and the changed-files card under the receipt.
export type TurnView = { workOpen?: boolean; diffsOpen?: boolean }

export namespace TimelineRow {
  export class CommentStrip extends (taggedClass("CommentStrip") as new (props: {
    userMessageID: string
    previousUserMessage: boolean
  }) => { readonly _tag: "CommentStrip"; readonly userMessageID: string; readonly previousUserMessage: boolean }) {}
  export class UserMessage extends (taggedClass("UserMessage") as new (props: {
    userMessageID: string
    anchor: boolean
    previousUserMessage: boolean
  }) => {
    readonly _tag: "UserMessage"
    readonly userMessageID: string
    readonly anchor: boolean
    readonly previousUserMessage: boolean
  }) {}
  export class TurnDivider extends (taggedClass("TurnDivider") as new (props: {
    userMessageID: string
    label: "compaction" | "interrupted" | "cutoff"
  }) => {
    readonly _tag: "TurnDivider"
    readonly userMessageID: string
    readonly label: "compaction" | "interrupted" | "cutoff"
  }) {}
  export class AssistantPart extends (taggedClass("AssistantPart") as new (props: {
    userMessageID: string
    group: PartGroup
    previousAssistantPart: boolean
  }) => {
    readonly _tag: "AssistantPart"
    readonly userMessageID: string
    readonly group: PartGroup
    readonly previousAssistantPart: boolean
  }) {}
  export class WorkSummary extends (taggedClass("WorkSummary") as new (
    props: TimelineWorkSummary,
  ) => { readonly _tag: "WorkSummary" } & Readonly<TimelineWorkSummary>) {}
  export class RunReceipt extends (taggedClass("RunReceipt") as new (
    props: TimelineRunReceipt,
  ) => { readonly _tag: "RunReceipt" } & Readonly<TimelineRunReceipt>) {}
  export class Thinking extends (taggedClass("Thinking") as new (props: { userMessageID: string }) => {
    readonly _tag: "Thinking"
    readonly userMessageID: string
  }) {}
  export class DiffSummary extends (taggedClass("DiffSummary") as new (props: {
    userMessageID: string
    diffs: SummaryDiff[]
  }) => { readonly _tag: "DiffSummary"; readonly userMessageID: string; readonly diffs: SummaryDiff[] }) {}
  export class Error extends (taggedClass("Error") as new (props: { userMessageID: string; text: string }) => {
    readonly _tag: "Error"
    readonly userMessageID: string
    readonly text: string
  }) {}
  export class Retry extends (taggedClass("Retry") as new (props: { userMessageID: string }) => {
    readonly _tag: "Retry"
    readonly userMessageID: string
  }) {}
  export class BottomSpacer extends (taggedClass("BottomSpacer") as new () => { readonly _tag: "BottomSpacer" }) {}

  export type TimelineRow =
    | CommentStrip
    | UserMessage
    | TurnDivider
    | AssistantPart
    | WorkSummary
    | RunReceipt
    | Thinking
    | DiffSummary
    | Error
    | Retry
    | BottomSpacer

  export const key = (row: TimelineRow) => {
    switch (row._tag) {
      case "CommentStrip":
        return `comment-strip:${row.userMessageID}`
      case "UserMessage":
        return `user-message:${row.userMessageID}`
      case "TurnDivider":
        return `turn-divider:${row.userMessageID}:${row.label}`
      case "AssistantPart":
        return `assistant-part:${row.userMessageID}:${row.group.key}`
      case "WorkSummary":
        return `work-summary:${row.userMessageID}`
      case "RunReceipt":
        return `run-receipt:${row.userMessageID}`
      case "Thinking":
        return `thinking:${row.userMessageID}`
      case "DiffSummary":
        return `diff-summary:${row.userMessageID}`
      case "Error":
        return `error:${row.userMessageID}`
      case "Retry":
        return `retry:${row.userMessageID}`
      case "BottomSpacer":
        return "bottom-spacer"
    }
  }

  export function equals(a: TimelineRow, b: TimelineRow) {
    return deepEqual(a, b)
  }
}

export namespace Timeline {
  /**
   * 15 Dec: the turns' rows in one list. While a conversation opens, one turn's rows can read as undefined for a
   * moment (its memo has no value yet); flatMap kept that as a hole and TimelineRow.key threw on it, which took the
   * whole conversation view down ("Cannot read properties of undefined (reading '_tag')"). A turn without rows yet
   * is skipped until it has them, and so is a missing row.
   */
  export function joinRows(turns: ReadonlyArray<ReadonlyArray<TimelineRow.TimelineRow> | undefined>) {
    return turns.flatMap((rows) => (rows ?? []).filter((row): row is TimelineRow.TimelineRow => !!row))
  }

  /** A row equal to the one in the previous list keeps the old object, so the view does not redraw it. */
  export function reuseRows(
    previous: ReadonlyArray<TimelineRow.TimelineRow | undefined> | undefined,
    rows: TimelineRow.TimelineRow[],
  ) {
    const kept = (previous ?? []).filter((row): row is TimelineRow.TimelineRow => !!row)
    if (!kept.length) return rows
    const byKey = new Map(kept.map((row) => [TimelineRow.key(row), row] as const))
    return rows.map((row) => {
      const existing = byKey.get(TimelineRow.key(row))
      if (!existing) return row
      return TimelineRow.equals(existing, row) ? existing : row
    })
  }

  export function constructMessageRows(
    userMessage: UserMessage,
    getMessageParts: (messageID: string) => Part[],
    assistantMessages: AssistantMessage[],
    index: number,
    status: SessionStatus["type"],
    isActive: boolean,
    view: TurnView = {},
  ) {
    const rows: TimelineRow.TimelineRow[] = []

    const previousUserMessage = index > 0
    const userParts = getMessageParts(userMessage.id)
    const comments = userParts.flatMap((p) => MessageComment.fromPart(p) ?? [])
    const compaction = userParts.some((p) => p.type === "compaction")
    const interruptedMessageIndex = assistantMessages.findIndex((m) => m.error?.name === "MessageAbortedError")
    const interrupted = interruptedMessageIndex !== -1
    const error = assistantMessages.find((m) => m.error && m.error.name !== "MessageAbortedError")?.error
    const finished = !(isActive && status !== "idle")
    const turnParts = compaction ? [] : assistantMessages.flatMap((message) => getMessageParts(message.id))
    // 4 Dec: thinking under two seconds is not shown, the terminal's rule (THOUGHT_MIN_MS, see shortThoughts)
    const quiet = shortThoughts(turnParts)

    // A compaction turn shows only its "Conversation compacted" divider. The summary the model
    // wrote (Goal / Progress / Next Steps template) is context for the model, not chat.
    const assistantPartRefs = assistantMessages.flatMap((message, messageIndex) =>
      (compaction && message.summary === true ? [] : getMessageParts(message.id))
        .filter((part) => renderable(part) && !quiet.has(part.id))
        .map((part) => ({ messageID: message.id, messageIndex, part })),
    )
    // 10-22: finished routine commands fold into the quiet group once the turn is over (see groupParts)
    const fold = { foldCommands: finished }
    const assistantItems =
      interrupted && !compaction
        ? [
            ...groupParts(
              assistantPartRefs.filter((ref) => ref.messageIndex <= interruptedMessageIndex),
              fold,
            ).map((group) => ({
              type: "part" as const,
              group,
            })),
            { type: "interrupted" as const },
            ...groupParts(
              assistantPartRefs.filter((ref) => ref.messageIndex > interruptedMessageIndex),
              fold,
            ).map((group) => ({
              type: "part" as const,
              group,
            })),
          ]
        : groupParts(assistantPartRefs, fold).map((group) => ({ type: "part" as const, group }))

    // 4 Dec: a finished turn that used tools reads "Worked for 38s, read 2 files, edited 1, ran 2 commands" over
    // its answer; the steps (thinking, tool rows, notes written between them) stay folded under that line
    // until it is opened. A running, stopped or compacted turn keeps its rows as they are.
    const partByID = new Map(assistantPartRefs.map((ref) => [ref.part.id, ref.part] as const))
    const answer = (item: (typeof assistantItems)[number]) =>
      item.type === "part" && item.group.type === "part" && partByID.get(item.group.ref.partID)?.type === "text"
    let answerStart = assistantItems.length
    while (answerStart > 0 && answer(assistantItems[answerStart - 1]!)) answerStart--
    const work =
      finished &&
      !interrupted &&
      !compaction &&
      answerStart > 0 &&
      assistantPartRefs.some((ref) => ref.part.type === "tool")
        ? new TimelineRow.WorkSummary({
            userMessageID: userMessage.id,
            durationMs: turnDuration(userMessage, assistantMessages),
            ...workCounts(turnParts),
          })
        : undefined
    if (comments.length > 0)
      rows.push(
        new TimelineRow.CommentStrip({
          userMessageID: userMessage.id,
          previousUserMessage,
        }),
      )

    rows.push(
      new TimelineRow.UserMessage({
        userMessageID: userMessage.id,
        anchor: comments.length === 0,
        previousUserMessage: comments.length === 0 && previousUserMessage,
      }),
    )

    if (compaction) {
      rows.push(
        new TimelineRow.TurnDivider({
          userMessageID: userMessage.id,
          label: "compaction",
        }),
      )
    }

    let assistantGroupIndex = 0
    if (work) rows.push(work)
    assistantItems.forEach((item, itemIndex) => {
      if (work && !view.workOpen && itemIndex < answerStart) return
      if (item.type === "interrupted") {
        rows.push(
          new TimelineRow.TurnDivider({
            userMessageID: userMessage.id,
            label: "interrupted",
          }),
        )
        return
      }

      rows.push(
        new TimelineRow.AssistantPart({
          userMessageID: userMessage.id,
          group: item.group,
          previousAssistantPart: assistantGroupIndex > 0 || !!work,
        }),
      )
      assistantGroupIndex += 1
    })

    // 10-22: a reply that hit the output limit stops mid-sentence; say so instead of letting it read as done.
    if (!interrupted && !compaction && assistantMessages.at(-1)?.finish === "length") {
      rows.push(
        new TimelineRow.TurnDivider({
          userMessageID: userMessage.id,
          label: "cutoff",
        }),
      )
    }

    // One "Thinking…" at a time: this row only covers the wait before the first part lands.
    // Once the model streams its thinking, the reasoning row carries the label itself.
    if (isActive && status === "busy" && !error && assistantPartRefs.length === 0) {
      rows.push(new TimelineRow.Thinking({ userMessageID: userMessage.id }))
    }

    if (isActive && status === "retry") rows.push(new TimelineRow.Retry({ userMessageID: userMessage.id }))

    const diffs = (userMessage.summary?.diffs ?? [])
      .reduceRight<SummaryDiff[]>((result, diff) => {
        if (!isSummaryDiff(diff)) return result
        if (result.some((item) => item.file === diff.file)) return result
        result.push(diff)
        return result
      }, [])
      .reverse()
    // The receipt is the summary; the changed-files card is one click away on its Changed line. When the
    // receipt has no Changed line (a command wrote the files) the card shows as before.
    const receipt = finished && !compaction ? runReceipt(turnParts, askedText(userParts)) : []
    const changedLine = receipt.some((line) => line.label === "Changed")
    if (receipt.length > 0) {
      rows.push(
        new TimelineRow.RunReceipt({
          userMessageID: userMessage.id,
          lines: receipt,
          diffs: diffs.length > 0,
        }),
      )
    }
    if (diffs.length > 0 && finished && (!changedLine || view.diffsOpen)) {
      rows.push(
        new TimelineRow.DiffSummary({
          userMessageID: userMessage.id,
          diffs,
        }),
      )
    }

    if (error) {
      const data = error.data?.message
      rows.push(
        new TimelineRow.Error({
          userMessageID: userMessage.id,
          text: unwrapErrorMessage(
            typeof data === "string" ? data : data === undefined || data === null ? "" : String(data),
          ),
        }),
      )
    }

    return rows
  }

  // The turn's working time: from the person's message to the last reply that finished.
  export function turnDuration(userMessage: UserMessage, assistantMessages: AssistantMessage[]) {
    const end = assistantMessages.reduce<number | undefined>((max, item) => {
      const completed = item.time.completed
      if (typeof completed !== "number") return max
      return max === undefined ? completed : Math.max(max, completed)
    }, undefined)
    if (end === undefined || end < userMessage.time.created) return
    return end - userMessage.time.created
  }

  // What the person asked, for the receipt's "Installed: nothing" when they asked for an install.
  function askedText(parts: Part[]) {
    return parts.flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : [])).join("\n")
  }

  function isSummaryDiff(value: SnapshotFileDiff): value is SummaryDiff {
    return typeof value.file === "string"
  }

  function unwrapErrorMessage(message: string) {
    const text = message.replace(/^Error:\s*/, "").trim()

    const parse = (value: string) => {
      try {
        return JSON.parse(value) as unknown
      } catch {
        return undefined
      }
    }

    const read = (value: string) => {
      const first = parse(value)
      if (typeof first !== "string") return first
      return parse(first.trim())
    }

    let json = read(text)

    if (json === undefined) {
      const start = text.indexOf("{")
      const end = text.lastIndexOf("}")
      if (start !== -1 && end > start) json = read(text.slice(start, end + 1))
    }

    if (!record(json)) return message

    const err = record(json.error) ? json.error : undefined
    if (err) {
      const type = typeof err.type === "string" ? err.type : undefined
      const msg = typeof err.message === "string" ? err.message : undefined
      if (type && msg) return `${type}: ${msg}`
      if (msg) return msg
      if (type) return type
      const code = typeof err.code === "string" ? err.code : undefined
      if (code) return code
    }

    const msg = typeof json.message === "string" ? json.message : undefined
    if (msg) return msg

    const reason = typeof json.error === "string" ? json.error : undefined
    if (reason) return reason

    return message
  }

  function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value)
  }
}

export namespace MessageComment {
  export type MessageComment = {
    path: string
    comment: string
    selection?: {
      startLine: number
      endLine: number
    }
  }

  export const fromPart = (part: Part): MessageComment | undefined => {
    if (part.type !== "text" || !part.synthetic) return
    const next = readCommentMetadata(part.metadata) ?? parseCommentNote(part.text)
    if (!next) return
    return {
      path: next.path,
      comment: next.comment,
      selection: next.selection
        ? {
            startLine: next.selection.startLine,
            endLine: next.selection.endLine,
          }
        : undefined,
    }
  }
}
