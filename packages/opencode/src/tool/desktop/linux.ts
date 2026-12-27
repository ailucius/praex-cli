// 27 Dec: Linux desktop control through AT-SPI, the accessibility service that screen readers use. It gives the buttons and
// fields of a window by name on X11 and Wayland, and presses or fills them without the mouse, so the user can go on
// working. The helper is Python because the AT-SPI bindings come with GNOME and KDE desktops there (python3-gobject).
import { isBlockedTargetWindow, type ActiveWindowInfo, type CommandSpec } from "./backend"

export type LinuxElement = {
  /** Where it sits: process id and child numbers from the application down. */
  path: string
  role: string
  name: string
  value?: string
  states: string[]
  editable: boolean
}

export type LinuxRead = {
  active: ActiveWindowInfo | null
  windows: string[]
  elements: LinuxElement[]
  more: boolean
  /** The accessibility service was off and this read turned it on. */
  woke?: boolean
  hint?: string
}

export type LinuxAct =
  | { action: "press"; path: string; role: string; name: string }
  | { action: "fill"; path: string; role: string; name: string; text: string }
  | { action: "open"; app: string }

export type LinuxDone =
  | { ok: true; after?: LinuxRead; menu?: LinuxElement[]; slow?: boolean }
  | { ok: false; missing?: boolean; error: string }

