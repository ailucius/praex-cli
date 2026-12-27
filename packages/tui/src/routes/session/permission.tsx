import { createStore } from "solid-js/store"
import { dirname } from "node:path"
import { createEffect, createMemo, createSignal, For, Match, on, Show, Switch } from "solid-js"
import { Portal, useRenderer, useTerminalDimensions, type JSX } from "@opentui/solid"
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { useTheme, selectedForeground } from "../../context/theme"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import { useSDK } from "../../context/sdk"
import { SplitBorder } from "../../ui/border"
import { useSync } from "../../context/sync"
import { useProject } from "../../context/project"
import { filetype } from "../../util/filetype"
import { Locale } from "../../util/locale"
import { webSearchProviderLabel } from "../../util/tool-display"
import { getScrollAcceleration } from "../../util/scroll"
import { useTuiConfig } from "../../config"
import { OPENCODE_BASE_MODE, useBindings, useCommandShortcut } from "../../keymap"
import { usePathFormatter } from "../../context/path-format"
import { useLocal } from "../../context/local"

type PermissionStage = "permission" | "always" | "reject"

export type PermissionOptionKey = "once" | "always" | "reject"

/** Desktop control: every request carries a warning, and allowing it lasts until Praex restarts. */
const untilRestart = (permission: string) => permission === "desktop" || permission === "desktop_act"

export function buildPermissionOptions(
  request: Pick<PermissionRequest, "permission" | "always">,
  guarded: boolean,
): Partial<Record<PermissionOptionKey, string>> & Record<"once" | "reject", string> {
  if ((guarded && !untilRestart(request.permission)) || !request.always.length) {
    return { once: "1 Allow once", reject: "2 Reject / tell Praex" }
  }
  const alwaysLabel = (() => {
    if (request.permission === "desktop") return "2 Allow reading windows (until restart)"
    if (request.permission === "desktop_act") return `2 Allow "${request.always[0]}" (until restart)`
    if (request.permission === "edit") return "2 Allow edits (session)"
    if (request.permission === "memory") return "2 Allow memory (project)"
    const first = request.always[0]
    if (first && first !== "*" && first.length <= 24) return `2 Allow "${first}" (project)`
    return "2 Allow in project"
  })()
  return { once: "1 Allow once", always: alwaysLabel, reject: "3 Reject / tell Praex" }
}

function EditBody(props: { request: PermissionRequest }) {
  const themeState = useTheme()
  const theme = themeState.theme
  const syntax = themeState.syntax
  const config = useTuiConfig()
  const dimensions = useTerminalDimensions()

  const filepath = createMemo(() => {
    const value = props.request.metadata?.filepath
    return typeof value === "string" ? value : ""
  })
  const diff = createMemo(() => {
    const value = props.request.metadata?.diff
    return typeof value === "string" ? value : ""
  })
  // The server caps the preview of a very large change and says how much it kept.
  const truncated = createMemo(() => {
    const value = props.request.metadata?.diffTruncated
    if (!value || typeof value !== "object") return
    const { shown, total } = value as Record<string, unknown>
    if (typeof shown !== "number" || typeof total !== "number") return
    return { shown, total }
  })

  // A diff with only additions (a new file) or only removals has nothing to put in the
  // other column of a split view, so it rendered as a half-width block hugging one side.
  // Those read best unified; split stays for real two-sided edits on wide terminals.
  const twoSided = createMemo(() => {
    const lines = diff().split("\n")
    const added = lines.some((line) => line.startsWith("+") && !line.startsWith("+++"))
    const removed = lines.some((line) => line.startsWith("-") && !line.startsWith("---"))
    return added && removed
  })

  const view = createMemo(() => {
    const diffStyle = config.diff_style
    if (diffStyle === "stacked") return "unified"
    if (!twoSided()) return "unified"
    return dimensions().width > 120 ? "split" : "unified"
  })

  const ft = createMemo(() => filetype(filepath()))

  return (
    <box flexDirection="column" gap={1}>
      <Show when={truncated()}>
        {(cut) => (
          <box paddingLeft={1}>
            <text fg={theme.textMuted}>
              Showing the first {cut().shown} of {cut().total} diff lines
            </text>
          </box>
        )}
      </Show>
      <Show when={diff()}>
        <diff
          diff={diff()}
          view={view()}
          filetype={ft()}
          syntaxStyle={syntax()}
          showLineNumbers={true}
          width="100%"
          wrapMode="word"
          fg={theme.text}
          addedBg={theme.diffAddedBg}
          removedBg={theme.diffRemovedBg}
          contextBg={theme.diffContextBg}
          addedSignColor={theme.diffHighlightAdded}
          removedSignColor={theme.diffHighlightRemoved}
          lineNumberFg={theme.diffLineNumber}
          lineNumberBg={theme.diffContextBg}
          addedLineNumberBg={theme.diffAddedLineNumberBg}
          removedLineNumberBg={theme.diffRemovedLineNumberBg}
        />
      </Show>
      <Show when={!diff()}>
        <box paddingLeft={1}>
          <text fg={theme.textMuted}>No diff provided</text>
        </box>
      </Show>
    </box>
  )
}

