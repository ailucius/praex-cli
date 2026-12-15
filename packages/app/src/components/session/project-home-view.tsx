import { createMemo, For, type JSX, Match, onMount, Show, Switch } from "solid-js"
import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router"
import { DateTime } from "luxon"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { getFilename } from "@opencode-ai/core/util/path"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"
import { Icon } from "@opencode-ai/ui/icon"
import { WorkingMark } from "@opencode-ai/ui/working-mark"
import { useDirectoryPicker } from "@/components/directory-picker"
import { useLayout } from "@/context/layout"
import { useLanguage } from "@/context/language"
import { usePrompt } from "@/context/prompt"
import { useSDK } from "@/context/sdk"
import { useServer } from "@/context/server"
import { useServerSync } from "@/context/server-sync"
import { useSync } from "@/context/sync"
import { useTabs } from "@/context/tabs"
import { useAttentionDirectories, useMinuteClock, useUnreviewed, useUnseen } from "@/hooks/use-session-attention"
import { displayName } from "@/pages/layout/helpers"
import { useChatDirectory } from "@/utils/chat-workspace"
import { carryDraft, chipOptions, isHomeDirectory, projectFolders } from "@/utils/session-folder"
import { pathKey } from "@/utils/path-key"
import { type AttentionItem, pickUpSessions } from "@/utils/session-attention"
import { sessionTitle } from "@/utils/session-title"
import { PROJECT_STARTERS } from "./project-starters"

const PICK_UP_LIMIT = 4

/** The open projects a person can pick, and the project the current folder belongs to. */
export function useHomeProjects() {
  const layout = useLayout()
  const sdk = useSDK()
  const chatDir = useChatDirectory()
  const server = useServer()
  const serverSync = useServerSync()
  const params = useParams()
  const navigate = useNavigate()
  const language = useLanguage()
  const pickDirectory = useDirectoryPicker()

  const prompt = usePrompt()
  const tabs = useTabs()
  const sync = useSync()
  const [search] = useSearchParams<{ draftId?: string }>()

  const home = createMemo(() => serverSync().data.path.home || undefined)
  const projects = createMemo(() => projectFolders(layout.projects.list(), { home: home(), chat: chatDir() }))
  // a session with no messages yet moves when another folder is picked; one with messages starts a new one there
  const moving = createMemo(() => !params.id || (sync().data.message[params.id]?.length ?? 0) === 0)
  const current = createMemo(() => {
    const key = pathKey(sdk().directory)
    return projects().find(
      (project) => pathKey(project.worktree) === key || project.sandboxes?.some((dir) => pathKey(dir) === key),
    )
  })
  const name = createMemo(() => {
    const project = current()
    return project ? displayName(project) : getFilename(sdk().directory)
  })
  // the same steps as the composer's project picker (session-composer-region.tsx selectProject). Home is a
  // folder, not a project: it opens home's new-session page without adding home to the project list.
  const select = (worktree: string) => {
    const atHome = isHomeDirectory(worktree, home())
    const here = atHome
      ? isHomeDirectory(sdk().directory, home())
      : pathKey(worktree) === pathKey(current()?.worktree ?? "")
    if (here && !params.id) return
    if (!atHome) {
      layout.projects.open(worktree)
      server.projects.touch(worktree)
    }
    // a draft tab keeps its own prompt: only its folder changes (as the composer's picker does)
    if (search.draftId) {
      tabs.updateDraft(search.draftId, { server: server.key, directory: worktree })
      return
    }
    // moving a new session: the typed text and images go along to the other folder's composer
    const draft = moving() ? carryDraft(prompt.current()) : undefined
    if (draft) {
      prompt.set(draft, prompt.cursor(), { dir: base64Encode(worktree) })
      prompt.reset()
    }
    navigate(`/${base64Encode(worktree)}/session`)
  }
  const openFolder = () => {
    if (!server.current) return
    pickDirectory({
      server: server.current,
      title: language.t("command.project.open"),
      onSelect: (result) => {
        const directory = Array.isArray(result) ? result[0] : result
        if (directory) select(directory)
      },
    })
  }
  return { home, projects, current, name, moving, select, openFolder }
}

export type PickerItem = { kind: "home" | "project"; worktree: string; name: string; current: boolean }