const HELPER = String.raw`
import json, os, sys, time
# an application started here must not hold the pipe that Praex reads, or the call would wait until it closes
pipe, null = os.dup(1), os.open(os.devnull, os.O_RDWR)
for fd in (0, 1, 2): os.dup2(null, fd)
def out(value):
    data = (json.dumps(value) + "\n").encode()
    while data: data = data[os.write(pipe, data):]
    os._exit(0)
try:
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi, Gio, GLib
except Exception:
    out({"error": "missing"})
import subprocess
S = Atspi.StateType
LIMIT, TEXT = 150, 200
WINDOWS = ("frame", "window", "dialog", "alert", "file chooser")
MENU = ("menu", "menu item", "check menu item", "radio menu item")
SKIP = {"filler", "panel", "separator", "scroll bar", "redundant object", "section", "layered pane", "split pane", "viewport", "unknown", "invalid", "popup menu"}
want = json.loads(sys.argv[1])

def status(value=None):
    base = ["busctl", "--user", "--timeout=2"]
    where = ["org.a11y.Bus", "/org/a11y/bus", "org.a11y.Status", "IsEnabled"]
    try:
        if value is None:
            return subprocess.run(base + ["get-property"] + where, capture_output=True, text=True, timeout=3).stdout.strip() != "b false"
        subprocess.run(base + ["set-property"] + where + ["b", "true"], capture_output=True, timeout=3)
    except Exception:
        return True

woke = not status()
# applications start to answer only once a program says that it reads them
if woke: status(True)
Atspi.init()
Atspi.set_timeout(800, 1500)
if woke: time.sleep(1.2)

def kids(node):
    for i in range(min(node.get_child_count(), 500)):
        child = node.get_child_at_index(i)
        if child is not None: yield i, child

def has(node, state):
    return node.get_state_set().contains(state)

def windows():
    found = []
    for _, app in kids(Atspi.get_desktop(0)):
        try:
            name, pid = app.get_name() or "", app.get_process_id()
            if pid == os.getpid(): continue
            for i, window in kids(app):
                if window.get_role_name() in WINDOWS and has(window, S.SHOWING):
                    found.append({"app": name, "title": window.get_name() or "", "pid": pid, "path": "%d/%d" % (pid, i), "node": window, "rank": 2 * has(window, S.ACTIVE) + has(window, S.MODAL)})
        except Exception:
            continue
    return found

def text_of(node):
    iface = node.get_text_iface()
    if iface is None: return None
    count = Atspi.Text.get_character_count(iface)
    return Atspi.Text.get_text(iface, 0, min(count, TEXT)) + ("..." if count > TEXT else "")

def secret(node):
    # GTK 4 shows a masked entry as a plain text field that reads as dots
    if node.get_role_name() == "password text": return True
    value = text_of(node)
    return bool(value) and set(value.rstrip(".")) <= {"\u2022", "\u25cf", "*"} and has(node, S.EDITABLE)

def name_of(node):
    name = (node.get_name() or "").strip()
    if not name:
        for relation in node.get_relation_set() or []:
            if relation.get_relation_type() == Atspi.RelationType.LABELLED_BY and relation.get_n_targets():
                name = (relation.get_target(0).get_name() or "").strip()
                break
    return (name or (node.get_description() or "").strip())[:TEXT]

def actions_of(node):
    iface = node.get_action_iface()
    if iface is None: return []
    return [Atspi.Action.get_action_name(iface, i) or "" for i in range(Atspi.Action.get_n_actions(iface))]

def describe(node, path):
    hide = secret(node)
    role, name = "password text" if hide else node.get_role_name(), name_of(node)
    value = None if hide else text_of(node)
    states = [label for state, label in ((S.FOCUSED, "focused"), (S.CHECKED, "checked"), (S.SELECTED, "selected"), (S.EXPANDED, "expanded")) if has(node, state)]
    if not has(node, S.SENSITIVE) and not has(node, S.ENABLED): states.append("disabled")
    item = {"path": path, "role": role, "name": name, "states": states, "editable": not hide and has(node, S.EDITABLE)}
    if value and value.strip() and value.strip() != name: item["value"] = value
    return item

def read(window):
    found, stack, until = [], [(window["node"], window["path"], "")], time.time() + 5
    while stack:
        node, path, above = stack.pop()
        try:
            if node is not window["node"]:
                if not has(node, S.SHOWING): continue
                item = describe(node, path)
                if item["role"] == "label" and item["name"] == above: continue
                above = item["name"] or above
                if item["role"] not in SKIP and (item["name"] or item.get("value") or item["editable"] or item["role"] == "password text"):
                    if len(found) >= LIMIT or time.time() > until: return found, True
                    found.append(item)
                if item["role"] in MENU: continue
            stack.extend(reversed([(child, "%s/%d" % (path, i), above) for i, child in kids(node)]))
        except Exception:
            continue
    return found, False

def menu_items(node, path):
    found = []
    for i, child in kids(node):
        try:
            if child.get_role_name() in MENU:
                item = describe(child, "%s/%d" % (path, i))
                if item["name"]: found.append(item)
            elif child.get_role_name() == "popup menu": found.extend(menu_items(child, "%s/%d" % (path, i)))
        except Exception:
            continue
    return found[:LIMIT]

def view(every, chosen):
    elements, more = read(chosen) if chosen else ([], False)
    return {"active": {"app": chosen["app"], "title": chosen["title"]} if chosen else None,
            "windows": [w["app"] + (" - " + w["title"] if w["title"] else "") for w in every][:20], "elements": elements, "more": more, "woke": woke}

def best(some):
    return max(some, key=lambda w: w["rank"], default=None)

if want["do"] == "read":
    every = windows()
    needle = (want.get("app") or "").strip().lower()
    out(view(every, best([w for w in every if needle in w["app"].lower() or needle in w["title"].lower()] if needle else [w for w in every if w["rank"] >= 2])))

if want["do"] == "open":
    infos = [Gio.DesktopAppInfo.new(i) for group in Gio.DesktopAppInfo.search(want["app"]) for i in group]
    infos = [info for info in infos if info is not None and info.should_show()]
    exact = [info for info in infos if info.get_name().lower() == want["app"].lower()]
    if not infos: out({"error": "noapp"})
    before = {w["path"] for w in windows()}
    try: (exact or infos)[0].launch([], None)
    except GLib.Error as error: out({"error": "launch"})
    until = time.time() + 7
    while time.time() < until:
        time.sleep(0.3)
        every = windows()
        fresh = [w for w in every if w["path"] not in before]
        if fresh:
            time.sleep(0.4)
            out({"ok": True, "after": view(windows(), best(fresh))})
    out({"ok": True})

node = window = None
try:
    parts = [int(part) for part in want["path"].split("/")]
    node = next((app for _, app in kids(Atspi.get_desktop(0)) if app.get_process_id() == parts[0]), None)
    for index in parts[1:]:
        node = node.get_child_at_index(index)
    role = node.get_role_name()
    if secret(node): out({"error": "password"})
    if role != want["role"] or name_of(node) != want["name"]: out({"error": "gone"})
    if not has(node, S.SHOWING) and role not in MENU: out({"error": "hidden"})
    if not has(node, S.SENSITIVE) and not has(node, S.ENABLED): out({"error": "disabled"})
except Exception:
    out({"error": "gone"})

slow = False
if want["do"] == "fill":
    iface = node.get_editable_text_iface()
    if iface is None or not has(node, S.EDITABLE): out({"error": "readonly"})
    Atspi.EditableText.set_text_contents(iface, want["text"])
    time.sleep(0.15)
    # some toolkits answer yes and change nothing, so the field itself is read back
    shown = want["text"][:TEXT] + ("..." if len(want["text"]) > TEXT else "")
    if (text_of(node) or "").rstrip("\n") != shown.rstrip("\n"): out({"error": "unchanged"})
else:
    items = menu_items(node, want["path"]) if role in MENU else []
    # a menu lists its items without opening on the screen
    if items: out({"ok": True, "menu": items})
    names = [name.lower() for name in actions_of(node)]
    pick = next((names.index(n) for n in ("press", "click", "activate", "toggle", "jump", "show menu", "showmenu") if n in names), None)
    if pick is None: out({"error": "noaction"})
    try:
        if not Atspi.Action.do_action(node.get_action_iface(), pick): out({"error": "refused"})
    except GLib.Error:
        # a button that opens a dialog often answers only when the dialog closes
        slow = True
    time.sleep(0.5)
every = windows()
same = [w for w in every if w["pid"] == parts[0]]
out({"ok": True, "slow": slow, "after": view(every, best(same))})
`.trim()