function TextBody(props: { title: string; description?: string; icon?: string }) {
  const { theme } = useTheme()
  return (
    <>
      <box flexDirection="row" gap={1} paddingLeft={1}>
        <Show when={props.icon}>
          <text fg={theme.textMuted} flexShrink={0}>
            {props.icon}
          </text>
        </Show>
        <text fg={theme.textMuted}>{props.title}</text>
      </box>
      <Show when={props.description}>
        <box paddingLeft={1}>
          <text fg={theme.text}>{props.description}</text>
        </box>
      </Show>
    </>
  )
}

export function PermissionPrompt(props: { request: PermissionRequest; directory?: string }) {
  const sdk = useSDK()
  const project = useProject()
  const sync = useSync()
  const [store, setStore] = createStore({
    stage: "permission" as PermissionStage,
    amend: false,
  })
  createEffect(
    on(
      () => props.request.id,
      () => {
        setStore({ stage: "permission", amend: false })
      },
    ),
  )
  const pathFormatter = usePathFormatter()

  const session = createMemo(() => sync.data.session.find((s) => s.id === props.request.sessionID))
  const local = useLocal()
  // Set by the server's destructive-action guard: why this call stops even in auto mode.
  const guard = createMemo(() => {
    const reason = props.request.metadata?.guard
    if (typeof reason !== "string" || !reason) return
    return local.permission.current() === "auto" ? `Auto mode stops for this: ${reason}` : reason
  })

  const input = createMemo(() => {
    const tool = props.request.tool
    if (!tool) return {}
    const parts = sync.data.part[tool.messageID] ?? []
    for (const part of parts) {
      if (part.type === "tool" && part.callID === tool.callID && part.state.status !== "pending") {
        return part.state.input ?? {}
      }
    }
    return {}
  })

  const { theme } = useTheme()

  return (
    <Switch>
      <Match when={store.stage === "always"}>
        <Prompt
          requestId={props.request.id}
          title="Always allow"
          body={
            <Switch>
              {/* 10-22: saved per project (edits for this run only); /permissions lists and removes them */}
              <Match when={props.request.always.length === 1 && props.request.always[0] === "*"}>
                <TextBody
                  title={
                    props.request.permission === "edit"
                      ? "This will allow edits until Praex is restarted."
                      : "This will allow " +
                        props.request.permission +
                        " in this project from now on. /permissions removes it."
                  }
                />
              </Match>
              <Match when={true}>
                <box paddingLeft={1} gap={1}>
                  <text fg={theme.textMuted}>
                    {props.request.permission === "desktop_act"
                      ? "Praex can press, fill and type in this application until it is restarted. It still asks before Enter, sending and deleting."
                      : props.request.permission === "edit" || untilRestart(props.request.permission)
                      ? "This will allow the following patterns until Praex is restarted"
                      : "This will allow the following in this project from now on (/permissions removes them)"}
                  </text>
                  <box>
                    <For each={props.request.always}>
                      {(pattern) => (
                        <text fg={theme.text}>
                          {"- "}
                          {pattern}
                        </text>
                      )}
                    </For>
                  </box>
                </box>
              </Match>
            </Switch>
          }
          options={{ confirm: "Confirm", cancel: "Cancel" }}
          escapeKey="cancel"
          onSelect={(option) => {
            setStore("stage", "permission")
            if (option === "cancel") return
            void sdk.client.permission.reply({
              reply: "always",
              requestID: props.request.id,
              directory: props.directory,
              workspace: project.workspace.current(),
            })
          }}
        />
      </Match>
      <Match when={store.stage === "reject"}>
        <RejectPrompt
          amend={store.amend}
          hint={
            store.amend
              ? session()?.parentID
                ? "Send guidance to adjust this step."
                : "Praex will adjust and carry on. Leave it empty to stop the turn."
              : session()?.parentID
                ? "Tell Praex what to do instead"
                : "Tell Praex what to do instead and Praex carries on. Leave it empty to stop the turn."
          }
          onConfirm={(message) => {
            setStore({ stage: "permission", amend: false })
            void sdk.client.permission.reply({
              reply: "reject",
              requestID: props.request.id,
              directory: props.directory,
              message: message || undefined,
              workspace: project.workspace.current(),
            })
          }}
          onCancel={() => {
            setStore({ stage: "permission", amend: false })
          }}
        />
      </Match>
      <Match when={store.stage === "permission"}>
        {(() => {
          const info = () => {
            const permission = props.request.permission
            const data = input()

            if (permission === "edit") {
              const raw = props.request.metadata?.filepath
              const filepath = typeof raw === "string" ? raw : ""
              // 15 Dec: a file that does not exist yet is created, not edited ("Do you want to create hello.py?")
              const verb = props.request.metadata?.created === true ? "Create" : "Edit"
              return {
                icon: "±",
                title: `${verb} ${pathFormatter.format(filepath)}`,
                body: <EditBody request={props.request} />,
              }
            }

            if (permission === "read") {
              const raw = data.filePath
              const filePath = typeof raw === "string" ? raw : ""
              return {
                icon: "→",
                title: `Read ${pathFormatter.format(filePath)}`,
                body: (
                  <Show when={filePath}>
                    <box paddingLeft={1}>
                      <text fg={theme.textMuted}>{"Path: " + pathFormatter.format(filePath)}</text>
                    </box>
                  </Show>
                ),
              }
            }

            if (permission === "glob") {
              const pattern = typeof data.pattern === "string" ? data.pattern : ""
              return {
                icon: "→",
                title: `Glob "${pattern}"`,
                body: (
                  <Show when={pattern}>
                    <box paddingLeft={1}>
                      <text fg={theme.textMuted}>{"Pattern: " + pattern}</text>
                    </box>
                  </Show>
                ),
              }
            }

            if (permission === "grep") {
              const pattern = typeof data.pattern === "string" ? data.pattern : ""
              return {
                icon: "→",
                title: `Grep "${pattern}"`,
                body: (
                  <Show when={pattern}>
                    <box paddingLeft={1}>
                      <text fg={theme.textMuted}>{"Pattern: " + pattern}</text>
                    </box>
                  </Show>
                ),
              }
            }

            if (permission === "list") {
              const raw = data.path
              const dir = typeof raw === "string" ? raw : ""
              return {
                icon: "→",
                title: `List ${pathFormatter.format(dir)}`,
                body: (
                  <Show when={dir}>
                    <box paddingLeft={1}>
                      <text fg={theme.textMuted}>{"Path: " + pathFormatter.format(dir)}</text>
                    </box>
                  </Show>
                ),
              }
            }

            if (permission === "bash") {
              const title =
                typeof data.description === "string" && data.description ? data.description : "Shell command"
              const command = typeof data.command === "string" ? data.command : ""
              return {
                icon: "$",
                title,
                body: (
                  <Show when={command}>
                    <box paddingLeft={1}>
                      <text fg={theme.text}>{command}</text>
                    </box>
                  </Show>
                ),
              }
            }

            if (permission === "task") {
              const type = typeof data.subagent_type === "string" ? data.subagent_type : "Unknown"
              const desc = typeof data.description === "string" ? data.description : ""
              return {
                icon: "→",
                title: `${Locale.titlecase(type)} Task`,
                body: (
                  <Show when={desc}>
                    <box paddingLeft={1}>
                      <text fg={theme.text}>{"◉ " + desc}</text>
                    </box>
                  </Show>
                ),
              }
            }

            if (permission === "webfetch") {
              const url = typeof data.url === "string" ? data.url : ""
              return {
                icon: "→",
                title: `WebFetch ${url}`,
                body: (
                  <Show when={url}>
                    <box paddingLeft={1}>
                      <text fg={theme.textMuted}>{"URL: " + url}</text>
                    </box>
                  </Show>
                ),
              }
            }

            if (permission === "websearch") {
              const query = typeof data.query === "string" ? data.query : ""
              return {
                icon: "→",
                title: `${webSearchProviderLabel(data.provider)} "${query}"`,
                body: (
                  <Show when={query}>
                    <box paddingLeft={1}>
                      <text fg={theme.textMuted}>{"Query: " + query}</text>
                    </box>
                  </Show>
                ),
              }
            }

            if (permission === "external_directory") {
              const meta = props.request.metadata ?? {}
              const parent = typeof meta["parentDir"] === "string" ? meta["parentDir"] : undefined
              const filepath = typeof meta["filepath"] === "string" ? meta["filepath"] : undefined
              const pattern = props.request.patterns?.[0]
              const derived =
                typeof pattern === "string" ? (pattern.includes("*") ? dirname(pattern) : pattern) : undefined

              const raw = parent ?? filepath ?? derived
              const dir = pathFormatter.format(raw)
              const patterns = (props.request.patterns ?? []).filter((p): p is string => typeof p === "string")

              return {
                icon: "→",
                title: `Access external directory ${dir}`,
                body: (
                  <Show when={patterns.length > 0}>
                    <box paddingLeft={1} gap={1}>
                      <text fg={theme.textMuted}>Patterns</text>
                      <box>
                        <For each={patterns}>{(p) => <text fg={theme.text}>{"- " + p}</text>}</For>
                      </box>
                    </box>
                  </Show>
                ),
              }
            }

            if (permission === "memory") {
              const meta = props.request.metadata ?? {}
              const action = typeof meta["action"] === "string" ? meta["action"] : "remember"
              const titleText = typeof meta["title"] === "string" ? meta["title"] : ""
              const slug = typeof meta["slug"] === "string" ? meta["slug"] : ""
              const contentText = typeof meta["content"] === "string" ? meta["content"] : ""
              const heading =
                action === "forget"
                  ? `Forget memory "${slug}"?`
                  : action === "overwrite"
                    ? `Overwrite existing memory "${titleText || slug}"?`
                    : `Save memory "${titleText || slug}"?`
              return {
                icon: "◆",
                title: heading,
                body: (
                  <Show when={contentText}>
                    <box paddingLeft={1}>
                      <text fg={theme.textMuted} wrapMode="word">
                        {contentText.slice(0, 300)}
                      </text>
                    </box>
                  </Show>
                ),
              }
            }

            if (permission === "doom_loop") {
              return {
                icon: "⟳",
                title: "Continue after repeated failures",
                body: (
                  <box paddingLeft={1}>
                    <text fg={theme.textMuted}>This keeps the session running despite repeated failures.</text>
                  </box>
                ),
              }
            }

            return {
              icon: "→",
              title: `Call tool ${permission}`,
              body: (
                <box paddingLeft={1}>
                  <text fg={theme.textMuted}>{"Tool: " + permission}</text>
                </box>
              ),
            }
          }

          const current = info()

          const questionTitle = (() => {
            if (props.request.permission === "edit")
              return `Do you want to ${current.title.charAt(0).toLowerCase()}${current.title.slice(1)}?`
            if (props.request.permission === "bash") return "Do you want to run this command?"
            if (props.request.permission === "memory") return current.title
            return "Permission required"
          })()

          const header = () => (
            <box flexDirection="column" gap={0}>
              <box flexDirection="row" gap={1} flexShrink={0}>
                <text fg={theme.primary}>{"△"}</text>
                <text fg={theme.primary}>{questionTitle}</text>
              </box>
              <Show when={props.request.permission !== "memory"}>
                <box flexDirection="row" gap={1} paddingLeft={2} flexShrink={0}>
                  <text fg={theme.textMuted} flexShrink={0}>
                    {current.icon}
                  </text>
                  <text fg={theme.text}>{current.title}</text>
                </box>
              </Show>
              <Show when={guard()}>
                <box flexDirection="row" gap={1} paddingLeft={2} flexShrink={0}>
                  <text fg={theme.warning} flexShrink={0}>
                    !
                  </text>
                  <text fg={theme.warning}>{guard()}</text>
                </box>
              </Show>
            </box>
          )

          const body = (
            <Prompt
              requestId={props.request.id}
              title={questionTitle}
              header={header()}
              body={current.body}
              // Guarded prompts and requests without saved patterns omit "Allow always".
              options={buildPermissionOptions(props.request, Boolean(guard()))}
              escapeKey="reject"
              fullscreen
              onAmend={() => {
                setStore({ stage: "reject", amend: true })
              }}
              onSelect={(option) => {
                if (option === "always") {
                  setStore({ stage: "always", amend: false })
                  return
                }
                if (option === "reject") {
                  // Reject opens the note: with a note the model carries on with it, without one the turn stops
                  setStore({ stage: "reject", amend: false })
                  return
                }
                void sdk.client.permission.reply({
                  reply: "once",
                  requestID: props.request.id,
                  directory: props.directory,
                  workspace: project.workspace.current(),
                })
              }}
            />
          )

          return body
        })()}
      </Match>
    </Switch>
  )
}

