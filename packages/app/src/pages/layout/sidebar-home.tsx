import { type Session } from "@opencode-ai/sdk/v2/client"
import { LOW_ALLOWANCE, useAllowanceText, usePraexAccountRefresh } from "@/components/praex-account"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { getFilename } from "@opencode-ai/core/util/path"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Mark, Wordmark } from "@opencode-ai/ui/logo"
import { Spinner } from "@opencode-ai/ui/spinner"
import { WorkingMark } from "@opencode-ai/ui/working-mark"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { A, useNavigate, useParams } from "@solidjs/router"
import { type Accessor, createEffect, createMemo, createSignal, For, type JSX, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { openPraexSignIn } from "@/components/praex-sign-in-card"
import { type LocalProject, useLayout } from "@/context/layout"
import { useLanguage } from "@/context/language"
import { useNotification } from "@/context/notification"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { decode64 } from "@/utils/base64"
import { Persist, persisted } from "@/utils/persist"
import { folderTag, isHomeDirectory, projectFolders } from "@/utils/session-folder"
import { isPlaceholderTitle, sessionTitle } from "@/utils/session-title"
import { showToast } from "@/utils/toast"
import { recentFolders, recentLoads, recentRows, roots, sortedRootSessions } from "./helpers"
import { useAttentionDirectories } from "@/hooks/use-session-attention"
import { pathKey } from "@/utils/path-key"
import { type AttentionItem, waitingRoots, waitingSessions, withElsewhere } from "@/utils/session-attention"
import { liveWaiting, liveWorking } from "@/utils/session-live"

const RECENTS_SHOWN = 10
const PROJECT_SHOWN = 5
const PAGE = 40

const ROW =
  "group/row relative flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 text-left text-13-regular text-text-base outline-none transition-colors duration-150 hover:bg-surface-raised-base-hover hover:text-text-strong focus-visible:shadow-xs-border-focus"
const ROW_ACTIVE = "bg-surface-base-active text-text-strong hover:bg-surface-base-active"
const SECTION = "flex h-7 items-center justify-between pl-2.5 pr-1 text-12-medium text-text-weaker select-none"
const HINT =
  "shrink-0 text-12-regular text-text-weaker opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-visible/row:opacity-100"

export type SidebarHomeProps = {
  mobile?: boolean
  chatDirectory: Accessor<string | undefined>
  /** The server's home folder: where New session starts. */
  homeDirectory: Accessor<string | undefined>
  projects: Accessor<LocalProject[]>
  newChatKeybind: Accessor<string | undefined>
  searchKeybind: Accessor<string | undefined>
  settingsKeybind: Accessor<string | undefined>
  onNewChat: () => void
  onSearch: () => void
  onOpenFolder: () => void
  onNewProjectSession: (worktree: string) => void
  onCloseProject: (worktree: string) => void
  onOpenSettings: () => void
  onOpenHelp: () => void
  onDownloadApps: () => void
  /**
   * Below Projects: sessions from other devices (Remote Control). Owned by the
   * Remote Control work; render nothing until it lands.
   */
  renderRemoteSessions?: () => JSX.Element
}

// Pinned chats: a per-device convenience, kept in the app's own storage.
function usePins() {
  const [pins, setPins] = persisted(Persist.global("sidebar.pinned-chats"), createStore({ ids: [] as string[] }))
  const has = (id: string) => pins.ids.includes(id)
  const toggle = (id: string) =>
    setPins("ids", (ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [id, ...ids]))
  return { has, toggle }
}

/** Load a directory's root sessions into its store and keep at least `limit` of them. */
function useSessionList(directory: Accessor<string | undefined>, enabled: Accessor<boolean>, limit: number) {
  const serverSync = useServerSync()
  const [loading, setLoading] = createSignal(true)
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 60_000)
  onCleanup(() => clearInterval(timer))

  const store = createMemo(() => {
    const dir = directory()
    if (!dir || !enabled()) return
    const [value, set] = serverSync().child(dir)
    return { dir, value, set }
  })
  createEffect(
    on(
      () => store()?.dir,
      (dir) => {
        const item = store()
        if (!dir || !item) return
        if ((item.value.limit ?? 0) < limit) item.set("limit", limit)
        setLoading(true)
        void serverSync()
          .project.loadSessions(dir)
          .catch(() => {})
          .finally(() => setLoading(false))
      },
    ),
  )
  const sessions = createMemo(() => {
    const item = store()
    if (!item) return [] as Session[]
    return sortedRootSessions(item.value, now())
  })
  const hasMore = createMemo(() => (store()?.value.sessionTotal ?? 0) > sessions().length)
  const loadMore = () => {
    const item = store()
    if (!item) return
    item.set("limit", (value) => (value ?? 0) + PAGE)
    void serverSync().project.loadSessions(item.dir)
  }
  return { sessions, loading, hasMore, loadMore }
}

