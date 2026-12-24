import { Prompt, type PromptRef } from "../component/prompt"
import { Show, createEffect, createMemo, createSignal, onMount } from "solid-js"
import { RGBA } from "@opentui/core"
import { useSync } from "../context/sync"
import { Toast } from "../ui/toast"
import { useArgs } from "../context/args"
import { useRouteData } from "../context/route"
import { usePromptRef } from "../context/prompt"
import { useLocal } from "../context/local"
import { usePluginRuntime } from "../plugin/runtime"
import { useEditorContext } from "../context/editor"
import { useTheme } from "../context/theme"
import { useDirectory } from "../context/directory"
import { HomeSessionDestinationProvider, useHomeSessionDestination } from "./home/session-destination"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { abbreviateHome } from "../runtime"
import { useTuiPaths } from "../context/runtime"
import { modelLabel, spacedCaps, statusLine, STATUS_GAP, versionLabel } from "../util/start-screen"
import { modeLabel } from "../util/mode-cycle"
import { fillEarlyKeys } from "../util/early-keys"
import { useCommandShortcut } from "../keymap"
import { usePraex } from "../component/use-praex"
import { useKV } from "../context/kv"
import { TIDE_GLYPH } from "../component/spinner"

let once = false
// 15 Dec design: the start screen's input reads "Ask anything, or / for commands" (no rotating examples);
// shell mode keeps its examples.
const placeholder = {
  shell: ["ls -la", "git status", "pwd"],
}

// The tide mark is the brand purple, also under the terminal-adaptive "system" theme.
const BRAND = RGBA.fromHex("#cf4a93")
const WORDMARK = spacedCaps("Praex")

// Footer and status copy uses the short spelling people type: "esc", not "escape".
function shortKey(value: string) {
  return value.replace(/\bescape\b/g, "esc")
}

// 15 Dec design: the wordmark in spaced capitals with the tide mark, the version on the right, and
// one status line under it (model, folder, approval mode). No box around the mark. The folder is
// ~-abbreviated and cut to fit, and it is the only place the start screen shows it.
function HomeHeader() {
  const pluginRuntime = usePluginRuntime()
  const sync = useSync()
  const paths = useTuiPaths()
  const local = useLocal()
  const praex = usePraex()
  const kv = useKV()
  const args = useArgs()
  const { theme } = useTheme()
  const dimensions = useTerminalDimensions()
  const destination = useHomeSessionDestination()
  const fallback = useDirectory()
  const modeKey = useCommandShortcut("permission.mode.cycle")
  const version = versionLabel(InstallationVersion)
  const directory = createMemo(() => {
    const selected = destination?.destination()
    if (!selected || selected.type === "new") return fallback()
    const out = abbreviateHome(selected.directory, paths.home)
    const branch = selected.directory === (sync.path.directory || paths.cwd) ? sync.data.vcs?.branch : undefined
    return branch ? `${out}:${branch}` : out
  })
  const model = createMemo(() => {
    // the start: the name shown last time, until this time's is known
    if (!sync.ready || !local.model.ready) return args.model || args.agent ? "" : kv.get("start_model", "")
    const current = local.model.current()
    const parsed = local.model.parsed()
    const hosted = current?.providerID === "praex-cloud"
    return modelLabel({
      model: parsed.model,
      provider: hosted ? undefined : parsed.provider,
      agent: local.agent.current()?.name,
      effort: local.model.variant.current(),
      // The free model works without an account; the start screen's sign-in line already says so.
      signedOut: hosted && !praex.signedIn() && !/·\s*free$/i.test(parsed.model),
    })
  })
  createEffect(() => {
    if (sync.ready && local.model.ready && local.model.current() && kv.get("start_model") !== model())
      kv.set("start_model", model())
  })
  const approval = createMemo(() => local.permission.current())
  const mode = createMemo(() => local.mode.current())
  // Amber only while tools run without asking (a real warning); plan mode reads in the text colour.
  const modeColor = createMemo(() =>
    approval() === "auto" ? theme.warning : mode() === "plan" ? theme.text : theme.textMuted,
  )
  // 2+2 page padding.
  const line = createMemo(() =>
    statusLine({
      model: model(),
      directory: directory(),
      mode: modeLabel(mode(), approval()),
      modeKey: shortKey(modeKey()),
      width: Math.max(12, dimensions().width - 4),
    }),
  )

  return (
    <box flexDirection="column" paddingTop={1} flexShrink={0}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <pluginRuntime.Slot name="home_logo" mode="replace">
          <text wrapMode="none" flexShrink={0}>
            <span style={{ fg: theme.markdownHeading, bold: true }}>{WORDMARK}</span>
            <span style={{ fg: BRAND }}>{"  " + TIDE_GLYPH}</span>
          </text>
        </pluginRuntime.Slot>
        <text fg={theme.textMuted} wrapMode="none" flexShrink={0}>
          {version}
        </text>
      </box>
      <text wrapMode="none">
        <span style={{ fg: theme.text }}>{line().model}</span>
        <Show when={line().directory}>
          <span style={{ fg: theme.textMuted }}>
            {line().model ? STATUS_GAP : ""}
            {line().directory}
          </span>
        </Show>
        <span style={{ fg: modeColor() }}>
          {STATUS_GAP}
          {line().mode}
        </span>
      </text>
    </box>
  )
}

