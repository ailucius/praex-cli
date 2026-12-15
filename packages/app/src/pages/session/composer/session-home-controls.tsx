import { createMemo, For, Show } from "solid-js"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"
import { Icon } from "@opencode-ai/ui/icon"
import { TooltipKeybind } from "@opencode-ai/ui/tooltip"
import { ProjectPickerMenu, useHomeProjects } from "@/components/session/project-home-view"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useLocal } from "@/context/local"
import { usePermission } from "@/context/permission"
import { useSDK } from "@/context/sdk"
import { ServerConnection, serverName, useServer } from "@/context/server"
import { useSync } from "@/context/sync"
import { isFreePlan, splitModelName } from "@/utils/model-name"
import { useChatDirectory } from "@/utils/chat-workspace"
import { chipOptions, folderTag } from "@/utils/session-folder"
import { useParams } from "@solidjs/router"

// 5 Dec: the project home's composer row (design Main.dc.html): where it runs, project and branch on the
// left; the model with its plan, the approval mode and Send on the right (the model control and Send stay
// in prompt-input.tsx). Every label reads live state; nothing here is a sample.

export const HOME_CONTROL =
  "inline-flex min-w-0 items-center gap-1 h-9 px-1.5 rounded-lg border-0 bg-transparent text-14-regular text-text-base outline-none transition-colors duration-150 hover:bg-surface-raised-base-hover focus-visible:shadow-[var(--focus-ring)]"

// The open session's composer row: the height and type of the agent picker beside it.
const COMPACT_CONTROL =
  "inline-flex min-w-0 max-w-[220px] items-center gap-1 h-7 px-1.5 rounded-md border-0 bg-transparent text-13-regular text-text-base outline-none transition-colors duration-150 hover:bg-surface-raised-base-hover focus-visible:shadow-[var(--focus-ring)]"

function Chevron() {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="var(--text-weak)"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      class="shrink-0"
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  )
}

/** Where it runs, the project, and the branch. */
export function HomeComposerStart() {
  const server = useServer()
  const dialog = useDialog()
  const sync = useSync()
  const language = useLanguage()
  const home = useHomeProjects()
  const place = createMemo(() => {
    const conn = server.current
    if (!conn) return ""
    if (ServerConnection.local(conn) && server.list.length <= 1) return ""
    return serverName(conn)
  })
  const branch = createMemo(() => (sync().project?.vcs === "git" ? sync().data.vcs?.branch : undefined))

  return (
    <>
      <Show when={place()}>
        <button
          type="button"
          data-action="composer-home-place"
          data-shrink=""
          class={HOME_CONTROL}
          title={language.t("composer.home.place")}
          aria-label={`${language.t("composer.home.place")}: ${place()}`}
          onClick={() =>
            void import("@/components/dialog-select-server").then((x) => dialog.show(() => <x.DialogSelectServer />))
          }
        >
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.4"
            stroke-linecap="round"
            stroke-linejoin="round"
            class="shrink-0"
          >
            <rect x="2" y="3" width="12" height="8" rx="1.2" />
            <path d="M6 13.5h4" />
          </svg>
          <span class="truncate max-w-[160px]">{place()}</span>
          <Chevron />
        </button>
      </Show>
      <ComposerFolderChip />
      {/* the branch is shown, not switched: the app has no branch picker */}
      <Show when={branch()}>
        {(name) => (
          <span
            data-slot="composer-home-branch"
            data-shrink=""
            class="inline-flex min-w-0 items-center gap-1 h-9 px-1.5 text-text-base"
            title={language.t("composer.home.branch")}
          >
            <Icon name="branch" size="small" class="shrink-0" />
            <span class="truncate max-w-[160px] text-[13px]" style={{ "font-family": "var(--font-family-mono)" }}>
              {name()}
            </span>
          </span>
        )}
      </Show>
    </>
  )
}

/**
 * 15 Dec: the folder chip, where the session runs: "~" for home, the project's name for a project, "Chat" for
 * an old chat. With no messages yet it is the folder/project picker and moves the new session (opens the
 * picked folder's new-session page); once there are messages it offers a new session in another folder.
 */
export function ComposerFolderChip(props: { compact?: boolean }) {
  const sdk = useSDK()
  const sync = useSync()
  const params = useParams()
  const language = useLanguage()
  const chatDir = useChatDirectory()
  const home = useHomeProjects()
  const tag = createMemo(() =>
    folderTag({ directory: sdk().directory, home: home.home(), chat: chatDir(), projects: home.projects() }),
  )
  const label = () => (tag().kind === "chat" ? language.t("sidebar.mode.chat") : tag().name)
  const hasMessages = createMemo(() => !!params.id && (sync().data.message[params.id]?.length ?? 0) > 0)
  const options = createMemo(() =>
    chipOptions({
      directory: sdk().directory,
      home: home.home(),
      projects: home.projects(),
      hasMessages: hasMessages(),
    }),
  )
  return (
    <ProjectPickerMenu
      items={options().items}
      heading={options().mode === "new" ? language.t("composer.folder.newElsewhere") : undefined}
      onSelect={home.select}
      onOpenFolder={home.openFolder}
      action={props.compact ? "composer-folder" : "composer-home-project"}
      placement="top-start"
      triggerLabel={`${language.t("composer.folder.label")}: ${label()}`}
      triggerClass={props.compact ? COMPACT_CONTROL : HOME_CONTROL}
    >
      <Icon name="folder" size="small" class="shrink-0" />
      <span class="truncate max-w-[160px]" title={sdk().directory}>
        {label()}
      </span>
      <Chevron />
    </ProjectPickerMenu>
  )
}