const helper = (request: object, timeoutMs = 12_000): CommandSpec => ({
  bin: "python3",
  args: ["-I", "-W", "ignore", "-c", HELPER, JSON.stringify(request)],
  timeoutMs,
})

export const readCommand = (app?: string) => helper({ do: "read", ...(app ? { app } : {}) })
export const actCommand = ({ action, ...rest }: LinuxAct) => helper({ do: action, ...rest }, 20_000)

export const MISSING =
  "Praex reads Linux windows through the accessibility service. Its Python bindings are missing: install python3-gobject and at-spi2-core (Fedora), or python3-gi and gir1.2-atspi-2.0 (Debian, Ubuntu)."
const SILENT = "The desktop's accessibility service did not answer."

const ERRORS: Record<string, string> = {
  missing: MISSING,
  gone: "That element is no longer there. Take a new desktop_snapshot.",
  hidden: "That element is not visible now. Take a new desktop_snapshot.",
  password: "Password fields are for the user to fill in.",
  readonly: "That element does not take text.",
  disabled: "That element is disabled.",
  noaction: "The application offers no way to press that element without the mouse.",
  refused: "The application did not accept it.",
  unchanged: "The field did not take the text.",
  noapp: "No installed application has that name.",
  launch: "The application did not start.",
}

function parse(result: { code: number; stdout: string }): Record<string, unknown> {
  if (result.code === 127) return { error: "missing" }
  try {
    const value: unknown = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "")
    if (typeof value === "object" && value !== null) return value as Record<string, unknown>
  } catch {}
  return { error: SILENT }
}

