import type { TuiPlugin, TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { BuiltinTuiPlugin } from "../builtins"
import { createMemo, For, Show } from "solid-js"
import { useCommandShortcut } from "../../keymap"
import { freeModelName } from "../../component/use-praex"

const id = "internal:home-getting-started"

// Shown on the home screen until the user has sent a message in any session; the
// sign-in line stays as long as the hosted Praex account is not connected. Replaces the
// empty space left when the upstream tips were removed (09-03).
// 15 Dec design: three short suggestions on the page column, no heading; the @ / ! / commands hints
// live on the hint line under the prompt.
const TRY = ["Explain what this project does", "Find and fix a TODO", "Write tests for my last change"]

function signedIn(api: TuiPluginApi) {
  const praex = api.state.provider.find((item) => item.id === "praex-cloud")
  return praex?.options?.signedIn === true
}

function View(props: { api: TuiPluginApi; first: boolean; signedIn: boolean }) {
  const theme = () => props.api.theme.current
  const connect = useCommandShortcut("provider.connect")
  // 10-22: named Velox II (retired) and sent people through /connect; the free model's name now comes from
  // the live lineup and /login is the sign-in
  const free = createMemo(() =>
    freeModelName(props.api.state.provider.find((item) => item.id === "praex-cloud")?.models),
  )

  return (
    <box width="100%" maxWidth={90} flexDirection="column" gap={1} paddingBottom={1} flexShrink={1}>
      <Show when={!props.signedIn}>
        <box flexDirection="row">
          <text fg={theme().textMuted} wrapMode="word">
            Try {free()} right now with no sign-in. Type <span style={{ fg: theme().text }}>/login</span> for 7.5x the
            daily limit, or <span style={{ fg: theme().text }}>{connect() || "/keys"}</span> for your own keys.
          </text>
        </box>
      </Show>
      <Show when={props.first}>
        <box flexDirection="column" gap={0}>
          <For each={TRY}>
            {(item) => (
              <text fg={theme().textMuted}>
                {"› "}
                <span style={{ fg: theme().text }}>{item}</span>
              </text>
            )}
          </For>
        </box>
      </Show>
    </box>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 90,
    slots: {
      home_bottom() {
        // "First" means no message sent in any project: the session count is per project,
        // so remember completion globally once any session exists.
        const first = createMemo(() => {
          if (api.state.session.count() > 0) {
            if (!api.kv.get("getting_started_done", false)) api.kv.set("getting_started_done", true)
            return false
          }
          return !api.kv.get("getting_started_done", false)
        })
        const connected = createMemo(() => signedIn(api))
        // not before the data is there: until then everyone looks signed out and new
        const show = createMemo(() => api.state.ready && (first() || !connected()))
        return (
          <Show when={show()}>
            <View api={api} first={first()} signedIn={connected()} />
          </Show>
        )
      },
    },
  })
}

const plugin: BuiltinTuiPlugin = {
  id,
  tui,
}

export default plugin
