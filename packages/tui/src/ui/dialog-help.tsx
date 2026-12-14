import { ScrollBoxRenderable, TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, For, onMount, Show } from "solid-js"
import { useTheme, selectedForeground } from "../context/theme"
import { useDialog } from "./dialog"
import { useBindings, useCommandShortcut, useCommandSlashes } from "../keymap"

// Everything here is read from the live keymap and command registry, so the reference can
// only describe keys and slash commands that exist in this build.
const KEYS: { command?: string; key?: string; label: string; fallback?: string }[] = [
  { key: "?", label: "Show this help" },
  { command: "command.palette.show", label: "Command palette" },
  { command: "model.list", label: "Switch model", fallback: "alt+p" },
  { command: "variant.cycle", label: "Cycle model effort", fallback: "ctrl+t" },
  { command: "agent.cycle", label: "Switch agent (Build / Plan)" },
  { command: "permission.mode.cycle", label: "Cycle approval mode" },
  { command: "session.toggle.activity", label: "Expand activity and diffs", fallback: "ctrl+o" },
  { command: "prompt.stash", label: "Stash or restore prompt", fallback: "ctrl+s" },
  { command: "prompt.editor", label: "Edit prompt in $EDITOR", fallback: "ctrl+g" },
  { key: "tab", label: "Amend approval prompt" },
  { command: "session.new", label: "Start a new session" },
  { command: "session.list", label: "Browse sessions" },
  { command: "input.newline", label: "Insert a newline", fallback: "shift+enter" },
  { command: "session.interrupt", label: "Stop the current turn", fallback: "esc" },
]

const TABS = ["General", "Commands", "Config"] as const
type Tab = (typeof TABS)[number]

function Row(props: { k: string; v: string; width: number }) {
  const { theme } = useTheme()
  return (
    <box flexDirection="row" gap={1}>
      <box width={props.width} flexShrink={0}>
        <text fg={theme.text} wrapMode="none">
          {props.k}
        </text>
      </box>
      <text fg={theme.textMuted} wrapMode="word" flexShrink={1}>
        {props.v}
      </text>
    </box>
  )
}

