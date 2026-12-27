import { createEffect, createMemo, createSignal, createUniqueId, For, on, onMount, Show } from "solid-js"
import { Dynamic } from "solid-js/web"
import { makeEventListener } from "@solid-primitives/event-listener"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import { getDirectory, getFilename } from "@opencode-ai/core/util/path"
import { Accordion } from "@opencode-ai/ui/accordion"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { DiffChanges } from "@opencode-ai/ui/diff-changes"
import { DockPrompt } from "@opencode-ai/ui/dock-prompt"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import { Icon } from "@opencode-ai/ui/icon"
import { useFileComponent } from "@opencode-ai/ui/context/file"
import { resolveFileDiff } from "@opencode-ai/ui/session-diff"
import { StickyAccordionHeader } from "@opencode-ai/ui/sticky-accordion-header"
import { useLanguage } from "@/context/language"
import { guardReason } from "@/context/permission-auto-respond"
import { permissionDiffs, type PermissionDiffEntry } from "./session-permission-diff"
import {
  hasOpenPermissionOverlay,
  isEditablePermissionTarget,
  resolvePermissionKey,
  shouldAutoFocusPermissionDock,
  type PermissionDecision,
} from "./session-permission-keys"

function PermissionDiff(props: { entry: PermissionDiffEntry }) {
  const language = useLanguage()
  const fileComponent = useFileComponent()
  const fileDiff = createMemo(() => {
    try {
      return resolveFileDiff({ file: props.entry.file, patch: props.entry.patch })
    } catch {
      return
    }
  })
  const directory = () => (props.entry.file.includes("/") ? getDirectory(props.entry.file) : "")

  return (
    <Accordion.Item value={props.entry.file} data-type="update">
      <StickyAccordionHeader>
        <Accordion.Trigger
          aria-label={language.t("notification.permission.diff.toggle", { file: props.entry.file })}
        >
          <div data-slot="apply-patch-trigger-content">
            <div data-slot="apply-patch-file-info">
              <FileIcon node={{ path: props.entry.file, type: "file" }} />
              <div data-slot="apply-patch-file-name-container">
                <Show when={directory()}>
                  <span data-slot="apply-patch-directory">{`‪${directory()}‬`}</span>
                </Show>
                <span data-slot="apply-patch-filename">{getFilename(props.entry.file)}</span>
              </div>
            </div>
            <div data-slot="apply-patch-trigger-actions">
              <Show when={!props.entry.truncated}>
                <DiffChanges changes={props.entry} />
              </Show>
              <Icon name="chevron-grabber-vertical" size="small" />
            </div>
          </div>
        </Accordion.Trigger>
      </StickyAccordionHeader>
      <Accordion.Content>
        <div data-component="edit-content" data-slot="permission-diff-content">
          <Show
            when={fileDiff()}
            fallback={
              <pre data-slot="permission-diff-raw">
                <code>{props.entry.patch}</code>
              </pre>
            }
          >
            {(diff) => (
              <Dynamic
                component={fileComponent}
                mode="diff"
                virtualize={false}
                fileDiff={diff()}
                hunkSeparators={diff().isPartial ? "simple" : "line-info-basic"}
              />
            )}
          </Show>
        </div>
        <Show when={props.entry.truncated}>
          {(cut) => (
            <div data-slot="permission-diff-note">
              {language.t("notification.permission.diff.truncated", { shown: cut().shown, total: cut().total })}
            </div>
          )}
        </Show>
      </Accordion.Content>
    </Accordion.Item>
  )
}