export function Home() {
  const pluginRuntime = usePluginRuntime()
  const sync = useSync()
  const route = useRouteData("home")
  const promptRef = usePromptRef()
  const [ref, setRef] = createSignal<PromptRef | undefined>()
  const args = useArgs()
  const local = useLocal()
  const editor = useEditorContext()
  const renderer = useRenderer()
  let sent = false

  onMount(() => {
    editor.clearSelection()
  })

  const bind = (r: PromptRef | undefined) => {
    setRef(r)
    promptRef.set(r)
    if (once || !r) return
    if (route.prompt) {
      r.set(route.prompt)
      once = true
      return
    }
    if (args.prompt) {
      r.set({ input: args.prompt, parts: [] })
      once = true
      return
    }
  }

  // On the way to a session, what was typed early is meant for that one, unless there is nothing to continue.
  createEffect(() => {
    const r = ref()
    if (!r || args.prompt || route.prompt || args.sessionID) return
    if (args.continue && (!sync.ready || sync.data.session.some((x) => x.parentID === undefined))) return
    fillEarlyKeys(renderer, r)
  })

  // Wait for sync and model store to be ready before auto-submitting --prompt
  createEffect(() => {
    const r = ref()
    if (sent) return
    if (!r) return
    if (!sync.ready || !local.model.ready) return
    if (!args.prompt) return
    if (r.current.input !== args.prompt) return
    sent = true
    r.submit()
  })

  // Claude-style anatomy: compact header top-left, empty middle, prompt pinned to the
  // bottom, status bar (home_footer) underneath.
  return (
    <HomeSessionDestinationProvider>
      <box flexGrow={1} paddingLeft={2} paddingRight={2}>
        <HomeHeader />
        {/* At least one blank row under the header, so short terminals do not glue the
            sign-in line to the directory. */}
        <box flexGrow={1} minHeight={1} />
        <pluginRuntime.Slot name="home_bottom" />
        <box width="100%" zIndex={1000} flexShrink={0}>
          <pluginRuntime.Slot name="home_prompt" mode="replace" ref={bind}>
            <Prompt
              ref={bind}
              right={<pluginRuntime.Slot name="home_prompt_right" />}
              placeholders={placeholder}
              statusInHeader
            />
          </pluginRuntime.Slot>
        </box>
        <Toast />
      </box>
      <box width="100%" flexShrink={0}>
        <pluginRuntime.Slot name="home_footer" mode="single_winner" />
      </box>
    </HomeSessionDestinationProvider>
  )
}
