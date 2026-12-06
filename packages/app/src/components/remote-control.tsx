// Stage 2 item 14 part C (6 Dec): Remote Control in the desktop. The same tunnel and gates as the terminal's /rc, run by
// this computer's own server, scoped to the project it is turned on in. Offered only in the desktop, and only while
// the window talks to that server (not a WSL or custom server).
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { Spinner } from "@opencode-ai/ui/spinner"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { getFilename } from "@opencode-ai/core/util/path"
import { createMemo, createSignal, Match, Show, Switch } from "solid-js"
import { encode } from "uqr"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { ServerConnection, useServer } from "@/context/server"
import {
  REMOTE_CONTROL_LINK,
  type RemoteControlFailure,
  type RemoteControlPlatform,
  type RemoteControlState,
} from "@/remote-control"
import { showToast } from "@/utils/toast"
import { openPraexSignIn } from "./praex-sign-in-card"
import { remoteControlActive, remoteControlView, type RemoteControlError } from "./remote-control-view"

export { remoteControlActive, remoteControlFolder, sameFolder } from "./remote-control-view"

/** The platform's Remote Control, when this window may offer it. */
export function useRemoteControl() {
  const platform = usePlatform()
  const server = useServer()
  return createMemo<RemoteControlPlatform | undefined>(() => {
    const conn = server.current
    if (!platform.remoteControl || !conn || !ServerConnection.builtin(conn)) return
    return platform.remoteControl
  })
}

const ERROR_KEY = {
  "signed-out": "remote.error.signedOut",
  "too-many": "remote.error.tooMany",
  connection: "remote.error.connection",
  folder: "remote.error.folder",
} as const satisfies Record<RemoteControlError, string>