function RejectPrompt(props: {
  amend?: boolean
  hint?: string
  onConfirm: (message: string) => void
  onCancel: () => void
}) {
  let input: TextareaRenderable
  const { theme } = useTheme()
  const tuiConfig = useTuiConfig()
  const dimensions = useTerminalDimensions()
  const narrow = createMemo(() => dimensions().width < 80)
  useBindings(() => ({
    mode: OPENCODE_BASE_MODE,
    priority: 10,
    commands: [
      {
        name: "app.exit",
        title: "Cancel permission rejection",
        category: "Permission",
        run() {
          props.onCancel()
        },
      },
    ],
    bindings: [
      { key: "escape", desc: "Cancel permission rejection", group: "Permission", cmd: () => props.onCancel() },
      ...tuiConfig.keybinds.get("app.exit"),
      {
        key: "return",
        desc: "Confirm permission rejection",
        group: "Permission",
        cmd: () => props.onConfirm(input.plainText),
      },
    ],
  }))

  return (
    <box
      backgroundColor={theme.backgroundPanel}
      border={["left"]}
      borderColor={props.amend ? theme.primary : theme.error}
      customBorderChars={SplitBorder.customBorderChars}
    >
      <box gap={1} paddingLeft={1} paddingRight={3} paddingTop={1} paddingBottom={1}>
        <box flexDirection="row" gap={1} paddingLeft={1}>
          <text fg={props.amend ? theme.primary : theme.error}>{"△"}</text>
          <text fg={props.amend ? theme.primary : theme.text}>
            {props.amend ? "Tell Praex what to do instead" : "Reject permission"}
          </text>
        </box>
        <box paddingLeft={1}>
          <text fg={theme.textMuted}>{props.hint ?? "Tell Praex what to do instead"}</text>
        </box>
      </box>
      <box
        flexDirection={narrow() ? "column" : "row"}
        flexShrink={0}
        paddingTop={1}
        paddingLeft={2}
        paddingRight={3}
        paddingBottom={1}
        backgroundColor={theme.backgroundElement}
        justifyContent={narrow() ? "flex-start" : "space-between"}
        alignItems={narrow() ? "flex-start" : "center"}
        gap={1}
      >
        <textarea
          ref={(val: TextareaRenderable) => {
            input = val
            val.traits = { status: "REJECT" }
          }}
          focused
          textColor={theme.text}
          focusedTextColor={theme.text}
          cursorColor={theme.primary}
        />
        <box flexDirection="row" gap={2} flexShrink={0}>
          <text fg={theme.text}>
            enter <span style={{ fg: theme.textMuted }}>confirm</span>
          </text>
          <text fg={theme.text}>
            esc <span style={{ fg: theme.textMuted }}>cancel</span>
          </text>
        </box>
      </box>
    </box>
  )
}

