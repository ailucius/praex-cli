import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, For, onMount } from "solid-js"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { useTuiConfig } from "../config"
import { useBindings } from "../keymap"
import { shortcutSheet, type ShortcutGroup } from "../util/shortcut-sheet"

const COLUMN_GAP = 3

// The sheet `?` opens from an empty composer: the keys in three columns, read from the key bindings
// (see util/shortcut-sheet.ts). Esc or `?` closes it.
function Column(props: { group: ShortcutGroup; width: number }) {
  const { theme } = useTheme()
  const keyWidth = createMemo(() => Math.max(...props.group.rows.map((row) => row.key.length), 1) + 2)
  return (
    <box flexDirection="column" width={props.width} flexShrink={0}>
      <text attributes={TextAttributes.BOLD} fg={theme.text}>
        {props.group.title}
      </text>
      <For each={props.group.rows}>
        {(row) => (
          <box flexDirection="row">
            <box width={keyWidth()} flexShrink={0}>
              <text fg={theme.text} wrapMode="none">
                {row.key}
              </text>
            </box>
            <text fg={theme.textMuted} wrapMode="none" flexShrink={1}>
              {row.label}
            </text>
          </box>
        )}
      </For>
    </box>
  )
}

export function DialogShortcuts() {
  const dialog = useDialog()
  const { theme } = useTheme()
  const tuiConfig = useTuiConfig()
  const dimensions = useTerminalDimensions()
  const groups = createMemo(() => shortcutSheet(tuiConfig.keybinds).filter((group) => group.rows.length > 0))

  onMount(() => dialog.setSize("xlarge"))

  useBindings(() => ({
    bindings: [{ key: "?", desc: "Close shortcuts", group: "Dialog", cmd: () => dialog.clear() }],
  }))

  // The panel is 116 wide at most and never wider than the terminal. Each column is as wide as its
  // longest row; the three stand side by side when they fit, and on a narrower terminal the groups
  // stack and the list scrolls, so no row is ever cut.
  const inner = createMemo(() => Math.min(116, dimensions().width - 2) - 4)
  const widths = createMemo(() =>
    groups().map((group) =>
      Math.max(
        group.title.length,
        Math.max(...group.rows.map((row) => row.key.length)) + 2 + Math.max(...group.rows.map((row) => row.label.length)),
      ),
    ),
  )
  const sideBySide = createMemo(
    () => widths().reduce((sum, width) => sum + width, 0) + (groups().length - 1) * COLUMN_GAP <= inner(),
  )
  // A scrollbox takes all the height it is allowed, so it is given what the rows need and no more.
  const listHeight = createMemo(() => {
    const sizes = groups().map((group) => group.rows.length + 1)
    const rows = sideBySide() ? Math.max(0, ...sizes) : sizes.reduce((sum, size) => sum + size, 0) + sizes.length - 1
    const height = dimensions().height
    return Math.min(rows, Math.max(6, height - Math.floor(height / 4) - 7))
  })

  return (
    <box paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text attributes={TextAttributes.BOLD} fg={theme.text}>
          Shortcuts
        </text>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <scrollbox maxHeight={listHeight()}>
        <box flexDirection={sideBySide() ? "row" : "column"} gap={sideBySide() ? COLUMN_GAP : 1}>
          <For each={groups()}>
            {(group, index) => <Column group={group} width={sideBySide() ? widths()[index()]! : inner()} />}
          </For>
        </box>
      </scrollbox>
      <text fg={theme.textMuted} wrapMode="word">
        <span style={{ fg: theme.text }}>?</span> or <span style={{ fg: theme.text }}>esc</span> to close ·{" "}
        <span style={{ fg: theme.text }}>/help</span> for every key and command
      </text>
    </box>
  )
}
