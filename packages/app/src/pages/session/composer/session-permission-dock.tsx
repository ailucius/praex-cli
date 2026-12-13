import { createEffect, createMemo, createSignal, For, on, onMount, Show } from "solid-js"
import { Dynamic } from "solid-js/web"
import { makeEventListener } from "@solid-primitives/event-listener"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import { getDirectory, getFilename } from "@opencode-ai/core/util/path"
import { Accordion } from "@opencode-ai/ui/accordion"
import { Button } from "@opencode-ai/ui/button"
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
  onDecide: (response: "once" | "always" | "reject") => void
}) {
  const language = useLanguage()
  const diffs = createMemo(() => permissionDiffs(props.request))
  const [expanded, setExpanded] = createSignal<{ id: string; files: string[] }>()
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

  const keys = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.key !== "Escape") return
    event.preventDefault()
    event.stopPropagation()
    if (props.responding) return
    props.onDecide("reject")
  }

  let root: HTMLDivElement | undefined
  onMount(() => {
    if (!root) return
    // Listen on the prompt itself: the session view handles keys further up before delegated handlers run.
    makeEventListener(root, "keydown", keys)
  })

  // Re-focus whenever the active permission request changes (not only on mount) so a queued
  // guard-flagged prompt after a benign one starts focused on "Deny", not "Allow once".
  createEffect(
    on(
      () => props.request.id,
      () => {
        const first = guardReason(props.request) ? "permission-deny" : "permission-allow-once"
        requestAnimationFrame(() => {
          root?.querySelector<HTMLButtonElement>(`[data-action="${first}"]`)?.focus({ preventScroll: true })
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
          <Show when={guardReason(props.request)}>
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
            {language.t(guardReason(props.request) ? "permission.prompt.keys.guard" : "permission.prompt.keys")}
          </div>
          <div data-slot="permission-footer-actions">
            <Button
              variant="ghost"
              size="normal"
              data-action="permission-deny"
              aria-keyshortcuts="Escape"
              onClick={() => props.onDecide("reject")}
              disabled={props.responding}
            >
              {language.t("ui.permission.deny")}
            </Button>
            {/* an "always" never covers what the guard flagged, so it is not offered there; nor when it would save
                nothing (5 Dec: a web fetch of an unusual URL) */}
            <Show when={!guardReason(props.request) && props.request.always.length > 0}>
              <Button
                variant="secondary"
                size="normal"
                data-action="permission-allow-always"
                onClick={() => props.onDecide("always")}
                disabled={props.responding}
              >
                {language.t("ui.permission.allowAlways")}
              </Button>
            </Show>
            <Button
              variant="primary"
              size="normal"
              data-action="permission-allow-once"
              aria-keyshortcuts="Enter"
              onClick={() => props.onDecide("once")}
              disabled={props.responding}
            >
              {language.t("ui.permission.allowOnce")}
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
    </DockPrompt>
  )
}