/** A menu of home and the open projects plus "Open folder"; picking one opens its new-session page. */
export function ProjectPickerMenu(props: {
  items: PickerItem[]
  /** A label over the list, when picking does something other than opening the folder's new-session page. */
  heading?: string
  onSelect: (worktree: string) => void
  onOpenFolder: () => void
  triggerClass: string
  triggerLabel: string
  action: string
  placement?: "bottom-start" | "top-start"
  children: JSX.Element
}) {
  const language = useLanguage()
  return (
    <DropdownMenu placement={props.placement ?? "bottom-start"}>
      <DropdownMenu.Trigger
        as="button"
        type="button"
        data-action={props.action}
        data-shrink=""
        class={props.triggerClass}
        aria-label={props.triggerLabel}
      >
        {props.children}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content class="min-w-[220px] max-h-[320px] overflow-y-auto">
          <DropdownMenu.Group>
            <Show when={props.heading}>
              <DropdownMenu.GroupLabel>{props.heading}</DropdownMenu.GroupLabel>
            </Show>
            <For each={props.items}>
              {(item) => (
                <DropdownMenu.Item
                  onSelect={() => props.onSelect(item.worktree)}
                  data-action="home-project-option"
                  data-kind={item.kind}
                >
                  <Icon name="folder" size="small" class="shrink-0 text-icon-base" />
                  <DropdownMenu.ItemLabel>{item.name}</DropdownMenu.ItemLabel>
                  <Show when={item.kind === "home"}>
                    <span class="text-12-regular text-text-weak">{language.t("composer.folder.home")}</span>
                  </Show>
                  <Show when={item.current}>
                    <Icon name="check-small" size="small" class="ml-auto shrink-0 text-icon-base" />
                  </Show>
                </DropdownMenu.Item>
              )}
            </For>
          </DropdownMenu.Group>
          <Show when={props.items.length > 0}>
            <DropdownMenu.Separator />
          </Show>
          <DropdownMenu.Item onSelect={props.onOpenFolder} data-action="home-project-open-folder">
            <Icon name="folder-add-left" size="small" class="shrink-0 text-icon-base" />
            <DropdownMenu.ItemLabel>{language.t("home.code.openFolder")}</DropdownMenu.ItemLabel>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu>
  )
}

/**
 * 5 Dec: the project home (Code, a folder open, no session yet). The headline names the project and is
 * its picker; under it, the sessions of this project that need the person or ran lately. The composer is
 * the page's docked composer, pinned at the bottom (pages/session.tsx).
 */
export function ProjectHomeView() {
  const sdk = useSDK()
  const language = useLanguage()
  const prompt = usePrompt()
  const serverSync = useServerSync()
  const home = useHomeProjects()
  const unseen = useUnseen()
  const unreviewed = useUnreviewed()
  const now = useMinuteClock()

  const start = (text: string) => {
    prompt.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
    requestAnimationFrame(() => {
      const editor = document.querySelector<HTMLElement>(
        '[data-component="session-prompt-dock"] [contenteditable="true"]',
      )
      editor?.focus()
    })
  }

  // the folder's own store is open already; its sandboxes show what is loaded
  const directories = createMemo(() => {
    const project = home.current()
    const list = project ? [project.worktree, ...(project.sandboxes ?? [])] : [sdk().directory]
    if (!list.some((dir) => pathKey(dir) === pathKey(sdk().directory))) list.push(sdk().directory)
    return list.map((directory) => ({ directory, bootstrap: pathKey(directory) === pathKey(sdk().directory) }))
  })
  const attention = useAttentionDirectories(directories)
  const rows = createMemo(() =>
    pickUpSessions({ directories: attention(), unseen, unreviewed, now: now(), limit: PICK_UP_LIMIT }),
  )

  onMount(() => {
    void serverSync()
      .project.loadSessions(sdk().directory)
      .catch(() => {})
  })

  const headline = createMemo(() => {
    const parts = language.t("home.project.title", { project: "\u0000" }).split("\u0000")
    return { before: parts[0] ?? "", after: parts.slice(1).join("") }
  })

  return (
    <div
      class="size-full overflow-y-auto"
      data-component="project-home"
      style={{
        background: "linear-gradient(color-mix(in srgb, var(--accent-base) 4%, transparent), transparent 240px)",
      }}
    >
      <div class="min-h-full flex flex-col items-center justify-center px-6 pt-12 pb-6">
        <div class="w-full max-w-[680px] flex flex-col gap-7">
          <h1
            data-slot="home-headline"
            class="m-0 text-[40px] leading-[1.15] font-normal text-text-strong [text-wrap:balance]"
            style={{ "font-family": "'Marcellus', serif" }}
          >
            {headline().before}
            <ProjectPickerMenu
              items={
                chipOptions({
                  directory: sdk().directory,
                  home: home.home(),
                  projects: home.projects(),
                  hasMessages: false,
                }).items
              }
              onSelect={home.select}
              onOpenFolder={home.openFolder}
              action="home-project-picker"
              triggerLabel={language.t("home.project.choose")}
              triggerClass="inline-flex items-baseline gap-1.5 p-0 border-0 bg-transparent [font:inherit] text-text-interactive-base cursor-pointer rounded-md outline-none hover:opacity-85 focus-visible:shadow-[var(--focus-ring)]"
            >
              <span>{home.name()}</span>
              <svg
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M4 6l4 4 4-4" />
              </svg>
            </ProjectPickerMenu>
            {headline().after}
          </h1>

          <div
            class="flex flex-wrap items-center gap-2"
            role="group"
            aria-label={language.t("home.project.starters")}
            data-component="home-starters"
          >
            <For each={PROJECT_STARTERS}>
              {(starter) => (
                <button
                  type="button"
                  data-action="home-project-starter"
                  data-starter={starter.id}
                  class="min-h-8 py-1 px-3.5 rounded-full border border-border-weak-base bg-transparent text-[13px] text-text-weak transition-colors duration-150 hover:bg-surface-raised-base-hover hover:text-text-strong outline-none focus-visible:shadow-[var(--focus-ring)] cursor-pointer"
                  onClick={() => start(starter.text)}
                >
                  {language.t(starter.key)}
                </button>
              )}
            </For>
          </div>

          <Show when={rows().length > 0}>
            <section class="flex flex-col" aria-labelledby="home-pickup-label" data-component="home-pickup">
              <h2 id="home-pickup-label" class="m-0 pb-2 text-[12.5px] font-semibold text-text-weak">
                {language.t("home.pickup.title")}
              </h2>
              <ul class="m-0 p-0 list-none flex flex-col border-b border-border-weak-base">
                <For each={rows()}>{(item) => <PickUpRow item={item} now={now()} />}</For>
              </ul>
            </section>
          </Show>
        </div>
      </div>
    </div>
  )
}