export function SessionPermissionDock(props: {
  request: PermissionRequest
  responding: boolean
  onDecide: (response: PermissionDecision, message?: string) => void
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const noteId = createUniqueId()
  const diffs = createMemo(() => permissionDiffs(props.request))
  const guarded = createMemo(() => Boolean(guardReason(props.request)))
  // desktop control always carries a warning; there "always" is one application until Praex restarts
  const desktop = createMemo(() => props.request.permission === "desktop" || props.request.permission === "desktop_act")
  const canAlways = createMemo(() => (!guarded() || desktop()) && props.request.always.length > 0)
  const [expanded, setExpanded] = createSignal<{ id: string; files: string[] }>()
  const [note, setNote] = createSignal("")
  // Every file starts open: the change is what the user is being asked to approve.
  const open = () => {
    const value = expanded()
    if (value?.id === props.request.id) return value.files
    return diffs().map((entry) => entry.file)
  }

  // The title says what will happen ("Run this command?"); a tool without its own title names the tool.
  const title = () => {
    const key = `permission.prompt.title.${props.request.permission}`
    const value = language.t(key as Parameters<typeof language.t>[0])
    if (value !== key) return value
    return language.t("permission.prompt.title.other", { tool: props.request.permission })
  }

  const decide = (response: PermissionDecision) => {
    if (props.responding) return
    const feedback = response === "reject" ? note().trim() || undefined : undefined
    props.onDecide(response, feedback)
  }

  const keys = (event: KeyboardEvent) => {
    if (event.defaultPrevented || dialog.active) return
    if (event.isComposing || event.keyCode === 229) return
    if (isEditablePermissionTarget(event.target)) return
    if (hasOpenPermissionOverlay(document)) return
    const decision = resolvePermissionKey({
      key: event.key,
      keyCode: event.keyCode,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      isComposing: event.isComposing,
      repeat: event.repeat,
      guarded: guarded(),
      canAlways: canAlways(),
    })
    if (!decision) return
    event.preventDefault()
    event.stopPropagation()
    decide(decision)
  }

  let root: HTMLDivElement | undefined
  onMount(() => {
    // Listen at document level while the permission dock is active so single-key shortcuts work
    // even after scrolling the transcript, while editable inputs, popovers, and modal dialogs stay protected.
    makeEventListener(document, "keydown", keys)
  })

  // Re-focus whenever the active permission request changes (not only on mount) so a queued
  // guard-flagged prompt after a benign one starts focused on "Deny", not "Allow once",
  // without stealing focus from controls outside the dock.
  createEffect(
    on(
      () => props.request.id,
      () => {
        setNote("")
        const first = guarded() ? "permission-deny" : "permission-allow-once"
        requestAnimationFrame(() => {
          if (!root || !shouldAutoFocusPermissionDock(document.activeElement, document.body, root)) return
          root.querySelector<HTMLButtonElement>(`[data-action="${first}"]`)?.focus({ preventScroll: true })
        })
      },
    ),
  )

  return (
    <DockPrompt
      kind="permission"
      ref={(el) => (root = el)}
      header={
        <div data-slot="permission-heading" role="heading" aria-level="2">
          <Show when={guarded()}>
            <span data-slot="permission-icon">
              <Icon name="warning" size="normal" />
            </span>
          </Show>
          <div data-slot="permission-header-title">{title()}</div>
        </div>
      }
      footer={
        <>
          <div data-slot="permission-footer-hint" aria-hidden="true">
            {language.t(guarded() ? "permission.prompt.keys.guard" : "permission.prompt.keys")}
          </div>
          <div data-slot="permission-footer-actions">
            <Button
              variant="ghost"
              size="normal"
              data-action="permission-deny"
              aria-keyshortcuts="Escape 3 n"
              onClick={() => decide("reject")}
              disabled={props.responding}
            >
              <span>{language.t("ui.permission.deny")}</span>
              <kbd data-slot="permission-key" aria-hidden="true">
                3
              </kbd>
            </Button>
            {/* an "always" never covers what the guard flagged, so it is not offered there; nor when it would save
                nothing (5 Dec: a web fetch of an unusual URL) */}
            <Show when={canAlways()}>
              <Button
                variant="secondary"
                size="normal"
                data-action="permission-allow-always"
                aria-keyshortcuts="2 a"
                onClick={() => decide("always")}
                disabled={props.responding}
              >
                <span>
                  {language.t("ui.permission.allowAlways")}
                  {desktop() ? `: ${props.request.always[0]}` : ""}
                </span>
                <kbd data-slot="permission-key" aria-hidden="true">
                  2
                </kbd>
              </Button>
            </Show>
            <Button
              variant="primary"
              size="normal"
              data-action="permission-allow-once"
              aria-keyshortcuts={guarded() ? "Enter" : "Enter 1 y"}
              onClick={() => decide("once")}
              disabled={props.responding}
            >
              <span>{language.t("ui.permission.allowOnce")}</span>
              <Show when={!guarded()}>
                <kbd data-slot="permission-key" aria-hidden="true">
                  1
                </kbd>
              </Show>
            </Button>
          </div>
        </>
      }
    >
      <Show when={guardReason(props.request)}>
        {(reason) => (
          <div data-slot="permission-hint" data-variant="guard">
            {reason()}
          </div>
        )}
      </Show>

      {/* What will run or be touched: code style, wraps, scrolls on its own when it is very long.
          An edit shows its diff instead, which already names the file. */}
      <Show when={props.request.patterns.length > 0 && diffs().length === 0}>
        <div data-slot="permission-patterns">
          <For each={props.request.patterns}>
            {(pattern) => (
              <pre data-slot="permission-command">
                <code>{pattern}</code>
              </pre>
            )}
          </For>
        </div>
      </Show>

      <Show when={diffs().length > 0}>
        <div data-slot="permission-diffs">
          <Accordion
            multiple
            data-scope="apply-patch"
            style={{ "--sticky-accordion-offset": "0px" }}
            value={open()}
            onChange={(value) =>
              setExpanded({ id: props.request.id, files: Array.isArray(value) ? value : value ? [value] : [] })
            }
          >
            <For each={diffs()}>{(entry) => <PermissionDiff entry={entry} />}</For>
          </Accordion>
        </div>
      </Show>

      <div data-slot="permission-note">
        <label for={noteId} class="sr-only">
          {language.t("permission.prompt.note.label")}
        </label>
        <input
          id={noteId}
          type="text"
          autocomplete="off"
          data-slot="permission-note-input"
          placeholder={language.t("permission.prompt.note.placeholder")}
          value={note()}
          disabled={props.responding}
          onInput={(event) => setNote(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229) return
            if (event.key === "Escape") {
              event.preventDefault()
              event.stopPropagation()
              setNote("")
              event.currentTarget.blur()
              root?.querySelector<HTMLButtonElement>('[data-action="permission-deny"]')?.focus({ preventScroll: true })
              return
            }
            if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
              event.preventDefault()
              event.stopPropagation()
              if (note().trim()) decide("reject")
            }
          }}
        />
      </div>
    </DockPrompt>
  )
}