const reason = (error: unknown) => ERRORS[String(error)] ?? String(error)

export function parseRead(result: { code: number; stdout: string }): LinuxRead {
  const value = parse(result)
  if (value.error || !Array.isArray(value.elements) || !Array.isArray(value.windows))
    return { active: null, windows: [], elements: [], more: false, hint: reason(value.error ?? SILENT) }
  return value as unknown as LinuxRead
}

export function parseAct(result: { code: number; stdout: string }): LinuxDone {
  const value = parse(result)
  if (value.ok !== true) return { ok: false, missing: value.error === "missing", error: reason(value.error ?? SILENT) }
  return value as unknown as LinuxDone
}

function format(id: string, item: LinuxElement): string {
  const bits = [`[${id}] ${item.role}`]
  if (item.name) bits.push(JSON.stringify(item.name))
  if (item.value) bits.push(`= ${JSON.stringify(item.value)}`)
  if (item.states.length) bits.push(`(${item.states.join(", ")})`)
  if (item.role === "password text") bits.push("(password, for the user to fill in)")
  return bits.join(" ")
}

export type Known = ActiveWindowInfo & { item: LinuxElement }
type Seen = { next: number; known: Map<string, Known> }

// Ids go on counting through a session, so one from an earlier look can never mean another button now.
const seen = new Map<string, Seen>()
const SESSIONS = 50

export function forgetElements() {
  seen.clear()
}

export function known(sessionID: string, id: string): Known | undefined {
  return seen.get(sessionID)?.known.get(id)
}

/** Gives the elements their ids and returns the lines the model sees. A menu adds to the ids of its window. */
export function list(
  sessionID: string,
  window: ActiveWindowInfo,
  items: readonly LinuxElement[],
  add = false,
): string[] {
  const state = seen.get(sessionID) ?? { next: 1, known: new Map() }
  if (!add) state.known = new Map()
  seen.delete(sessionID)
  seen.set(sessionID, state)
  for (const old of seen.keys()) {
    if (seen.size <= SESSIONS) break
    seen.delete(old)
  }
  return items.map((item) => {
    const id = `e${state.next++}`
    state.known.set(id, { app: window.app, title: window.title, item })
    return format(id, item)
  })
}

/** Why a window is neither read nor pressed: password managers, sign-in prompts, and Praex's own approvals. */
export function offLimits(window: ActiveWindowInfo): string | null {
  if (/^praex\b/i.test(window.app)) return "Praex's own window is off-limits to desktop control"
  return isBlockedTargetWindow(`${window.app} ${window.title}`)
}

const label = (window: ActiveWindowInfo) =>
  window.title && window.title !== window.app ? `${window.app} - ${window.title}` : window.app

/** What the model sees of a window. The ids it gets here are the ones desktop_action takes. */
export function describeWindow(sessionID: string, read: LinuxRead, heading = "Window"): string[] {
  const window = read.active
  const lines: string[] = []
  if (!window) {
    list(sessionID, { app: "", title: "" }, [])
    lines.push(`${heading}: none found`)
  } else {
    const blocked = offLimits(window)
    const shown = list(sessionID, window, blocked ? [] : read.elements)
    lines.push(`${heading}: ${label(window)}`)
    if (blocked) lines.push(`Its contents are not shown: ${blocked}.`)
    else if (shown.length) lines.push("Elements, for desktop_action press and fill:", ...shown.map((line) => `  ${line}`))
    else lines.push("It shows no elements to the accessibility service.")
    if (!blocked && read.more) lines.push("  (there are more, not listed)")
  }
  if (read.windows.length) lines.push(`Open windows (${read.windows.length}): ${read.windows.join(", ")}`)
  if (read.woke)
    lines.push(
      "Note: this turned on the desktop's accessibility service, which applications need to show their controls. One that was already open may need a restart.",
    )
  return lines
}