export function DialogHelp() {
  const dialog = useDialog()
  const { theme } = useTheme()
  const dimensions = useTerminalDimensions()
  const slashes = useCommandSlashes()
  const shortcuts = KEYS.map((item) => ({
    ...item,
    shortcut: item.command ? useCommandShortcut(item.command) : () => item.key ?? "",
  }))
  const [tab, setTab] = createSignal<Tab>("General")
  let scroll: ScrollBoxRenderable | undefined

  onMount(() => dialog.setSize("large"))

  const switchTab = (next: Tab) => {
    setTab(next)
    if (scroll && !scroll.isDestroyed) scroll.scrollTo(0)
  }

  const stepTab = (dir: -1 | 1) => {
    const idx = TABS.indexOf(tab())
    switchTab(TABS[(idx + dir + TABS.length) % TABS.length]!)
  }

  const scrollBy = (delta: number) => {
    if (!scroll || scroll.isDestroyed) return
    scroll.scrollBy(delta)
  }

  const keys = createMemo(() =>
    shortcuts.flatMap((item) => {
      const key = item.shortcut() || item.fallback
      return key ? [{ key, label: item.label }] : []
    }),
  )
  const twoColShortcuts = createMemo(() => dimensions().width >= 88)
  const keyPairs = createMemo(() => {
    const list = keys()
    const half = Math.ceil(list.length / 2)
    return Array.from({ length: half }, (_, i) => ({
      left: list[i]!,
      right: list[i + half],
    }))
  })
  const commandPriority = [
    "/help",
    "/models",
    "/model",
    "/mode",
    "/compact",
    "/diff",
    "/undo",
    "/redo",
    "/new",
    "/sessions",
    "/context",
    "/login",
    "/keys",
    "/connectors",
    "/permissions",
    "/trust",
    "/status",
    "/editor",
    "/themes",
    "/agents",
    "/exit",
  ]
  const commands = createMemo(() =>
    slashes()
      .map((entry) => ({ key: entry.display.trim(), label: entry.description ?? "" }))
      .filter((entry) => entry.key.startsWith("/"))
      .sort((a, b) => {
        const ra = commandPriority.indexOf(a.key)
        const rb = commandPriority.indexOf(b.key)
        if (ra !== -1 && rb !== -1) return ra - rb
        if (ra !== -1) return -1
        if (rb !== -1) return 1
        return a.key.localeCompare(b.key)
      }),
  )
  const keyWidth = createMemo(() => Math.max(11, ...keys().map((item) => item.key.length)) + 1)
  const cmdWidth = createMemo(() => Math.max(12, ...commands().map((item) => item.key.length)) + 1)

  useBindings(() => ({
    bindings: [
      { key: "left", desc: "Previous help tab", group: "Dialog", cmd: () => stepTab(-1) },
      { key: "right", desc: "Next help tab", group: "Dialog", cmd: () => stepTab(1) },
      { key: "tab", desc: "Next help tab", group: "Dialog", cmd: () => stepTab(1) },
      { key: "up", desc: "Scroll help up", group: "Dialog", cmd: () => scrollBy(-1) },
      { key: "k", desc: "Scroll help up", group: "Dialog", cmd: () => scrollBy(-1) },
      { key: "down", desc: "Scroll help down", group: "Dialog", cmd: () => scrollBy(1) },
      { key: "j", desc: "Scroll help down", group: "Dialog", cmd: () => scrollBy(1) },
      { key: "pageup", desc: "Scroll help page up", group: "Dialog", cmd: () => scrollBy(-Math.max(4, listHeight() - 2)) },
      { key: "pagedown", desc: "Scroll help page down", group: "Dialog", cmd: () => scrollBy(Math.max(4, listHeight() - 2)) },
      { key: "?", desc: "Close help", group: "Dialog", cmd: () => dialog.clear() },
      { key: "return", desc: "Close help", group: "Dialog", cmd: () => dialog.clear() },
      { key: "escape", desc: "Close help", group: "Dialog", cmd: () => dialog.clear() },
    ],
  }))

  // Never overlap the prompt area at the bottom, even on 24-36 row terminals.
  const listHeight = createMemo(() => Math.max(6, dimensions().height - 15))

  return (
    <box width="100%" paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1} backgroundColor={theme.backgroundPanel}>
      <box flexDirection="row" justifyContent="space-between">
        <box flexDirection="row" gap={2}>
          <text attributes={TextAttributes.BOLD} fg={theme.text}>
            Help
          </text>
          <For each={TABS}>
            {(name) => (
              <box
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={tab() === name ? theme.primary : undefined}
                onMouseUp={() => switchTab(name)}
              >
                <text fg={tab() === name ? selectedForeground(theme, theme.primary) : theme.textMuted}>{name}</text>
              </box>
            )}
          </For>
        </box>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          ↑/↓ scroll · ←/→ tab · esc
        </text>
      </box>
      <scrollbox ref={(r) => (scroll = r)} maxHeight={listHeight()}>
        <Show when={tab() === "General"}>
          <box flexDirection="column" gap={1} paddingBottom={1}>
            <text fg={theme.textMuted} wrapMode="word">
              Praex reads, edits and runs code in your repository. Use ! for inline shell, / for commands, @ for files,
              and ? on an empty prompt for help.
            </text>
            <box flexDirection="column" gap={0}>
              <text attributes={TextAttributes.BOLD} fg={theme.text}>
                Shortcuts
              </text>
              <Show
                when={twoColShortcuts()}
                fallback={
                  <box flexDirection="column" paddingLeft={2}>
                    <For each={keys()}>{(item) => <Row k={item.key} v={item.label} width={keyWidth()} />}</For>
                  </box>
                }
              >
                <box flexDirection="column" paddingLeft={2}>
                  <For each={keyPairs()}>
                    {(pair) => (
                      <box flexDirection="row" gap={2}>
                        <box width={40} flexShrink={0}>
                          <Row k={pair.left.key} v={pair.left.label} width={keyWidth()} />
                        </box>
                        <Show when={pair.right}>
                          {(right) => (
                            <box flexGrow={1} minWidth={0}>
                              <Row k={right().key} v={right().label} width={keyWidth()} />
                            </box>
                          )}
                        </Show>
                      </box>
                    )}
                  </For>
                </box>
              </Show>
            </box>
            <box flexDirection="column" gap={0}>
              <text attributes={TextAttributes.BOLD} fg={theme.text}>
                Permissions
              </text>
              <box paddingLeft={2}>
                <text fg={theme.textMuted} wrapMode="word">
                  Manual is the default: edits, commands and memory writes ask first (1 Allow once, 2 Allow
                  session/project, 3 Reject, or tab to amend). Auto runs tools without asking. Switch with shift+tab or
                  /mode.
                </text>
              </box>
            </box>
          </box>
        </Show>
        <Show when={tab() === "Commands"}>
          <box flexDirection="column" paddingBottom={1}>
            <For each={commands()}>{(item) => <Row k={item.key} v={item.label} width={cmdWidth()} />}</For>
          </box>
        </Show>
        <Show when={tab() === "Config"}>
          <box flexDirection="column" gap={1} paddingBottom={1}>
            <box flexDirection="column" gap={0}>
              <text attributes={TextAttributes.BOLD} fg={theme.text}>
                Account and models
              </text>
              <box flexDirection="column" paddingLeft={2}>
                <Row k="/login" v="Sign in with Google for hosted Praex models." width={14} />
                <Row k="/models" v="Switch between hosted, local Ollama/vLLM or BYOK models." width={14} />
                <Row k="/keys" v="Add API keys for OpenAI, Anthropic, Google, OpenRouter and more." width={14} />
                <Row k="praex update" v="Check for and install CLI updates." width={14} />
              </box>
            </box>
            <box flexDirection="column" gap={0}>
              <text attributes={TextAttributes.BOLD} fg={theme.text}>
                Files
              </text>
              <box flexDirection="column" paddingLeft={2}>
                <Row
                  k="~/.config/praex/praex.jsonc"
                  v="Global settings (or praex.json; providers, model, MCP servers)."
                  width={30}
                />
                <Row k="praex.jsonc / praex.json" v="Per-project settings in your repository root." width={30} />
                <Row k="~/.config/praex/tui.json" v="TUI theme and custom keybindings." width={30} />
              </box>
            </box>
          </box>
        </Show>
      </scrollbox>
    </box>
  )
}