function Prompt<const T extends Record<string, string | undefined>>(props: {
  requestId?: string
  title: string
  header?: JSX.Element
  body: JSX.Element
  options: T
  escapeKey?: keyof T
  fullscreen?: boolean
  onAmend?: () => void
  onSelect: (option: keyof T) => void
}) {
  const { theme } = useTheme()
  const tuiConfig = useTuiConfig()
  const dimensions = useTerminalDimensions()
  const scrollAcceleration = createMemo(() => getScrollAcceleration(tuiConfig))
  const keys = createMemo(() =>
    (Object.keys(props.options) as (keyof T)[]).filter((k) => props.options[k] !== undefined),
  )
  const [store, setStore] = createStore({
    selected: keys()[0],
    expanded: false,
  })
  createEffect(
    on(
      () => [props.requestId, keys().join("\0")] as const,
      () => {
        setStore({ selected: keys()[0], expanded: false })
      },
      { defer: true },
    ),
  )
  const fullscreenHint = useCommandShortcut("permission.prompt.fullscreen")

  // What is asked is shown whole when the window has the room, and scrolls when it has not.
  let scroll: ScrollBoxRenderable | undefined
  const [size, setSize] = createSignal({ content: 0, view: 0, top: 0 })
  const overflows = createMemo(() => size().content > size().view)
  const below = createMemo(() => Math.max(0, size().content - size().view - size().top))
  const bindScroll = (area: ScrollBoxRenderable) => {
    scroll = area
    const measure = () => {
      if (scroll !== area || area.isDestroyed) return
      setSize({ content: area.content.height, view: area.viewport.height, top: area.scrollTop })
    }
    area.content.on("resize", measure)
    area.viewport.on("resize", measure)
    area.verticalScrollBar.on("change", measure)
  }
  const scrollKeys: [string, string, () => void][] = [
    ["up", "Scroll up", () => scroll?.scrollBy(-1)],
    ["down", "Scroll down", () => scroll?.scrollBy(1)],
    ["pageup", "Scroll a page up", () => scroll?.scrollBy(-Math.max(1, size().view - 1))],
    ["pagedown", "Scroll a page down", () => scroll?.scrollBy(Math.max(1, size().view - 1))],
    ["home", "Scroll to the start", () => scroll?.scrollTo(0)],
    ["end", "Scroll to the end", () => scroll?.scrollTo(size().content)],
  ]

  useBindings(() => {
    const optionKeys = keys()
    return {
      mode: OPENCODE_BASE_MODE,
      priority: 10,
      commands: [
        {
          name: "app.exit",
          title: "Reject permission",
          category: "Permission",
          run() {
            if (!props.escapeKey) return
            props.onSelect(props.escapeKey)
          },
        },
        {
          name: "permission.prompt.fullscreen",
          title: "Toggle permission fullscreen",
          category: "Permission",
          run() {
            if (!props.fullscreen) return
            setStore("expanded", (v) => !v)
          },
        },
      ],
      bindings: [
        {
          key: "left",
          desc: "Previous permission option",
          group: "Permission",
          cmd: () => {
            const idx = optionKeys.indexOf(store.selected)
            const next = optionKeys[(idx - 1 + optionKeys.length) % optionKeys.length]
            setStore("selected", next)
          },
        },
        {
          key: "h",
          desc: "Previous permission option",
          group: "Permission",
          cmd: () => {
            const idx = optionKeys.indexOf(store.selected)
            const next = optionKeys[(idx - 1 + optionKeys.length) % optionKeys.length]
            setStore("selected", next)
          },
        },
        {
          key: "right",
          desc: "Next permission option",
          group: "Permission",
          cmd: () => {
            const idx = optionKeys.indexOf(store.selected)
            const next = optionKeys[(idx + 1) % optionKeys.length]
            setStore("selected", next)
          },
        },
        {
          key: "l",
          desc: "Next permission option",
          group: "Permission",
          cmd: () => {
            const idx = optionKeys.indexOf(store.selected)
            const next = optionKeys[(idx + 1) % optionKeys.length]
            setStore("selected", next)
          },
        },
        {
          key: "return",
          desc: "Select permission option",
          group: "Permission",
          cmd: () => props.onSelect(store.selected),
        },
        // Single-key numeric shortcuts (1/2/3) + y/a/n matching Claude Code's approval speed.
        ...optionKeys.map((k, index) => ({
          key: String(index + 1),
          desc: `Pick option ${index + 1}`,
          group: "Permission",
          cmd: () => {
            setStore("selected", k)
            props.onSelect(k)
          },
        })),
        ...(optionKeys.includes("once" as keyof T)
          ? [{ key: "y", desc: "Allow once", group: "Permission", cmd: () => props.onSelect("once" as keyof T) }]
          : optionKeys.includes("confirm" as keyof T)
            ? [{ key: "y", desc: "Confirm", group: "Permission", cmd: () => props.onSelect("confirm" as keyof T) }]
            : []),
        ...(optionKeys.includes("always" as keyof T)
          ? [{ key: "a", desc: "Allow always", group: "Permission", cmd: () => props.onSelect("always" as keyof T) }]
          : []),
        ...(optionKeys.includes("reject" as keyof T)
          ? [{ key: "n", desc: "Reject", group: "Permission", cmd: () => props.onSelect("reject" as keyof T) }]
          : optionKeys.includes("cancel" as keyof T)
            ? [{ key: "n", desc: "Cancel", group: "Permission", cmd: () => props.onSelect("cancel" as keyof T) }]
            : []),
        ...(props.fullscreen && overflows()
          ? scrollKeys.map(([key, desc, cmd]) => ({ key, desc, group: "Permission", cmd }))
          : []),
        ...(props.onAmend
          ? [
              {
                key: "tab",
                desc: "Amend permission",
                group: "Permission",
                cmd: () => props.onAmend!(),
              },
            ]
          : []),
        ...(props.escapeKey
          ? [
              {
                key: "escape",
                desc: "Reject permission",
                group: "Permission",
                cmd: () => props.onSelect(props.escapeKey!),
              },
            ]
          : []),
        ...(props.escapeKey ? tuiConfig.keybinds.get("app.exit") : []),
        ...(props.fullscreen ? tuiConfig.keybinds.get("permission.prompt.fullscreen") : []),
      ],
    }
  })

  const hint = createMemo(() => (store.expanded ? "minimize" : "fullscreen"))
  const shortcutHints = createMemo(() => {
    const items: Array<{ key: string; label: string }> = []
    if (props.fullscreen) items.push({ key: fullscreenHint(), label: hint() })
    if (props.onAmend) items.push({ key: "tab", label: "amend" })
    items.push({ key: `1-${keys().length}`, label: "pick" })
    items.push({ key: "enter", label: "confirm" })
    if (props.escapeKey) items.push({ key: "esc", label: props.escapeKey === "cancel" ? "back" : "reject" })
    return items
  })
  useRenderer()

  const content = () => (
    <box
      backgroundColor={theme.backgroundPanel}
      border={["left"]}
      borderColor={theme.primary}
      customBorderChars={SplitBorder.customBorderChars}
      {...(store.expanded
        ? { top: dimensions().height * -1 + 1, bottom: 1, left: 2, right: 2, position: "absolute" }
        : {
            top: 0,
            // a few rows of the talk stay visible above it
            maxHeight: Math.max(15, dimensions().height - 6),
            bottom: 0,
            left: 0,
            right: 0,
            position: "relative",
          })}
    >
      <box gap={1} paddingLeft={1} paddingRight={3} paddingTop={1} paddingBottom={1} flexGrow={1}>
        <Show
          when={props.header}
          fallback={
            <box flexDirection="row" gap={1} paddingLeft={1} flexShrink={0}>
              <text fg={theme.primary}>{"△"}</text>
              <text fg={theme.primary}>{props.title}</text>
            </box>
          }
        >
          <box paddingLeft={1} flexShrink={0}>
            {props.header}
          </box>
        </Show>
        <Show when={props.fullscreen} fallback={props.body}>
          <scrollbox
            ref={bindScroll}
            // not `height`: with a height it would no longer shrink to the window
            flexBasis={size().content}
            flexGrow={store.expanded ? 1 : 0}
            flexShrink={1}
            scrollAcceleration={scrollAcceleration()}
            verticalScrollbarOptions={{
              trackOptions: {
                backgroundColor: theme.background,
                foregroundColor: theme.borderActive,
              },
            }}
          >
            {props.body}
          </scrollbox>
          <Show when={overflows()}>
            <box paddingLeft={1} flexShrink={0}>
              <text fg={theme.warning}>
                {below() ? `↓ ${below()} more ${below() === 1 ? "line" : "lines"}` : "The end"}
                <span style={{ fg: theme.textMuted }}> · ↑↓ scroll</span>
              </text>
            </box>
          </Show>
        </Show>
      </box>
      <box
        flexDirection="column"
        flexShrink={0}
        gap={1}
        paddingTop={1}
        paddingLeft={2}
        paddingRight={3}
        paddingBottom={1}
        backgroundColor={theme.backgroundElement}
        alignItems="flex-start"
      >
        <box flexDirection="row" flexWrap="wrap" gap={1} flexShrink={0}>
          <For each={keys()}>
            {(option) => (
              <box
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={option === store.selected ? theme.primary : theme.backgroundMenu}
                onMouseOver={() => setStore("selected", option)}
                onMouseUp={() => {
                  setStore("selected", option)
                  props.onSelect(option)
                }}
              >
                <text fg={option === store.selected ? selectedForeground(theme, theme.primary) : theme.textMuted}>
                  {props.options[option]}
                </text>
              </box>
            )}
          </For>
        </box>
        <box flexDirection="row" flexWrap="wrap" gap={1} flexShrink={0}>
          <For each={shortcutHints()}>
            {(item, index) => (
              <>
                <Show when={index() > 0}>
                  <text fg={theme.textMuted}>·</text>
                </Show>
                <text fg={theme.text}>
                  {item.key} <span style={{ fg: theme.textMuted }}>{item.label}</span>
                </text>
              </>
            )}
          </For>
        </box>
      </box>
    </box>
  )

  return (
    <Show when={!store.expanded} fallback={<Portal>{content()}</Portal>}>
      {content()}
    </Show>
  )
}
