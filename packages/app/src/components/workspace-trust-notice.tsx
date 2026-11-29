import { For, onMount } from "solid-js"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { authTokenFromCredentials } from "@/utils/server"
import { showToast } from "@/utils/toast"
import { isWorkspaceTrust, markAsked, noticeLines, shouldAsk, type WorkspaceTrust } from "./workspace-trust"

function DialogWorkspaceTrust(props: { trust: WorkspaceTrust; onChoose: (trust: boolean) => void }) {
  const dialog = useDialog()
  const language = useLanguage()
  const choose = (trust: boolean) => {
    props.onChoose(trust)
    dialog.close()
  }
  return (
    <Dialog title={language.t("workspace.trust.title")} transition>
      <div class="flex flex-col gap-3 px-6 pb-6 text-left">
        <div class="text-14-regular text-text-weak [overflow-wrap:anywhere]">
          {language.t("workspace.trust.intro", { root: props.trust.root })}
        </div>
        <ul class="flex flex-col gap-1 rounded-lg border border-border-weak-base bg-background-stronger px-3 py-2">
          <For each={noticeLines(props.trust.items)}>
            {(line) => <li class="text-13-regular text-text-strong [overflow-wrap:anywhere]">{line}</li>}
          </For>
        </ul>
        <div class="text-13-regular text-text-weak">{language.t("workspace.trust.note")}</div>
        <div class="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => choose(false)}>
            {language.t("workspace.trust.restrict")}
          </Button>
          <Button variant="primary" onClick={() => choose(true)}>
            {language.t("workspace.trust.trust")}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

/** Mounted once per open folder: asks about an undecided restricted root, once per run. Renders nothing. */
export function WorkspaceTrustNotice(props: { directory: string }) {
  const server = useServer()
  const platform = usePlatform()
  const dialog = useDialog()
  const language = useLanguage()

  const request = (init?: RequestInit) => {
    const conn = server.current
    if (!conn) return Promise.resolve(undefined)
    const headers: Record<string, string> = {
      "x-opencode-directory": encodeURIComponent(props.directory),
      "content-type": "application/json",
      ...(conn.http.password
        ? {
            Authorization: `Basic ${authTokenFromCredentials({ username: conn.http.username, password: conn.http.password })}`,
          }
        : {}),
    }
    return (platform.fetch ?? fetch)(`${conn.http.url}/config/trust`, { ...init, headers })
      .then((res) => (res.ok ? res.json() : undefined))
      .catch(() => undefined)
  }

  const decide = async (trust: boolean) => {
    const result = await request({ method: "POST", body: JSON.stringify({ trust }) })
    if (!isWorkspaceTrust(result)) {
      showToast({ variant: "error", title: language.t("workspace.trust.error") })
      return
    }
    showToast({
      variant: "success",
      icon: "circle-check",
      title: language.t(trust ? "workspace.trust.trusted" : "workspace.trust.restricted"),
    })
  }

  onMount(() => {
    void request().then((trust) => {
      if (!isWorkspaceTrust(trust) || !shouldAsk(trust)) return
      if (!markAsked(`${server.current?.http.url ?? ""}|${trust.root}`)) return
      dialog.show(() => <DialogWorkspaceTrust trust={trust} onChoose={(choice) => void decide(choice)} />)
    })
  })

  return null
}