/** A QR code drawn from its modules, dark on white whatever the theme, so every phone camera reads it. */
function QRCode(props: { value: string; label: string }) {
  const qr = createMemo(() => encode(props.value, { ecc: "M" }))
  const path = createMemo(() => {
    let d = ""
    qr().data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`
      }),
    )
    return d
  })
  const quiet = 3
  return (
    <svg
      viewBox={`${-quiet} ${-quiet} ${qr().size + quiet * 2} ${qr().size + quiet * 2}`}
      shape-rendering="crispEdges"
      role="img"
      aria-label={props.label}
      class="size-44 shrink-0 rounded-sm"
    >
      <rect x={-quiet} y={-quiet} width={qr().size + quiet * 2} height={qr().size + quiet * 2} fill="#ffffff" />
      <path d={path()} fill="#141017" />
    </svg>
  )
}

export function DialogRemoteControl(props: { folder: string }) {
  const remote = useRemoteControl()
  const dialog = useDialog()
  const language = useLanguage()
  const [failure, setFailure] = createSignal<RemoteControlFailure>()
  const [busy, setBusy] = createSignal(false)
  const state = (): RemoteControlState => remote()?.state() ?? { status: { state: "off" } }
  const view = createMemo(() => remoteControlView(state(), props.folder, failure()))
  const name = (folder: string) => getFilename(folder) || folder

  const turnOn = async () => {
    const rc = remote()
    if (!rc || busy()) return
    setBusy(true)
    setFailure(undefined)
    const result = await rc
      .start(props.folder)
      .catch(() => ({ ok: false as const, code: "connection" as const, message: "" }))
    setBusy(false)
    if (!result.ok) setFailure(result.code)
  }

  const turnOff = async () => {
    const rc = remote()
    if (!rc) return
    setFailure(undefined)
    await rc.stop().catch(() => undefined)
    // done: the dialog closes and the toast says so
    dialog.close()
    showToast({ variant: "default", title: language.t("remote.toast.off") })
  }

  return (
    <Dialog title={language.t("remote.title")} description={language.t("remote.description")} fit>
      <div class="flex flex-col gap-4 pl-6 pr-2.5 pb-3 self-stretch" data-component="remote-control-dialog">
        <Switch>
          <Match when={view().kind === "off"}>
            <div class="text-12-regular text-text-weak">
              {language.t("remote.folder", { name: name(props.folder) })}
            </div>
            <div class="flex justify-end">
              <Button variant="primary" size="large" disabled={busy()} onClick={turnOn} data-action="remote-turn-on">
                {language.t("remote.turnOn")}
              </Button>
            </div>
          </Match>

          <Match when={view().kind === "connecting"}>
            <div class="flex items-center gap-2 text-13-regular text-text-base" role="status">
              <Spinner class="size-4" />
              {language.t("remote.connecting")}
            </div>
          </Match>

          <Match when={view().kind === "on" || view().kind === "reconnecting"}>
            <div class="flex gap-4 items-start">
              <QRCode value={`https://${REMOTE_CONTROL_LINK}`} label={language.t("remote.qr")} />
              <div class="flex flex-col gap-2 min-w-0">
                <div class="flex items-center gap-2 text-13-medium text-text-strong" role="status">
                  <span class="size-1.5 shrink-0 rounded-full bg-text-interactive-base" />
                  {view().kind === "on"
                    ? language.t("remote.on", { name: name(props.folder) })
                    : language.t("remote.reconnecting")}
                </div>
                <div class="text-12-regular text-text-base">{language.t("remote.open")}</div>
                <div class="text-12-regular text-text-weak">{language.t("remote.account")}</div>
              </div>
            </div>
            <div class="flex justify-end">
              <Button variant="secondary" size="large" onClick={turnOff} data-action="remote-turn-off">
                {language.t("remote.turnOff")}
              </Button>
            </div>
          </Match>

          <Match when={view().kind === "elsewhere"}>
            {(() => {
              const v = view() as { kind: "elsewhere"; folder: string }
              return (
                <>
                  <div class="text-13-regular text-text-base">
                    {language.t("remote.elsewhere", { name: name(v.folder) })}
                  </div>
                  <div class="flex justify-end gap-2">
                    <Button variant="ghost" size="large" onClick={turnOff} data-action="remote-turn-off">
                      {language.t("remote.turnOff")}
                    </Button>
                    <Button variant="primary" size="large" disabled={busy()} onClick={turnOn} data-action="remote-move">
                      {language.t("remote.moveHere", { name: name(props.folder) })}
                    </Button>
                  </div>
                </>
              )
            })()}
          </Match>

          <Match when={view().kind === "error"}>
            {(() => {
              const error = () => (view() as { kind: "error"; error: RemoteControlError }).error
              return (
                <>
                  <div class="text-13-regular text-text-base" role="alert">
                    {language.t(ERROR_KEY[error()])}
                  </div>
                  <div class="flex justify-end gap-2">
                    <Show
                      when={error() === "signed-out"}
                      fallback={
                        <Button variant="primary" size="large" disabled={busy()} onClick={turnOn}>
                          {language.t("remote.tryAgain")}
                        </Button>
                      }
                    >
                      <Button
                        variant="primary"
                        size="large"
                        onClick={() => {
                          dialog.close()
                          openPraexSignIn(dialog)
                        }}
                      >
                        {language.t("remote.signIn")}
                      </Button>
                    </Show>
                  </div>
                </>
              )
            })()}
          </Match>
        </Switch>
      </div>
    </Dialog>
  )
}

/** The session header's Remote Control button: a phone, with the identity's dot while it is on. */
export function RemoteControlButton(props: { folder: string; v2?: boolean }) {
  const remote = useRemoteControl()
  const dialog = useDialog()
  const language = useLanguage()
  const active = createMemo(() => {
    const rc = remote()
    return !!rc && remoteControlActive(rc.state())
  })
  const label = () => (active() ? language.t("remote.button.on") : language.t("remote.title"))
  const open = () => dialog.show(() => <DialogRemoteControl folder={props.folder} />)
  const icon = () => (
    <span class="relative flex items-center justify-center">
      <Icon size="small" name="mobile" />
      <Show when={active()}>
        <span
          class="absolute -top-0.5 -right-1 size-1.5 rounded-full bg-text-interactive-base"
          data-slot="remote-control-on"
        />
      </Show>
    </span>
  )
  return (
    <Show when={remote()}>
      <Tooltip placement="bottom" value={label()}>
        <Show
          when={props.v2}
          fallback={
            <Button
              variant="ghost"
              class="titlebar-icon w-8 h-6 p-0 box-border shrink-0"
              onClick={open}
              aria-label={label()}
              aria-haspopup="dialog"
              data-action="remote-control"
            >
              {icon()}
            </Button>
          }
        >
          <IconButtonV2
            type="button"
            variant="ghost-muted"
            size="large"
            class="!w-9 shrink-0"
            onClick={open}
            aria-label={label()}
            aria-haspopup="dialog"
            data-action="remote-control"
            icon={icon()}
          />
        </Show>
      </Tooltip>
    </Show>
  )
}