/**
 * 15 Dec: the one Recent list. Loads the root sessions of several folders (home, the old chat folder, the open
 * projects) into their stores, keeping at least `limit` of each, and merges them newest first with a folder tag.
 */
function useRecentSessions(
  directories: Accessor<string[]>,
  context: Accessor<{ home?: string; chat?: string; projects: LocalProject[] }>,
  limit: number,
) {
  const serverSync = useServerSync()
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 60_000)
  onCleanup(() => clearInterval(timer))
  // a folder counts as loaded only after a load succeeds, so one that failed is tried again on the next load
  const [state, setState] = createStore({ loaded: [] as string[], pending: [] as string[], settled: false })
  const key = (dir: string) => pathKey(dir) as string
  const storeOf = (dir: string) => serverSync().child(dir, { bootstrap: false })[0]
  const mayHaveMore = (dir: string) => {
    const store = storeOf(dir)
    return (store.sessionTotal ?? 0) > roots(store).length
  }
  const plan = () =>
    recentLoads({
      folders: directories().map(key),
      loaded: new Set(state.loaded),
      pending: new Set(state.pending),
      hasMore: (dir) => mayHaveMore(directories().find((item) => key(item) === dir) ?? dir),
    })
  const fetch = (dirs: string[], grow: boolean) => {
    for (const dir of dirs) {
      const [store, set] = serverSync().child(dir, { bootstrap: false })
      if (grow) set("limit", (value) => (value ?? 0) + PAGE)
      else if ((store.limit ?? 0) < limit) set("limit", limit)
      setState("pending", (list) => [...list, key(dir)])
      void serverSync()
        .project.loadSessions(dir)
        .catch(() => false)
        .then((ok) => {
          setState("settled", true)
          setState("pending", (list) => list.filter((item) => item !== key(dir)))
          if (ok) setState("loaded", (list) => (list.includes(key(dir)) ? list : [...list, key(dir)]))
        })
    }
  }
  const byKey = (keys: string[]) => directories().filter((dir) => keys.includes(key(dir)))
  createEffect(on(directories, () => fetch(byKey(plan().first), false)))
  const loading = createMemo(() => !state.settled || state.pending.length > 0)
  const stores = createMemo(() => directories().map(storeOf))
  const rows = createMemo(() => recentRows({ stores: stores(), now: now(), ...context() }))
  // Show more is offered while a folder may hold more, or one has not loaded yet (a failed load is retried)
  const hasMore = createMemo(() => {
    const next = plan()
    return next.first.length > 0 || next.more.length > 0
  })
  const loadMore = () => {
    const next = plan()
    fetch(byKey(next.first), false)
    fetch(byKey(next.more), true)
  }
  return { rows, loading, hasMore, loadMore }
}

function usePraexAccount() {
  const serverSync = useServerSync()
  const serverSDK = useServerSDK()
  const dialog = useDialog()
  const language = useLanguage()
  const provider = createMemo(() => serverSync().data.provider.all.get("praex-cloud"))
  const signedIn = createMemo(() => (provider()?.options as Record<string, unknown> | undefined)?.signedIn === true)
  const signIn = () => openPraexSignIn(dialog)
  const signOut = async () => {
    await serverSDK()
      .client.auth.remove({ providerID: "praex-cloud" })
      .then(() => serverSDK().client.global.dispose())
      .catch((err: unknown) => {
        showToast({
          title: language.t("common.requestFailed"),
          description: err instanceof Error ? err.message : String(err),
        })
      })
  }
  // 10-22: email, plan and today's allowance under the account button (it said only "Signed in")
  const info = usePraexAccountRefresh()
  const text = useAllowanceText()
  const detail = createMemo(() => {
    const value = info.account()
    if (!signedIn() || !value?.signedIn) return undefined
    return {
      name: value.email,
      line:
        value.left !== undefined && value.left < LOW_ALLOWANCE
          ? `${text.plan(value.plan)} · ${text.short(value.left)}`
          : text.plan(value.plan),
      low: value.left !== undefined && value.left < LOW_ALLOWANCE,
    }
  })
  return { available: () => !!provider(), signedIn, signIn, signOut, detail }
}