function PickUpRow(props: { item: AttentionItem; now: number }) {
  const language = useLanguage()
  const title = createMemo(() => sessionTitle(props.item.session.title) || language.t("sidebar.chat.untitled"))
  const href = createMemo(() => `/${base64Encode(props.item.session.directory)}/session/${props.item.session.id}`)
  const relative = createMemo(
    () =>
      DateTime.fromMillis(Math.min(props.item.session.time.updated ?? props.item.session.time.created, props.now))
        .setLocale(language.intl())
        .toRelative({ base: DateTime.fromMillis(props.now) }) ?? "",
  )
  const reason = createMemo(() => {
    switch (props.item.kind) {
      case "question":
        return language.t("home.pickup.question")
      case "permission":
        return language.t("home.pickup.permission")
      case "error":
        return language.t("home.pickup.error")
      case "finished":
        return language.t("home.pickup.finished")
      case "unreviewed":
        return language.t("home.pickup.unreviewed")
      case "working":
        return language.t("home.pickup.working")
    }
    // 5 Dec: this fork fills the session's file counts only when a turn is rolled back (session/revert.ts);
    // every finished turn resets them to zero, so a count here would describe undone changes.
    if (props.item.session.revert) return language.t("home.pickup.rolledBack", { time: relative() })
    return language.t("home.pickup.recent", { time: relative() })
  })
  const flagged = () => props.item.kind !== "working" && props.item.kind !== "recent"

  return (
    <li class="flex">
      <A
        href={href()}
        data-action="home-pickup-row"
        data-kind={props.item.kind}
        class="flex w-full min-w-0 min-h-12 items-center gap-3 py-1 border-t border-border-weak-base text-text-strong no-underline outline-none rounded-[2px] hover:bg-surface-raised-base-hover focus-visible:shadow-[var(--focus-ring)]"
      >
        <span class="flex w-3 shrink-0 justify-center" aria-hidden="true">
          <Switch>
            <Match when={props.item.kind === "working"}>
              <WorkingMark class="text-[13px]" />
            </Match>
            <Match when={flagged()}>
              <span class="size-2 rounded-full" style={{ background: "var(--accent-base)" }} />
            </Match>
          </Switch>
        </span>
        <span class="min-w-0 flex-1 truncate font-semibold">{title()}</span>
        <span class="shrink-0 max-w-[50%] truncate text-text-weak">{reason()}</span>
        <Icon name="chevron-right" size="small" class="shrink-0 text-icon-base" />
      </A>
    </li>
  )
}
