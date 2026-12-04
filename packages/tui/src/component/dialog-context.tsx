import { TextAttributes } from "@opentui/core"
import { createMemo, For, onMount, Show } from "solid-js"
import type { AssistantMessage } from "@opencode-ai/sdk/v2"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { useSync } from "../context/sync"
import { Locale } from "../util/locale"
import { bar, contextBreakdown } from "../util/context-breakdown"

const LABEL_WIDTH = 30
const BAR_WIDTH = 24

// /context: what fills the context, on one screen. The first line is the footer's own number; the
// rows under it are estimates and say so (util/context-breakdown.ts).
export function DialogContextUsage(props: { sessionID?: string }) {
  const dialog = useDialog()
  const { theme } = useTheme()
  const sync = useSync()
  onMount(() => dialog.setSize("large"))

  const breakdown = createMemo(() => {
    if (!props.sessionID) return
    const messages = sync.data.message[props.sessionID] ?? []
    const last = messages.findLast(
      (item): item is AssistantMessage => item.role === "assistant" && item.tokens.output > 0,
    )
    if (!last) return
    const limit = sync.data.provider.find((item) => item.id === last.providerID)?.models[last.modelID]?.limit.context
    return contextBreakdown({ messages, parts: sync.data.part, limit })
  })

  return (
    <box paddingLeft={2} paddingRight={2} gap={1} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text attributes={TextAttributes.BOLD} fg={theme.text}>
          Context
        </text>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <Show
        when={breakdown()}
        fallback={
          <text fg={theme.textMuted} wrapMode="word">
            {props.sessionID
              ? "Nothing to show yet. The context is measured after the first reply."
              : "Open a session to see what fills its context."}
          </text>
        }
      >
        {(data) => {
          const high = () => (data().pct ?? 0) >= 70
          const used = () => bar(data().limit ? data().total / data().limit! : 1, LABEL_WIDTH + BAR_WIDTH + 1)
          return (
            <>
              <box>
                <text fg={theme.text}>
                  {data().label}
                  <Show when={data().limit} fallback={<span style={{ fg: theme.textMuted }}> in the context</span>}>
                    <span style={{ fg: theme.textMuted }}>
                      {" "}
                      tokens · {data().pct}% used · {Locale.number(data().free ?? 0)} free
                    </span>
                  </Show>
                </text>
                <Show when={data().limit}>
                  <text wrapMode="none">
                    <span style={{ fg: high() ? theme.warning : theme.primary }}>{used().filled}</span>
                    <span style={{ fg: theme.borderSubtle }}>{used().empty}</span>
                  </text>
                </Show>
              </box>
              <box>
                <For each={data().categories}>
                  {(item) => {
                    const share = () => bar(data().total > 0 ? item.tokens / data().total : 0, BAR_WIDTH)
                    return (
                      <box flexDirection="row" gap={1} height={1}>
                        <box width={LABEL_WIDTH} flexShrink={0}>
                          <text fg={theme.text} wrapMode="none">
                            {item.label}
                          </text>
                        </box>
                        <text wrapMode="none" flexShrink={0}>
                          <span style={{ fg: theme.primary }}>{share().filled}</span>
                          <span style={{ fg: theme.borderSubtle }}>{share().empty}</span>
                        </text>
                        <text fg={theme.text} wrapMode="none" flexShrink={0}>
                          {Locale.number(item.tokens).padStart(7)}
                        </text>
                        <text fg={theme.textMuted} wrapMode="none" flexShrink={0}>
                          estimate
                        </text>
                      </box>
                    )
                  }}
                </For>
              </box>
              <text fg={theme.textMuted} wrapMode="word">
                The total is exact, from the last reply. The split is an estimate from text length, about 4
                characters per token. System and tool definitions is what is left of the total after the other
                rows.
                {data().images > 0 ? ` Images (${data().images}) are in that row too.` : ""}
                {data().compacted ? " This session was compacted: older turns are counted as their summary." : ""}
                {data().rough ? " The measured rows add up to more than the total, so read them as rough." : ""}
              </text>
            </>
          )
        }}
      </Show>
    </box>
  )
}