/**
 * The sidebar: app menu, New session, Search, Needs you, Pinned, Recent (sessions in home, old chats and
 * open projects, newest first, each with its folder tag), Projects (folders with their sessions nested),
 * account at the bottom.
 */
export function SidebarHome(props: SidebarHomeProps) {
  const language = useLanguage()
  const params = useParams()
  const account = usePraexAccount()

  const currentDir = createMemo(() => (params.dir ? (decode64(params.dir) ?? "") : ""))
  const onNewHomeRoute = createMemo(() => isHomeDirectory(currentDir(), props.homeDirectory()) && !params.id)

  // the chat workspace and home are never projects (their sessions are in Recents), nor is the filesystem root
  const projects = createMemo(() =>
    projectFolders(props.projects(), { home: props.homeDirectory(), chat: props.chatDirectory() }),
  )

  const pins = usePins()

  // Recent: home, the old chat folder and every open project with its worktrees, newest first; Projects
  // below for browsing
  const recentDirectories = createMemo(() =>
    recentFolders({ home: props.homeDirectory(), chat: props.chatDirectory(), projects: projects() }),
  )
  const recents = useRecentSessions(
    recentDirectories,
    () => ({ home: props.homeDirectory(), chat: props.chatDirectory(), projects: projects() }),
    PAGE,
  )
  const pinned = createMemo(() => recents.rows().filter((row) => pins.has(row.session.id)))
  const unpinned = createMemo(() => recents.rows().filter((row) => !pins.has(row.session.id)))
  const [recentsExpanded, setRecentsExpanded] = createSignal(false)
  const shownRecents = createMemo(() => (recentsExpanded() ? unpinned() : unpinned().slice(0, RECENTS_SHOWN)))
  const recentsHaveMore = createMemo(
    () => (!recentsExpanded() && unpinned().length > RECENTS_SHOWN) || (recentsExpanded() && recents.hasMore()),
  )

  const accountMenu = (placement: "bottom" | "top") => (
    <DropdownMenu.Portal>
      <DropdownMenu.Content class={placement === "bottom" ? "mt-1 min-w-[220px]" : "mb-1 min-w-[220px]"}>
        <DropdownMenu.Item onSelect={props.onOpenSettings}>
          <DropdownMenu.ItemLabel>{language.t("sidebar.settings")}</DropdownMenu.ItemLabel>
        </DropdownMenu.Item>
        <DropdownMenu.Item onSelect={props.onOpenHelp}>
          <DropdownMenu.ItemLabel>{language.t("sidebar.account.help")}</DropdownMenu.ItemLabel>
        </DropdownMenu.Item>
        <DropdownMenu.Item onSelect={props.onDownloadApps}>
          <DropdownMenu.ItemLabel>{language.t("sidebar.account.download")}</DropdownMenu.ItemLabel>
        </DropdownMenu.Item>
        <Show when={account.available()}>
          <DropdownMenu.Separator />
          <Show
            when={account.signedIn()}
            fallback={
              <DropdownMenu.Item onSelect={account.signIn}>
                <DropdownMenu.ItemLabel>{language.t("praex.signin.action")}</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
            }
          >
            <DropdownMenu.Item onSelect={() => void account.signOut()}>
              <DropdownMenu.ItemLabel>{language.t("sidebar.account.signOut")}</DropdownMenu.ItemLabel>
            </DropdownMenu.Item>
          </Show>
        </Show>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  )

  return (
    <div
      data-component="sidebar-home"
      class="flex h-full w-full min-w-0 flex-col bg-background-base"
      classList={{ "border-r border-border-weaker-base": !props.mobile }}
    >
      <div class="shrink-0 flex items-center justify-between gap-2 px-2 pt-2">
        <DropdownMenu>
          <DropdownMenu.Trigger
            as="button"
            type="button"
            data-action="app-menu"
            class="flex h-9 max-w-full items-center gap-2 rounded-md px-2 text-left outline-none transition-colors hover:bg-surface-raised-base-hover focus-visible:shadow-xs-border-focus data-[expanded]:bg-surface-base-active"
            aria-label={language.t("sidebar.account.menu")}
          >
            <Mark class="w-5 shrink-0" />
            <Wordmark class="h-[10px] w-auto shrink-0 text-text-strong" />
            <Icon name="chevron-down" size="small" class="shrink-0 text-icon-weak" />
          </DropdownMenu.Trigger>
          {accountMenu("bottom")}
        </DropdownMenu>
      </div>

      <div class="shrink-0 flex flex-col gap-px px-2 pt-2 pb-1">
        <button
          type="button"
          data-action="chat-new"
          class={`${ROW} ${onNewHomeRoute() ? ROW_ACTIVE : ""}`}
          onClick={props.onNewChat}
        >
          <Icon name="new-session" size="small" class="shrink-0 text-icon-base" />
          <span class="flex-1 truncate">{language.t("sidebar.chat.new")}</span>
          <Show when={!props.mobile && props.newChatKeybind()}>
            {(keybind) => <span class={HINT}>{keybind()}</span>}
          </Show>
        </button>
        <button type="button" data-action="chat-search" class={ROW} onClick={props.onSearch}>
          <Icon name="magnifying-glass" size="small" class="shrink-0 text-icon-base" />
          <span class="flex-1 truncate">{language.t("sidebar.search")}</span>
          <Show when={!props.mobile && props.searchKeybind()}>
            {(keybind) => <span class={HINT}>{keybind()}</span>}
          </Show>
        </button>
      </div>

      <div class="flex-1 min-h-0 overflow-y-auto px-2 pb-3 [scrollbar-gutter:stable]">
        <NeedsYouSection projects={projects} chatDirectory={props.chatDirectory} homeDirectory={props.homeDirectory} />
        <Show when={pinned().length > 0}>
          <section aria-labelledby="sidebar-pinned-label" class="pt-3">
            <div class={SECTION}>
              <h2 id="sidebar-pinned-label" class="text-12-medium">
                {language.t("sidebar.pinned")}
              </h2>
            </div>
            <ul class="flex flex-col gap-px">
              <For each={pinned()}>
                {(row) => (
                  <SessionRow
                    session={row.session}
                    tag={row.tag}
                    pinned
                    onTogglePin={() => pins.toggle(row.session.id)}
                  />
                )}
              </For>
            </ul>
          </section>
        </Show>
        <section aria-labelledby="sidebar-recents-label" class="pt-3">
          <div class={SECTION}>
            <h2 id="sidebar-recents-label" class="text-12-medium">
              {language.t("sidebar.recents")}
            </h2>
          </div>
          <Show
            when={unpinned().length > 0}
            fallback={
              <Show
                when={!recents.loading()}
                fallback={
                  <div class="flex h-8 items-center gap-2 px-2 text-12-regular text-text-weak" aria-live="polite">
                    <Spinner class="size-3" />
                    {language.t("sidebar.chats.loading")}
                  </div>
                }
              >
                <p class="px-2 text-12-regular text-text-weak">{language.t("sidebar.chats.empty")}</p>
              </Show>
            }
          >
            <ul class="flex flex-col gap-px" data-component="sidebar-chat-list">
              <For each={shownRecents()}>
                {(row) => (
                  <SessionRow
                    session={row.session}
                    tag={row.tag}
                    pinned={false}
                    onTogglePin={() => pins.toggle(row.session.id)}
                  />
                )}
              </For>
            </ul>
            <Show when={recentsHaveMore()}>
              <button
                type="button"
                data-action="recents-more"
                class={`${ROW} text-text-weak`}
                onClick={() => {
                  if (!recentsExpanded()) return setRecentsExpanded(true)
                  recents.loadMore()
                }}
              >
                <span class="flex-1 truncate">{language.t("sidebar.showMore")}</span>
              </button>
            </Show>
          </Show>
        </section>
        <section aria-labelledby="sidebar-projects-label" class="pt-3">
          <div class={SECTION}>
            <h2 id="sidebar-projects-label" class="text-12-medium">
              {language.t("sidebar.projects")}
            </h2>
            <Tooltip value={language.t("sidebar.projects.open")} placement="right">
              <IconButton
                icon="plus-small"
                variant="ghost"
                size="small"
                class="size-6"
                data-action="project-add"
                onClick={props.onOpenFolder}
                aria-label={language.t("sidebar.projects.open")}
              />
            </Tooltip>
          </div>
          <Show
            when={projects().length > 0}
            fallback={
              <>
                <p class="px-2 pb-1.5 text-12-regular text-text-weak">{language.t("sidebar.projects.empty")}</p>
                <button
                  type="button"
                  data-action="project-open-folder"
                  class={`${ROW} text-text-weak`}
                  onClick={props.onOpenFolder}
                >
                  <Icon name="folder-add-left" size="small" class="shrink-0 text-icon-weak" />
                  <span class="flex-1 truncate">{language.t("sidebar.projects.open")}</span>
                </button>
              </>
            }
          >
            <ul class="flex flex-col gap-px">
              <For each={projects()}>
                {(project) => (
                  <ProjectRow
                    project={project}
                    currentDir={currentDir()}
                    onNewSession={() => props.onNewProjectSession(project.worktree)}
                    onClose={() => props.onCloseProject(project.worktree)}
                  />
                )}
              </For>
            </ul>
          </Show>
        </section>

        {props.renderRemoteSessions?.()}
      </div>

      <div class="shrink-0 border-t border-border-weaker-base px-2 py-2">
        <DropdownMenu placement="top-start">
          <DropdownMenu.Trigger
            as="button"
            type="button"
            data-action="account-menu"
            class={`${ROW} h-10 data-[expanded]:bg-surface-base-active`}
            aria-label={language.t("sidebar.account.menu")}
          >
            <span
              class="flex size-6 shrink-0 items-center justify-center rounded-full bg-surface-base-active text-12-medium text-text-strong"
              aria-hidden="true"
            >
              P
            </span>
            <span class="flex min-w-0 flex-1 flex-col gap-0.5">
              <span class="truncate text-13-regular text-text-strong" data-slot="account-name">
                {account.detail()?.name ?? language.t("sidebar.account.title")}
              </span>
              <span
                class="truncate text-12-regular"
                classList={{
                  "text-text-weak": !account.detail()?.low,
                  "text-text-warning-base": !!account.detail()?.low,
                }}
                data-slot="account-plan"
              >
                {account.detail()?.line ??
                  (account.signedIn()
                    ? language.t("sidebar.account.signedIn")
                    : language.t("sidebar.account.signedOut"))}
              </span>
            </span>
            <Icon name="settings-gear" size="small" class="shrink-0 text-icon-weak" />
          </DropdownMenu.Trigger>
          {accountMenu("top")}
        </DropdownMenu>
      </div>
    </div>
  )
}

