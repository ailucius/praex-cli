/** The popup only draws what the service worker reports and sends it the user's button presses. */

type Row = { session: string; title?: string; tabs: number; tabIds: number[] }
type View = { connected: boolean; stopped: boolean; busy: boolean; notInstalled: boolean; sessions: Row[] }
type Reply = { ok: boolean; error?: string; state?: View }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const send = (message: object) => chrome.runtime.sendMessage(message) as Promise<Reply>

let view: View | undefined
let tab: chrome.tabs.Tab | undefined

const isWeb = (t?: chrome.tabs.Tab) => /^https?:\/\//i.test(t?.url ?? "")
const count = (n: number) => `${n} ${n === 1 ? "tab" : "tabs"}`

function render() {
  const v = view ?? { connected: false, stopped: false, busy: false, notInstalled: false, sessions: [] }
  const line = v.busy
    ? "Another browser profile is connected to Praex"
    : v.connected
      ? "Connected to Praex"
      : v.notInstalled
        ? ""
        : "Praex is not running"
  $("connection").textContent = line
  $("connection").hidden = line === ""
  $("install").hidden = !(v.notInstalled && !v.busy && !v.connected)
  $("retry").hidden = !v.busy
  $("hint").textContent = v.stopped ? "Browser control is off." : ""
  $("hint").hidden = !v.stopped

  const list = $("list")
  list.replaceChildren(
    ...v.sessions.map((row) => {
      const item = document.createElement("li")
      const title = document.createElement("span")
      title.className = "title"
      title.textContent = row.title ?? "Praex session"
      const n = document.createElement("span")
      n.className = "count"
      n.textContent = count(row.tabs)
      item.append(title, n)
      return item
    }),
  )
  $("sessions").hidden = v.sessions.length === 0 || !v.connected
  $("share").hidden = !v.connected

  // One action for the current tab: hand it over, or take it back.
  const owner = tab?.id === undefined ? undefined : v.sessions.find((row) => row.tabIds.includes(tab!.id!))
  const primary = $<HTMLButtonElement>("primary")
  const picker = $<HTMLSelectElement>("session")
  const chosen = picker.value
  if (owner) {
    primary.textContent = "Stop sharing this tab"
    primary.disabled = false
    $("pick").hidden = true
    $("note").textContent = "Praex is using this tab."
  } else {
    primary.textContent = "Let Praex use this tab"
    picker.replaceChildren(
      ...v.sessions.map((row) => {
        const option = document.createElement("option")
        option.value = row.session
        option.textContent = row.title ?? "Praex session"
        return option
      }),
    )
    picker.value = v.sessions.some((row) => row.session === chosen) ? chosen : (v.sessions[0]?.session ?? "") // the list is most recent first
    $("pick").hidden = v.sessions.length < 2
    const ready = v.connected && !v.stopped && v.sessions.length > 0 && isWeb(tab)
    primary.disabled = !ready
    $("note").textContent = !isWeb(tab)
      ? "Only web pages can be shared."
      : v.sessions.length === 0
        ? "Start a session in Praex first."
        : "Praex asks before this tab opens a new site."
  }

  const control = $<HTMLButtonElement>("control")
  control.textContent = v.stopped ? "Resume" : "Stop"
}

function show(reply: Reply | undefined) {
  if (reply?.state) view = reply.state
  const error = $("error")
  error.textContent = reply && !reply.ok ? (reply.error ?? "") : ""
  error.hidden = error.textContent === ""
  render()
}

async function refresh() {
  tab = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]
  show(await send({ type: "hands.state" }).catch(() => undefined))
}

$("primary").addEventListener("click", async () => {
  if (tab?.id === undefined || !view) return
  const owner = view.sessions.find((row) => row.tabIds.includes(tab!.id!))
  show(
    await send(
      owner
        ? { type: "hands.unshare", tabId: tab.id }
        : { type: "hands.share", tabId: tab.id, session: $<HTMLSelectElement>("session").value },
    ),
  )
})
$("control").addEventListener("click", async () => show(await send({ type: view?.stopped ? "hands.resume" : "hands.stop" })))
$("retry").addEventListener("click", async () => show(await send({ type: "hands.retry" })))
$("copy").addEventListener("click", async () => {
  await navigator.clipboard.writeText("praex hands install")
  $("copy").textContent = "Copied"
  setTimeout(() => ($("copy").textContent = "Copy"), 1500)
})

$("version").textContent = chrome.runtime.getManifest().version
render()
void refresh()
setInterval(() => void refresh(), 1500)
