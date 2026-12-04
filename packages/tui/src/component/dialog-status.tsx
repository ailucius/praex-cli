import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { fileURLToPath } from "bun"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { useSync } from "../context/sync"
import { For, Match, Switch, createMemo, onMount } from "solid-js"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { useLocal } from "../context/local"
import { usePraexAccount } from "../context/praex-account"
import { useTuiPaths } from "../context/runtime"
import { usePraex } from "./use-praex"
import { statusRows, type StatusTone } from "../util/status-page"

export type DialogStatusProps = {}

const LABEL_WIDTH = 12

// 4 Dec: a short page, one line per fact (util/status-page.ts): version, account and plan, model, agent,
// approvals, folder, config files, then the connectors with their state. Read from what the TUI already
// holds; the account line is the read /status has always asked for when it opens.
export function DialogStatus() {
  const sync = useSync()
  const { theme } = useTheme()
  const dialog = useDialog()
  const local = useLocal()
  const praex = usePraex()
  const account = usePraexAccount()
  const paths = useTuiPaths()
  const dimensions = useTerminalDimensions()
  void account.refresh(true)
  onMount(() => dialog.setSize("large"))

  const plugins = createMemo(() => {
    const list = sync.data.config.plugin ?? []
    const result = list.map((item) => {
      const value = typeof item === "string" ? item : item[0]
      if (value.startsWith("file://")) {
        const path = fileURLToPath(value)
        const parts = path.split("/")
        const filename = parts.pop() || path
        if (!filename.includes(".")) return { name: filename }
        const basename = filename.split(".")[0]
        if (basename === "index") {
          const dirname = parts.pop()
          const name = dirname || basename
          return { name }
        }
        return { name: basename }
      }
      const index = value.lastIndexOf("@")
      if (index <= 0) return { name: value, version: "latest" }
      const name = value.substring(0, index)
      const version = value.substring(index + 1)
      return { name, version }
    })
    return result.toSorted((a, b) => a.name.localeCompare(b.name))
  })

  const rows = createMemo(() =>
    statusRows({
      version: InstallationVersion,
      signedIn: praex.signedIn(),
      freeName: praex.freeName(),
      account: account.account(),
      model: local.model.parsed().model,
      provider: local.model.current()?.providerID === "praex-cloud" ? undefined : local.model.parsed().provider,
      agent: local.agent.current()?.name,
      approval: local.permission.current(),
      directory: sync.path.directory || paths.cwd,
      configDir: sync.path.config,
      home: sync.path.home || paths.home,
      mcp: sync.data.mcp,
      lsp: sync.data.lsp,
      formatters: sync.data.formatter.filter((item) => item.enabled).map((item) => item.name),
      plugins: plugins(),
    }),
  )

  const tone = (value: StatusTone | undefined) => {
    if (value === "success") return theme.success
    if (value === "warning") return theme.warning
    if (value === "error") return theme.error
    if (value === "muted") return theme.textMuted
    return theme.text
  }

  // One screen line per row, so the list can be given exactly the height it needs (a scrollbox takes
  // all it is allowed) and scrolls only on a short terminal.
  const listHeight = createMemo(() => {
    const height = dimensions().height
    return Math.min(rows().length, Math.max(6, height - Math.floor(height / 4) - 6))
  })

  return (
    <box paddingLeft={2} paddingRight={2} gap={1} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.text} attributes={TextAttributes.BOLD}>
          Status
        </text>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <scrollbox maxHeight={listHeight()}>
        <For each={rows()}>
          {(row) => (
            <Switch>
              <Match when={row.type === "gap"}>
                <box height={1} />
              </Match>
              <Match when={row.type === "fact" && row}>
                {(fact) => (
                  <box flexDirection="row" height={1}>
                    <box width={LABEL_WIDTH} flexShrink={0}>
                      <text fg={theme.textMuted} wrapMode="none">
                        {fact().label}
                      </text>
                    </box>
                    <text fg={tone(fact().tone)} wrapMode="none" flexShrink={1} overflow="hidden">
                      {fact().value}
                    </text>
                  </box>
                )}
              </Match>
              <Match when={row.type === "item" && row}>
                {(item) => (
                  <box flexDirection="row" height={1} gap={1} paddingLeft={LABEL_WIDTH}>
                    <text fg={tone(item().tone)} flexShrink={0}>
                      •
                    </text>
                    <text fg={theme.text} wrapMode="none" flexShrink={1} overflow="hidden">
                      <b>{item().name}</b> <span style={{ fg: theme.textMuted }}>{item().value}</span>
                    </text>
                  </box>
                )}
              </Match>
            </Switch>
          )}
        </For>
      </scrollbox>
    </box>
  )
}
