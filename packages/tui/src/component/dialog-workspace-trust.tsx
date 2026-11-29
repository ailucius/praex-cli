import { TextAttributes } from "@opentui/core"
import { createStore } from "solid-js/store"
import { For, Show } from "solid-js"
import { useSDK } from "../context/sdk"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { useBindings } from "../keymap"

// 29 Nov (workspace trust): the first time Praex opens a project whose own config wants to run code or change
// permission rules, those parts are skipped and this notice lists them once, with Trust this folder or Keep
// restricted. The choice is saved per canonical project root in the user's state folder. /trust reopens it.

export type WorkspaceTrustItem = { kind: string; text: string; source: string }
export type WorkspaceTrust = {
  root: string
  status: "none" | "trusted" | "restricted"
  decided: boolean
  forced: boolean
  items: WorkspaceTrustItem[]
}

/** Show the notice only for a restricted root nobody has decided on yet. */
export function shouldAsk(trust: WorkspaceTrust | undefined) {
  return !!trust && trust.status === "restricted" && !trust.decided && trust.items.length > 0
}

/** The notice's lines: one per item, without repeats, at most `max` with a count of the rest. */
export function noticeLines(items: WorkspaceTrustItem[], max = 8) {
  const unique = Array.from(new Set(items.map((item) => item.text)))
  if (unique.length <= max) return unique
  return [...unique.slice(0, max), `and ${unique.length - max} more`]
}

const OPTIONS = ["restrict", "trust"] as const

function DialogWorkspaceTrust(props: { trust: WorkspaceTrust; onChoose: (trust: boolean) => void }) {
  const dialog = useDialog()
  const { theme } = useTheme()
  const [store, setStore] = createStore({ active: "restrict" as (typeof OPTIONS)[number] })
  const choose = (key: (typeof OPTIONS)[number]) => {
    props.onChoose(key === "trust")
    dialog.clear()
  }
  const toggle = () => setStore("active", store.active === "trust" ? "restrict" : "trust")

  useBindings(() => ({
    bindings: [
      { key: "return", desc: "Confirm choice", group: "Dialog", cmd: () => choose(store.active) },
      { key: "left", desc: "Previous option", group: "Dialog", cmd: toggle },
      { key: "right", desc: "Next option", group: "Dialog", cmd: toggle },
    ],
  }))

  return (
    <box paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text attributes={TextAttributes.BOLD} fg={theme.text}>
          Trust this folder?
        </text>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <text fg={theme.textMuted} wrapMode="word">
        {props.trust.root} has its own Praex config that wants to:
      </text>
      <box>
        <For each={noticeLines(props.trust.items)}>{(line) => <text fg={theme.text}>{`  ${line}`}</text>}</For>
      </box>
      <text fg={theme.textMuted} wrapMode="word">
        These are off until you trust the folder. Reading files and asking before changes work either way.
      </text>
      <Show when={props.trust.items.some((item) => item.text.startsWith("Load the terminal UI plugin"))}>
        <text fg={theme.textMuted} wrapMode="word">
          Terminal UI plugins load the next time you start Praex here.
        </text>
      </Show>
      <box flexDirection="row" justifyContent="flex-end" paddingBottom={1} gap={1}>
        <For each={OPTIONS}>
          {(key) => (
            <box
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={key === store.active ? theme.primary : undefined}
              onMouseUp={() => choose(key)}
            >
              <text fg={key === store.active ? theme.selectedListItemText : theme.textMuted}>
                {key === "trust" ? "Trust this folder" : "Keep restricted"}
              </text>
            </box>
          )}
        </For>
      </box>
    </box>
  )
}

export function useWorkspaceTrust() {
  const sdk = useSDK()
  const dialog = useDialog()
  const toast = useToast()
  const headers = () => ({
    "x-opencode-directory": encodeURIComponent(sdk.directory ?? ""),
    "content-type": "application/json",
  })

  const read = async (): Promise<WorkspaceTrust | undefined> => {
    const res = await sdk.fetch(`${sdk.url}/config/trust`, { headers: headers() }).catch(() => undefined)
    return res?.ok ? ((await res.json()) as WorkspaceTrust) : undefined
  }

  const decide = async (trust: boolean) => {
    const res = await sdk
      .fetch(`${sdk.url}/config/trust`, { method: "POST", headers: headers(), body: JSON.stringify({ trust }) })
      .catch(() => undefined)
    if (!res?.ok) return toast.show({ variant: "error", message: "Couldn't save the choice for this folder." })
    toast.show({
      variant: "info",
      message: trust
        ? "Folder trusted. Its plugins, MCP servers and rules are loading."
        : "Kept restricted. Run /trust to change this.",
      duration: 4000,
    })
  }

  const show = (trust: WorkspaceTrust) =>
    dialog.replace(() => <DialogWorkspaceTrust trust={trust} onChoose={(choice) => void decide(choice)} />)

  /** At startup: ask once if this root is restricted and undecided. */
  const check = async () => {
    const trust = await read()
    if (shouldAsk(trust)) show(trust!)
  }

  /** /trust: show the notice again, or say there is nothing to decide. */
  const open = async () => {
    const trust = await read()
    if (!trust) return toast.show({ variant: "error", message: "Couldn't read this folder's trust setting." })
    if (trust.status === "none")
      return toast.show({ variant: "info", message: "This folder's config runs nothing, so there is nothing to trust." })
    if (trust.forced)
      return toast.show({ variant: "info", message: "Trusted for this run by --trust-workspace or PRAEX_TRUST_WORKSPACE." })
    show(trust)
  }

  return { check, open }
}