/**
 * The mode in plain words: the approval mode the app has (auto-accept off or on for this folder) and, when
 * there is more than one, the agent (Build, Plan), the two facts the terminal's mode cycle shows. Each
 * approval choice has one line on what it does; choosing the other one runs the same command as
 * Ctrl Shift A (with its toast). The agent choice is the same state as the agent picker elsewhere.
 *
 * Stage 2 item 15 (5 Dec): `compact` is the same control on an open session's composer, which has its own
 * agent picker, so only the approval mode shows there. In a session it reads and changes that session's
 * mode, exactly as Ctrl Shift A does (use-session-commands.tsx); on the home it is the folder's.
 */
export function HomeComposerApproval(props: { compact?: boolean }) {
  const permission = usePermission()
  const sdk = useSDK()
  const command = useCommand()
  const language = useLanguage()
  const local = useLocal()
  const params = useParams()
  const auto = createMemo(() =>
    params.id
      ? permission.isAutoAccepting(params.id, sdk().directory)
      : permission.isAutoAcceptingDirectory(sdk().directory),
  )
  const agents = createMemo(() => local.agent.list().map((agent) => agent.name))
  const agent = createMemo(() => local.agent.current()?.name)
  // the first agent is the default; another one is named on the button
  const named = createMemo(() => (agents().length > 1 && agent() && agent() !== agents()[0] ? agent() : undefined))
  const approval = () =>
    auto() ? language.t("toast.permissions.autoaccept.on.title") : language.t("composer.home.approval.ask")
  // as the terminal footer says it (tui mode-cycle.ts): the Plan agent reads as plan mode, with auto approvals named
  const label = () => {
    if (agent() !== "plan") return approval()
    return auto() ? language.t("composer.home.mode.planAuto") : language.t("composer.home.mode.plan")
  }
  const choose = (next: boolean) => {
    if (next !== auto()) command.trigger("permissions.autoaccept")
  }
  const option = (value: boolean, label: string, line: string) => (
    <DropdownMenu.Item onSelect={() => choose(value)} data-action={value ? "approval-auto" : "approval-ask"}>
      <span class="flex min-w-0 flex-1 flex-col py-0.5">
        <DropdownMenu.ItemLabel>{label}</DropdownMenu.ItemLabel>
        <span class="text-12-regular text-text-weak">{line}</span>
      </span>
      <Show when={auto() === value}>
        <Icon name="check-small" size="small" class="ml-2 shrink-0 text-icon-base" />
      </Show>
    </DropdownMenu.Item>
  )
  return (
    <DropdownMenu placement="top-end">
      <TooltipKeybind
        placement="top"
        gutter={4}
        title={language.t("composer.home.approval.change")}
        keybind={command.keybind("permissions.autoaccept")}
      >
        <DropdownMenu.Trigger
          as="button"
          type="button"
          data-action={props.compact ? "composer-approval" : "composer-home-approval"}
          data-auto={auto() ? "" : undefined}
          class={props.compact ? COMPACT_CONTROL : HOME_CONTROL}
        >
          <Icon name="shield" size="small" class="shrink-0" />
          <Show when={!props.compact && named() && named() !== "plan" ? named() : undefined}>
            {(name) => <span class="shrink-0 font-semibold capitalize text-text-strong">{name()}</span>}
          </Show>
          <span class="truncate">{label()}</span>
          <Chevron />
        </DropdownMenu.Trigger>
      </TooltipKeybind>
      <DropdownMenu.Portal>
        <DropdownMenu.Content class="w-[300px]">
          <DropdownMenu.Group>
            <DropdownMenu.GroupLabel>{language.t("composer.home.approvals")}</DropdownMenu.GroupLabel>
            {option(
              false,
              language.t("composer.home.approval.ask"),
              language.t("toast.permissions.autoaccept.off.description"),
            )}
            {option(
              true,
              language.t("toast.permissions.autoaccept.on.title"),
              language.t("toast.permissions.autoaccept.on.description"),
            )}
          </DropdownMenu.Group>
          <Show when={!props.compact && agents().length > 1}>
            <DropdownMenu.Separator />
            <DropdownMenu.Group>
              <DropdownMenu.GroupLabel>{language.t("command.category.agent")}</DropdownMenu.GroupLabel>
              <For each={agents()}>
                {(name) => (
                  <DropdownMenu.Item onSelect={() => local.agent.set(name)} data-action="composer-home-agent">
                    <DropdownMenu.ItemLabel class="capitalize">{name}</DropdownMenu.ItemLabel>
                    <Show when={agent() === name}>
                      <Icon name="check-small" size="small" class="ml-auto shrink-0 text-icon-base" />
                    </Show>
                  </DropdownMenu.Item>
                )}
              </For>
            </DropdownMenu.Group>
          </Show>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu>
  )
}

/** The line under the composer: the free model's daily offer (only when the chosen model is free), then the keys. */
export function HomeComposerHint() {
  const local = useLocal()
  const language = useLanguage()
  const model = createMemo(() => splitModelName(local.model.current()?.name ?? ""))
  return (
    <div data-slot="composer-home-hint" class="pt-2.5 text-center text-[12.5px] text-text-weak">
      {isFreePlan(model().plan)
        ? language.t("composer.home.hint.free", { model: model().name })
        : language.t("composer.home.hint")}
    </div>
  )
}