function ProjectRow(props: {
  project: LocalProject
  currentDir: string
  onNewSession: () => void
  onClose: () => void
}) {
  const language = useLanguage()
  const params = useParams()
  const layout = useLayout()
  const name = createMemo(() => props.project.name || getFilename(props.project.worktree))
  const expanded = createMemo(() => props.project.expanded !== false)
  const list = useSessionList(() => props.project.worktree, expanded, PROJECT_SHOWN * 2)
  const [showAll, setShowAll] = createSignal(false)
  const shown = createMemo(() => (showAll() ? list.sessions() : list.sessions().slice(0, PROJECT_SHOWN)))
  const more = createMemo(() => (!showAll() && list.sessions().length > PROJECT_SHOWN) || (showAll() && list.hasMore()))
  const here = createMemo(() => props.currentDir === props.project.worktree && !params.id)
  const toggle = () =>
    expanded() ? layout.projects.collapse(props.project.worktree) : layout.projects.expand(props.project.worktree)

  return (
    <li class="flex flex-col">
      <div class="group/project relative flex items-center">
        <button
          type="button"
          data-action="project-row"
          class={`${ROW} pr-14 ${here() ? ROW_ACTIVE : ""}`}
          onClick={toggle}
          aria-expanded={expanded()}
          title={props.project.worktree}
        >
          <Icon
            name="chevron-right"
            size="small"
            class="shrink-0 text-icon-weak transition-transform duration-150"
            classList={{ "rotate-90": expanded() }}
          />
          <Icon name="folder" size="small" class="shrink-0 text-icon-base" />
          <span class="flex-1 truncate">{name()}</span>
        </button>
        <div class="absolute right-1 flex items-center gap-0.5 opacity-0 transition-opacity group-hover/project:opacity-100 group-focus-within/project:opacity-100 has-[[data-expanded]]:opacity-100">
          <Tooltip value={language.t("sidebar.project.newSession")} placement="top">
            <IconButton
              icon="plus-small"
              variant="ghost"
              size="small"
              class="size-6"
              data-action="project-new-session"
              onClick={props.onNewSession}
              aria-label={language.t("sidebar.project.newSession")}
            />
          </Tooltip>
          <DropdownMenu>
            <DropdownMenu.Trigger
              as={IconButton}
              icon="dot-grid"
              variant="ghost"
              size="small"
              class="size-6"
              aria-label={language.t("common.moreOptions")}
            />
            <DropdownMenu.Portal>
              <DropdownMenu.Content class="mt-1">
                <DropdownMenu.Item onSelect={props.onNewSession}>
                  <DropdownMenu.ItemLabel>{language.t("sidebar.project.newSession")}</DropdownMenu.ItemLabel>
                </DropdownMenu.Item>
                <DropdownMenu.Separator />
                <DropdownMenu.Item onSelect={props.onClose}>
                  <DropdownMenu.ItemLabel>{language.t("sidebar.project.close")}</DropdownMenu.ItemLabel>
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu>
        </div>
      </div>
      <Show when={expanded()}>
        <Show
          when={list.sessions().length > 0}
          fallback={
            <Show when={!list.loading()}>
              <p class="flex h-7 items-center pl-[44px] text-12-regular text-text-weaker">
                {language.t("sidebar.project.noChats")}
              </p>
            </Show>
          }
        >
          <ul class="flex flex-col gap-px">
            <For each={shown()}>{(session) => <SessionRow session={session} indent />}</For>
          </ul>
          <Show when={more()}>
            <button
              type="button"
              class={`${ROW} h-7 pl-[44px] text-text-weak`}
              onClick={() => {
                if (!showAll()) return setShowAll(true)
                list.loadMore()
              }}
            >
              <span class="flex-1 truncate">{language.t("sidebar.showMore")}</span>
            </button>
          </Show>
        </Show>
      </Show>
    </li>
  )
}

