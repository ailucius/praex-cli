import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import { Icon } from "@opencode-ai/ui/icon"
import { useComments, type LineComment } from "@/context/comments"
import { usePrompt } from "@/context/prompt"
import {
  addDocumentLineComment,
  EMPTY_DOCUMENT_REVIEW_DRAFT,
  formatDocumentPreview,
  groupCommentsByLine,
  isLineCommentSubmitKey,
  parseDocumentLines,
  removeDocumentLineComment,
  updateDocumentLineComment,
  type DocumentLine,
  type DocumentReviewDraft,
  type DocumentReviewEditorState,
  type ReviewableDocument,
} from "./document-review-helpers"

export * from "./document-review-helpers"

export type DocumentReviewProps = {
  document: ReviewableDocument
  markdown: string
  draftState?: DocumentReviewDraft
  onDraftStateChange?: (next: DocumentReviewDraft) => void
  onSizeChange?: () => void
}

type EditorState = DocumentReviewEditorState

export function DocumentReview(props: DocumentReviewProps) {
  const comments = useComments()
  const prompt = usePrompt()
  const panelId = createUniqueId()
  const inputId = createUniqueId()

  const [localReviewState, setLocalReviewState] = createSignal<DocumentReviewDraft>(
    props.draftState ?? EMPTY_DOCUMENT_REVIEW_DRAFT,
  )
  const reviewState = () => (props.onDraftStateChange ? (props.draftState ?? EMPTY_DOCUMENT_REVIEW_DRAFT) : localReviewState())
  const updateReviewState = (patch: Partial<DocumentReviewDraft>) => {
    const next: DocumentReviewDraft = { ...reviewState(), ...patch }
    if (props.onDraftStateChange) {
      props.onDraftStateChange(next)
    } else {
      setLocalReviewState(next)
    }
  }
  const open = () => reviewState().open
  const editor = () => reviewState().editor
  const draft = () => reviewState().draft
  const setOpen = (value: boolean) => updateReviewState({ open: value })
  const setEditor = (value: EditorState | null) => updateReviewState({ editor: value })
  const setDraft = (value: string) => updateReviewState({ draft: value })

  const lineButtons = new Map<number, HTMLButtonElement>()
  const commentEls = new Map<string, HTMLDivElement>()
  let textareaRef: HTMLTextAreaElement | undefined

  onCleanup(() => {
    lineButtons.clear()
    commentEls.clear()
    textareaRef = undefined
  })

  const documentPath = createMemo(() => props.document.documentPath)
  const lines = createMemo(() => parseDocumentLines(props.markdown))
  const reviewableLines = createMemo(() => lines().filter((line) => line.kind !== "blank"))
  const docComments = createMemo(() => comments.list(documentPath()))
  const commentsByLine = createMemo(() => groupCommentsByLine(docComments()))
  const focusedCommentID = createMemo(() => {
    const focus = comments.focus()
    if (!focus || focus.file !== documentPath()) return null
    return focus.id
  })

  const notifySizeChange = () => {
    queueMicrotask(() => props.onSizeChange?.())
  }

  const focusTextarea = () => {
    requestAnimationFrame(() => {
      textareaRef?.focus()
    })
  }

  // Expand and scroll the referenced line comment into view when clicked from the composer pill.
  createEffect(() => {
    const id = focusedCommentID()
    if (!id) return
    if (!open()) {
      setOpen(true)
      notifySizeChange()
    }
    requestAnimationFrame(() => {
      const target = commentEls.get(id)
      if (!target) return
      target.scrollIntoView({ block: "nearest", behavior: "auto" })
    })
  })

  const toggleOpen = () => {
    const next = !open()
    if (!next) {
      updateReviewState({ open: false, editor: null, draft: "" })
    } else {
      setOpen(true)
    }
    notifySizeChange()
  }

  const openAddEditor = (line: DocumentLine) => {
    const current = editor()
    if (current?.mode === "add" && current.line === line.line) {
      closeEditor(true)
      return
    }
    updateReviewState({ open: true, editor: { mode: "add", line: line.line }, draft: "" })
    notifySizeChange()
    focusTextarea()
  }

  const openEditEditor = (line: DocumentLine, existing: LineComment) => {
    updateReviewState({ open: true, editor: { mode: "edit", line: line.line, id: existing.id }, draft: existing.comment })
    notifySizeChange()
    focusTextarea()
  }

  const closeEditor = (restoreFocus: boolean) => {
    const prevLine = editor()?.line
    updateReviewState({ editor: null, draft: "" })
    notifySizeChange()
    if (restoreFocus && prevLine !== undefined) {
      requestAnimationFrame(() => {
        lineButtons.get(prevLine)?.focus()
      })
    }
  }

  const submitEditor = (line: DocumentLine) => {
    const current = editor()
    if (!current) return
    const text = draft().trim()
    if (!text) return

    if (current.mode === "edit") {
      updateDocumentLineComment(
        { comments, prompt },
        {
          documentPath: documentPath(),
          id: current.id,
          line,
          comment: text,
        },
      )
    } else {
      addDocumentLineComment(
        { comments, prompt },
        {
          documentPath: documentPath(),
          line,
          comment: text,
        },
      )
    }
    closeEditor(true)
  }

  const removeComment = (id: string) => {
    removeDocumentLineComment({ comments, prompt }, { documentPath: documentPath(), id })
    const current = editor()
    if (current?.mode === "edit" && current.id === id) {
      updateReviewState({ editor: null, draft: "" })
    }
    notifySizeChange()
  }

  const countLabel = createMemo(() => {
    const count = docComments().length
    if (count === 0) return ""
    return count === 1 ? "1 comment" : `${count} comments`
  })

  const stayVisible = createMemo(() => open() || docComments().length > 0)

  return (
    <div
      data-component="document-review"
      data-document-kind={props.document.kind}
      data-prevent-autofocus=""
      class="mt-1.5 min-w-0 w-full"
    >
      <div
        classList={{
          "flex items-center gap-2 transition-opacity duration-150 motion-reduce:transition-none": true,
          "opacity-100": stayVisible(),
          "opacity-0 group-hover/doc-review:opacity-100 group-focus-within/doc-review:opacity-100 [@media(hover:none)]:opacity-100":
            !stayVisible(),
        }}
      >
        <button
          type="button"
          data-action="document-review-toggle"
          aria-expanded={open()}
          aria-controls={panelId}
          aria-label={
            open()
              ? `Hide line comments for ${props.document.label}`
              : `Comment on lines in ${props.document.label}`
          }
          onClick={toggleOpen}
          class="inline-flex min-h-7 items-center gap-1.5 rounded-md px-2 py-1 text-12-medium text-text-weak hover:bg-surface-base-hover hover:text-text-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus cursor-pointer"
        >
          <Icon name={open() ? "chevron-down" : "comment"} size="small" />
          <span>{open() ? "Hide line comments" : "Comment on lines"}</span>
          <Show when={countLabel()}>
            {(badge) => (
              <span class="rounded-full bg-surface-interactive-weak px-1.5 py-0.5 text-11-medium text-text-strong">
                {badge()}
              </span>
            )}
          </Show>
        </button>
      </div>

      <Show when={open()}>
        <div
          id={panelId}
          role="region"
          aria-label={`${props.document.label} line review`}
          class="mt-1.5 rounded-lg border border-border-weak-base bg-background-stronger/60 p-1.5"
        >
          <div class="flex items-center justify-between px-2 pb-1.5 text-11-medium text-text-weak">
            <span>
              {props.document.label} lines (click any line to attach a comment to your next turn)
            </span>
            <Show when={countLabel()}>
              {(badge) => <span class="text-text-strong">{badge()}</span>}
            </Show>
          </div>

          <div class="max-h-80 overflow-y-auto flex flex-col gap-0.5" data-slot="document-review-lines">
            <For each={reviewableLines()}>
              {(line) => {
                const lineComments = () => commentsByLine().get(line.line) ?? []
                const isEditingLine = () => editor()?.line === line.line
                const preview = () => formatDocumentPreview(line, 80)
                let buttonEl: HTMLButtonElement | undefined
                onCleanup(() => {
                  if (buttonEl && lineButtons.get(line.line) === buttonEl) {
                    lineButtons.delete(line.line)
                  }
                })

                return (
                  <div class="flex flex-col rounded-md" data-document-line={line.line}>
                    <button
                      type="button"
                      ref={(el) => {
                        buttonEl = el
                        lineButtons.set(line.line, el)
                      }}
                      data-action="document-review-line"
                      aria-expanded={isEditingLine()}
                      aria-label={`Comment on line ${line.line}: ${preview()}`}
                      onClick={() => openAddEditor(line)}
                      classList={{
                        "group/doc-line flex min-h-6 w-full items-start gap-2 rounded-md px-2 py-1 text-left transition-colors duration-100 motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus cursor-pointer": true,
                        "bg-surface-interactive-weak/70 text-text-strong":
                          isEditingLine() || lineComments().length > 0,
                        "hover:bg-surface-base-hover text-text-base": !isEditingLine() && lineComments().length === 0,
                      }}
                    >
                      <span class="w-7 shrink-0 select-none text-right font-mono text-11-regular text-text-weak pt-0.5">
                        {line.line}
                      </span>
                      <span
                        classList={{
                          "min-w-0 flex-1 break-words text-12-regular": true,
                          "font-semibold text-text-strong": line.kind === "heading",
                          "font-mono text-text-weak": line.kind === "code",
                        }}
                      >
                        {line.raw}
                      </span>
                      <span
                        classList={{
                          "shrink-0 inline-flex items-center gap-1 pt-0.5 text-11-medium text-text-weak transition-opacity duration-100 motion-reduce:transition-none": true,
                          "opacity-100": isEditingLine() || lineComments().length > 0,
                          "opacity-0 group-hover/doc-line:opacity-100 group-focus-visible/doc-line:opacity-100 [@media(hover:none)]:opacity-100":
                            !isEditingLine() && lineComments().length === 0,
                        }}
                        aria-hidden="true"
                      >
                        <Show when={lineComments().length > 0} fallback={<Icon name="plus-small" size="small" />}>
                          <Icon name="comment" size="small" />
                          <span>{lineComments().length}</span>
                        </Show>
                      </span>
                    </button>

                    <Show when={lineComments().length > 0}>
                      <div class="ml-9 mr-2 my-1 flex flex-col gap-1">
                        <For each={lineComments()}>
                          {(item) => {
                            const isFocused = () => focusedCommentID() === item.id
                            let commentEl: HTMLDivElement | undefined
                            onCleanup(() => {
                              if (commentEl && commentEls.get(item.id) === commentEl) {
                                commentEls.delete(item.id)
                              }
                            })
                            return (
                              <div
                                ref={(el) => {
                                  commentEl = el
                                  commentEls.set(item.id, el)
                                }}
                                data-slot="document-review-comment"
                                data-comment-id={item.id}
                                classList={{
                                  "flex items-start justify-between gap-2 rounded-md border px-2.5 py-1.5 text-12-regular": true,
                                  "border-border-focus bg-surface-interactive-weak": isFocused(),
                                  "border-border-weak-base bg-background-base": !isFocused(),
                                }}
                              >
                                <p class="min-w-0 flex-1 whitespace-pre-wrap break-words text-text-strong">
                                  {item.comment}
                                </p>
                                <div class="flex shrink-0 items-center gap-1">
                                  <button
                                    type="button"
                                    aria-label={`Edit comment on line ${line.line}`}
                                    onClick={() => openEditEditor(line, item)}
                                    class="inline-flex min-h-6 min-w-6 items-center justify-center rounded px-1.5 text-11-medium text-text-weak hover:bg-surface-base-hover hover:text-text-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus cursor-pointer"
                                  >
                                    Edit
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={`Remove comment on line ${line.line}`}
                                    onClick={() => removeComment(item.id)}
                                    class="inline-flex min-h-6 min-w-6 items-center justify-center rounded px-1.5 text-11-medium text-text-weak hover:bg-surface-base-hover hover:text-text-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus cursor-pointer"
                                  >
                                    Remove
                                  </button>
                                </div>
                              </div>
                            )
                          }}
                        </For>
                      </div>
                    </Show>

                    <Show when={isEditingLine()}>
                      <form
                        data-slot="document-review-form"
                        class="ml-9 mr-2 my-1.5 flex flex-col gap-2 rounded-md border border-border-base bg-background-base p-2"
                        onSubmit={(event) => {
                          event.preventDefault()
                          submitEditor(line)
                        }}
                      >
                        <label
                          for={`${inputId}-${line.line}`}
                          class="text-11-medium text-text-weak"
                        >
                          {editor()?.mode === "edit"
                            ? `Edit comment on line ${line.line}`
                            : `Comment on line ${line.line}`}
                        </label>
                        <textarea
                          id={`${inputId}-${line.line}`}
                          ref={(el) => {
                            textareaRef = el
                          }}
                          rows={2}
                          value={draft()}
                          placeholder="Add a note for the next turn..."
                          onInput={(event) => setDraft(event.currentTarget.value)}
                          onKeyDown={(event) => {
                            if (event.isComposing || event.keyCode === 229) return
                            event.stopPropagation()
                            if (event.key === "Escape") {
                              event.preventDefault()
                              closeEditor(true)
                              return
                            }
                            if (isLineCommentSubmitKey(event)) {
                              event.preventDefault()
                              submitEditor(line)
                            }
                          }}
                          class="w-full min-h-14 max-h-40 resize-y rounded border border-border-weak-base bg-background-stronger px-2 py-1.5 text-12-regular text-text-strong placeholder:text-text-weak focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-border-focus [field-sizing:content]"
                        />
                        <div class="flex items-center justify-between gap-2">
                          <span class="text-11-regular text-text-weak">
                            Enter to attach, Shift+Enter for newline, Esc to cancel
                          </span>
                          <div class="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => closeEditor(true)}
                              class="inline-flex min-h-7 items-center rounded-md px-2.5 text-12-medium text-text-weak hover:bg-surface-base-hover hover:text-text-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus cursor-pointer"
                            >
                              Cancel
                            </button>
                            <button
                              type="submit"
                              disabled={!draft().trim()}
                              class="inline-flex min-h-7 items-center rounded-md bg-surface-interactive-base px-2.5 text-12-medium text-text-strong hover:bg-surface-interactive-hover disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus cursor-pointer"
                            >
                              {editor()?.mode === "edit" ? "Save comment" : "Add comment"}
                            </button>
                          </div>
                        </div>
                      </form>
                    </Show>
                  </div>
                )
              }}
            </For>
          </div>
        </div>
      </Show>
    </div>
  )
}
