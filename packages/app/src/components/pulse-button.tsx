import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { createEffect, createMemo, createRoot, createSignal, onCleanup, Show, type Accessor, type Setter } from "solid-js"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import {
  countPulsePending,
  createPulseClient,
  isPulseUnsupportedError,
  pulseAuthHeaders,
} from "./pulse-api"

const POLL_INTERVAL_MS = 60_000

type PulseBadgeStore = {
  pending: Accessor<number>
  setPending: Setter<number>
  last: number
  unsupported: boolean
  inFlight?: Promise<void>
}

const stores = new Map<string, PulseBadgeStore>()

function storeFor(url: string): PulseBadgeStore {
  const existing = stores.get(url)
  if (existing) return existing
  const [pending, setPending] = createRoot(() => createSignal(0))
  const next: PulseBadgeStore = {
    pending,
    setPending,
    last: 0,
    unsupported: false,
  }
  stores.set(url, next)
  return next
}

export function syncPulsePendingCount(serverUrl: string, count: number) {
  if (!serverUrl) return
  const store = storeFor(serverUrl)
  store.unsupported = false
  store.last = Date.now()
  store.setPending(Math.max(0, count))
}

export function PulseIcon(props: { class?: string }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      class={props.class ?? "size-4 shrink-0"}
    >
      <path
        d="M2 10H5.2L7.4 4.5L10.4 15.5L12.8 10H18"
        stroke="currentColor"
        stroke-width="1.4"
        stroke-linecap="square"
        stroke-linejoin="round"
      />
    </svg>
  )
}

export function PulseButton(props: { folder?: string; v2?: boolean }) {
  const server = useServer()
  const platform = usePlatform()
  const dialog = useDialog()

  const serverUrl = createMemo(() => server.current?.http.url ?? "")
  const pending = createMemo(() => {
    const url = serverUrl()
    if (!url) return 0
    return storeFor(url).pending()
  })

  createEffect(() => {
    const conn = server.current
    if (!conn) return
    const url = conn.http.url
    const store = storeFor(url)
    const client = createPulseClient(url, platform.fetch ?? fetch, {
      headers: pulseAuthHeaders(conn.http),
    })

    const poll = (force = false) => {
      if (store.unsupported) return
      if (store.inFlight) return
      if (!force && Date.now() - store.last < POLL_INTERVAL_MS) return
      store.last = Date.now()
      store.inFlight = client
        .snapshot()
        .then((snapshot) => {
          store.unsupported = false
          store.setPending(countPulsePending(snapshot))
        })
        .catch((err) => {
          if (isPulseUnsupportedError(err)) {
            store.unsupported = true
            store.setPending(0)
          }
        })
        .finally(() => {
          store.inFlight = undefined
        })
    }

    poll()
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      poll()
    }, POLL_INTERVAL_MS)

    onCleanup(() => {
      window.clearInterval(timer)
    })
  })

  const badgeText = createMemo(() => {
    const count = pending()
    if (count <= 0) return ""
    return count > 99 ? "99+" : String(count)
  })

  const label = createMemo(() => {
    const count = pending()
    if (count <= 0) return "Pulse"
    return `Pulse (${count} awaiting review)`
  })

  const open = () => {
    const folder = props.folder
    void import("./dialog-pulse").then((mod) => {
      dialog.show(() => <mod.DialogPulse folder={folder} />)
    })
  }

  const v2Icon = () => (
    <span class="relative flex items-center justify-center">
      <PulseIcon />
      <Show when={badgeText()}>
        {(text) => (
          <span
            class="absolute -top-1.5 -right-2 min-w-[14px] h-[14px] px-1 rounded-full bg-[var(--accent-base)] text-[var(--text-on-accent,#ffffff)] font-mono text-[9px] font-medium leading-[14px] text-center tabular-nums"
            data-slot="pulse-pending-badge"
          >
            {text()}
          </span>
        )}
      </Show>
    </span>
  )

  return (
    <Show when={server.current}>
      <Tooltip placement="bottom" value={label()}>
        <Show
          when={props.v2}
          fallback={
            <Button
              variant="ghost"
              class="group/pulse titlebar-icon h-6 px-1.5 min-w-8 gap-1.5 box-border shrink-0"
              onClick={open}
              aria-label={label()}
              aria-haspopup="dialog"
              data-action="pulse"
            >
              <PulseIcon class="size-3.5 shrink-0 text-icon-base group-hover/pulse:text-icon-strong" />
              <span class="hidden sm:inline text-12-medium text-text-weak group-hover/pulse:text-text-strong">
                Pulse
              </span>
              <Show when={badgeText()}>
                {(text) => (
                  <span
                    class="min-w-[15px] h-[15px] px-1 rounded-full bg-[var(--accent-base)] text-[var(--text-on-accent,#ffffff)] font-mono text-[10px] font-medium leading-[15px] text-center tabular-nums"
                    data-slot="pulse-pending-badge"
                  >
                    {text()}
                  </span>
                )}
              </Show>
            </Button>
          }
        >
          <IconButtonV2
            type="button"
            variant="ghost-muted"
            size="large"
            class="!w-9 shrink-0 overflow-visible"
            onClick={open}
            aria-label={label()}
            aria-haspopup="dialog"
            data-action="pulse"
            icon={v2Icon()}
          />
        </Show>
      </Tooltip>
    </Show>
  )
}