function SessionRow(props: {
  session: Session
  /** Where it runs, on rows of the Recent list: "~", the project's name, or an old chat. */
  tag?: { kind: "home" | "chat" | "project"; name: string }
  indent?: boolean
  pinned?: boolean
  onTogglePin?: () => void
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const navigate = useNavigate()
  const params = useParams()
  const serverSDK = useServerSDK()
  const serverSync = useServerSync()
  const notification = useNotification()
  const [editing, setEditing] = createSignal(false)
  // untitled sessions read "New session" (sidebar.chat.untitled) until the server gives them a title
  const title = createMemo(() =>
    !props.indent && isPlaceholderTitle(props.session.title)
      ? language.t("sidebar.chat.untitled")
      : sessionTitle(props.session.title) || language.t("sidebar.chat.untitled"),
  )
  const slug = createMemo(() => base64Encode(props.session.directory))
  const href = createMemo(() => `/${slug()}/session/${props.session.id}`)
  const active = createMemo(() => params.id === props.session.id)
  const unread = createMemo(() => !active() && notification.session.unseenCount(props.session.id) > 0)
  // Item 13: a session another process runs (a terminal) reports its state through the server's live event.
  const elsewhere = createMemo(() => serverSync().live.get(props.session.id))
  const working = createMemo(() => {
    if (liveWorking(elsewhere())) return true
    const [store] = serverSync().child(props.session.directory, { bootstrap: false })
    const status = store.session_status?.[props.session.id]?.type
    return status === "busy" || status === "retry"
  })
  const waiting = createMemo(() => {
    if (liveWaiting(elsewhere())) return true
    const [store] = serverSync().child(props.session.directory, { bootstrap: false })
    return waitingRoots(store).has(props.session.id)
  })

  const rename = async (next: string) => {
    setEditing(false)
    const value = next.trim()
    if (!value || value === props.session.title) return
    await serverSDK()
      .client.session.update({ directory: props.session.directory, sessionID: props.session.id, title: value })
      .catch((err: unknown) => {
        showToast({ title: language.t("common.requestFailed"), description: String(err) })
      })
  }

  const remove = async () => {
    dialog.close()
    const { directory, id } = props.session
    const wasActive = active()
    const ok = await serverSDK()
      .client.session.delete({ directory, sessionID: id })
      .then(() => true)
      .catch((err: unknown) => {
        showToast({ title: language.t("common.requestFailed"), description: String(err) })
        return false
      })
    if (!ok) return
    const [, setStore] = serverSync().child(directory)
    setStore("session", (list) => (list ?? []).filter((item) => item.id !== id))
    if (wasActive) navigate(`/${slug()}/session`)
  }

  const confirmDelete = () =>
    dialog.show(() => (
      <Dialog title={language.t("sidebar.chat.delete.title")} fit>
        <div class="flex flex-col gap-4 pl-6 pr-2.5 pb-3">
          <span class="text-14-regular text-text-base max-w-[380px]">
            {language.t("sidebar.chat.delete.description", { title: title() })}
          </span>
          <div class="flex justify-end gap-2">
            <Button variant="ghost" size="large" onClick={() => dialog.close()}>
              {language.t("common.cancel")}
            </Button>
            <Button variant="primary" size="large" onClick={() => void remove()} data-action="chat-delete-confirm">
              {language.t("sidebar.chat.delete.confirm")}
            </Button>
          </div>
        </div>
      </Dialog>
    ))

  const waitingLabel = () => {
    const entry = elsewhere()
    if (!entry) return language.t("sidebar.chat.waiting")
    return language.t(entry.client === "terminal" ? "sidebar.chat.waitingTerminal" : "sidebar.chat.waitingElsewhere")
  }
  const workingLabel = () => {
    const entry = elsewhere()
    if (!entry) return undefined
    return language.t(entry.client === "terminal" ? "sidebar.chat.workingTerminal" : "sidebar.chat.workingElsewhere")
  }

  const status = (): JSX.Element => (
    <Show
      when={!waiting()}
      fallback={
        // Item 13: waiting on a question or a permission request; the same mark as the Needs you rows.
        <span
          class="size-1.5 shrink-0 rounded-full"
          style={{ background: "var(--accent-base)" }}
          role="img"
          aria-label={waitingLabel()}
          title={waitingLabel()}
        />
      }
    >
      <Show
        when={working()}
        fallback={
          <Show when={unread()}>
            <span
              class="size-1.5 shrink-0 rounded-full bg-text-interactive-base"
              aria-label={language.t("sidebar.chat.unread")}
            />
          </Show>
        }
      >
        {/* 10-22: a session at work shows the breathing tilde, the same sign as the header and the TUI */}
        <span class="flex" title={workingLabel()}>
          <WorkingMark class="shrink-0 text-[13px]" />
        </span>
      </Show>
    </Show>
  )

  return (
    <li class="group/chat relative flex items-center" data-session={props.session.id}>
      <Show
        when={!editing()}
        fallback={
          <input
            ref={(el) => requestAnimationFrame(() => el.select())}
            class="h-8 w-full rounded-lg bg-background-stronger px-2.5 text-[13px] text-text-strong outline-none shadow-xs-border-focus"
            classList={{ "ml-[36px]": props.indent }}
            value={props.session.title ?? ""}
            aria-label={language.t("sidebar.chat.rename")}
            onKeyDown={(e) => {
              if (e.key === "Enter") void rename(e.currentTarget.value)
              if (e.key === "Escape") setEditing(false)
            }}
            onBlur={(e) => void rename(e.currentTarget.value)}
          />
        }
      >
        <A
          href={href()}
          class={`${ROW} pr-8 ${props.indent ? "h-7 pl-[44px]" : ""} ${active() ? ROW_ACTIVE : ""}`}
          classList={{ "font-medium text-text-strong": unread() }}
          aria-current={active() ? "page" : undefined}
          onDblClick={() => setEditing(true)}
        >
          <span class="flex-1 truncate">{title()}</span>
          <Show when={props.tag}>
            {(tag) => (
              <span
                data-slot="session-folder-tag"
                data-kind={tag().kind}
                class="max-w-[40%] shrink-0 truncate text-12-regular text-text-weaker group-hover/chat:hidden group-focus-within/chat:hidden"
                title={props.session.directory}
              >
                {tag().kind === "chat" ? language.t("sidebar.mode.chat") : tag().name}
              </span>
            )}
          </Show>
          <span class="flex w-3 justify-center group-hover/chat:hidden group-focus-within/chat:hidden">{status()}</span>
        </A>
        <DropdownMenu>
          <DropdownMenu.Trigger
            as={IconButton}
            icon="dot-grid"
            variant="ghost"
            size="small"
            data-action="chat-menu"
            class="absolute right-1 size-6 opacity-0 transition-opacity group-hover/chat:opacity-100 group-focus-within/chat:opacity-100 data-[expanded]:opacity-100"
            aria-label={language.t("sidebar.chat.menu")}
          />
          <DropdownMenu.Portal>
            <DropdownMenu.Content class="mt-1">
              <Show when={props.onTogglePin}>
                {(toggle) => (
                  <DropdownMenu.Item onSelect={() => toggle()()} data-action="chat-pin">
                    <DropdownMenu.ItemLabel>
                      {language.t(props.pinned ? "sidebar.chat.unpin" : "sidebar.chat.pin")}
                    </DropdownMenu.ItemLabel>
                  </DropdownMenu.Item>
                )}
              </Show>
              <DropdownMenu.Item onSelect={() => setEditing(true)} data-action="chat-rename">
                <DropdownMenu.ItemLabel>{language.t("sidebar.chat.rename")}</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={confirmDelete} data-action="chat-delete">
                <DropdownMenu.ItemLabel>{language.t("sidebar.chat.delete")}</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu>
      </Show>
    </li>
  )
}

/**
 * 5 Dec: "Needs you", above the projects: every session in an open project (or a chat) that waits on a
 * pending question or permission request, with its project. Read live from each folder's store; the
 * group is not shown when nothing waits. The app keeps no "reviewed" state, so unreviewed changes are
 * not listed.
 */
function NeedsYouSection(props: {
  projects: Accessor<LocalProject[]>
  chatDirectory: Accessor<string | undefined>
  homeDirectory: Accessor<string | undefined>
}) {
  const language = useLanguage()
  const serverSync = useServerSync()
  const directories = createMemo(() => {
    const seen = new Set<string>()
    const list: { directory: string; bootstrap: boolean }[] = []
    const add = (directory: string, bootstrap: boolean) => {
      const key = pathKey(directory)
      if (seen.has(key)) return
      seen.add(key)
      list.push({ directory, bootstrap })
    }
    // Every open project is loaded, collapsed ones too: live events reach any folder's store, but a request
    // raised before this window loaded (a reload, or reopening the window while the desktop server keeps
    // running) is only in the folder's bootstrap. Measured 5 Dec: loading one more folder took 0.03 s and
    // about 4 to 7 MB on the local server (bootstrap starts no MCP servers or file watchers).
    for (const project of props.projects()) {
      add(project.worktree, true)
      for (const sandbox of project.sandboxes ?? []) add(sandbox, false)
    }
    const home = props.homeDirectory()
    if (home) add(home, true)
    const chat = props.chatDirectory()
    if (chat) add(chat, true)
    return list
  })
  const attention = useAttentionDirectories(directories)
  // Item 13: sessions waiting in a terminal are listed too, in any folder, open in this window or not.
  const items = createMemo(() =>
    withElsewhere(waitingSessions(attention()), serverSync().live.list(), (id) => serverSync().live.info(id)),
  )
  const place = (item: AttentionItem) => {
    const tag = folderTag({
      directory: item.directory,
      home: props.homeDirectory(),
      chat: props.chatDirectory(),
      projects: props.projects(),
    })
    return tag.kind === "chat" ? language.t("sidebar.mode.chat") : tag.name
  }

  return (
    <Show when={items().length > 0}>
      <section aria-labelledby="sidebar-needs-you-label" class="pt-3" data-component="sidebar-needs-you">
        <div class={SECTION}>
          <h2 id="sidebar-needs-you-label" class="text-12-medium">
            {language.t("sidebar.needsYou")}
          </h2>
        </div>
        <ul class="flex flex-col gap-px">
          <For each={items()}>{(item) => <NeedsYouRow item={item} place={place(item)} />}</For>
        </ul>
      </section>
    </Show>
  )
}

function NeedsYouRow(props: { item: AttentionItem; place: string }) {
  const language = useLanguage()
  const params = useParams()
  const title = createMemo(() => sessionTitle(props.item.session.title) || language.t("sidebar.chat.untitled"))
  const href = createMemo(() => `/${base64Encode(props.item.session.directory)}/session/${props.item.session.id}`)
  const active = createMemo(() => params.id === props.item.session.id)
  const line = createMemo(() => {
    const key = props.item.client
      ? props.item.client === "terminal"
        ? "sidebar.needsYou.terminal"
        : "sidebar.needsYou.elsewhere"
      : props.item.kind === "question"
        ? "sidebar.needsYou.question"
        : "sidebar.needsYou.permission"
    return language.t(key, { project: props.place })
  })
  return (
    <li class="flex" data-session={props.item.session.id}>
      <A
        href={href()}
        data-action="needs-you-row"
        data-kind={props.item.kind}
        data-client={props.item.client}
        class={`${ROW} h-auto min-h-11 py-1.5 gap-2.5 ${active() ? ROW_ACTIVE : ""}`}
        aria-current={active() ? "page" : undefined}
      >
        <span class="size-2 shrink-0 rounded-full" style={{ background: "var(--accent-base)" }} aria-hidden="true" />
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="truncate font-semibold text-text-strong">{title()}</span>
          <span class="truncate text-12-regular text-text-weak">{line()}</span>
        </span>
      </A>
    </li>
  )
}
