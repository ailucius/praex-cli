import { execFile } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

export type DesktopActionKind =
  | "click"
  | "double_click"
  | "right_click"
  | "type"
  | "key"
  | "scroll"
  | "focus_app"
  | "open_app"
  | "press"
  | "fill"

export type DesktopActionParams = {
  action: DesktopActionKind
  element?: string
  x?: number
  y?: number
  text?: string
  key?: string
  delta_y?: number
  app?: string
  expected_window?: string
}

export type ActiveWindowInfo = {
  app: string
  title: string
}

export type SnapshotResult = {
  platform: NodeJS.Platform
  active: ActiveWindowInfo | null
  windows: string[]
  elements: string[]
  hint?: string
}

export type CommandSpec = {
  bin: string
  args: string[]
  env?: Record<string, string>
  timeoutMs?: number
}

export type ExecResult = {
  code: number
  stdout: string
  stderr: string
}

export type CommandRunner = (spec: CommandSpec, signal?: AbortSignal) => Promise<ExecResult>

const MAX_COORD = 16384
const MAX_TEXT_CHARS = 2000
const MAX_FILL_CHARS = 50_000
const MIN_RECORD_SECONDS = 1
const MAX_RECORD_SECONDS = 15
const DEFAULT_RECORD_SECONDS = 5
const KEY_SPEC_RE = /^[a-zA-Z0-9+_.-]{1,40}$/
const APP_NAME_RE = /^[a-zA-Z0-9 ._-]{1,80}$/

export const BLOCKED_WINDOW_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(1password|bitwarden|keepass\w*|keychain|lastpass|dashlane|proton\s*pass|enpass|nordpass|gnome-keyring|seahorse|kwallet\w*)\b/i,
    reason: "password managers and credential vaults are off-limits to desktop control",
  },
  {
    pattern: /\b(polkit|user account control|securityagent|authentication required|unlock login keyring|sudo|pinentry\w*|\w*askpass)\b/i,
    reason: "OS privilege and authentication prompts must be handled directly by the user",
  },
  {
    pattern: /\b(captcha|recaptcha|hcaptcha|turnstile|verify you are human|are you human)\b/i,
    reason: "CAPTCHA and anti-bot challenges must be completed directly by the user",
  },
  {
    pattern: /\bpraex\s+pilot\b/i,
    reason: "Praex will not drive its own Pilot HUD or approval controls",
  },
]

/** Desktop control tools are strictly opt-in so standard coding runs pay zero extra Turn-0 prompt tokens. */
export function desktopControlEnabled(
  cfg?: { desktop?: { enabled?: boolean } },
  env: Record<string, string | undefined> = process.env,
): boolean {
  return cfg?.desktop?.enabled === true || env.PRAEX_DESKTOP_CONTROL === "1"
}

export function isBlockedTargetWindow(label: string): string | null {
  const clean = label.trim()
  if (!clean) return null
  for (const rule of BLOCKED_WINDOW_PATTERNS) {
    if (rule.pattern.test(clean)) return rule.reason
  }
  return null
}

// Buttons that send, spend or destroy something, in the languages Praex is used in most.
const FINAL =
  /(?<!\p{L})(send|submit|post|publish|share|buy|pay|order|purchase|checkout|transfer|confirm|delete|remove|erase|discard|don['’]t save|empty|format|reset|uninstall|overwrite|replace|pošalji|objavi|podijeli|kupi|plati|naruči|potvrdi|izbriši|obriši|briši|ukloni|odbaci|isprazni|zamijeni|senden|absenden|veröffentlichen|teilen|kaufen|bezahlen|bestellen|bestätigen|löschen|entfernen|verwerfen|ersetzen|enviar|publicar|compartir|comprar|pagar|confirmar|eliminar|borrar|quitar|descartar|reemplazar|envoyer|publier|partager|acheter|payer|commander|confirmer|supprimer|effacer|retirer|remplacer|invia|pubblica|condividi|acquista|paga|ordina|conferma|elimina|cancella|rimuovi|sostituisci|apagar|excluir|remover|substituir|wyślij|opublikuj|kup|zapłać|zamów|potwierdź|usuń|odrzuć|zastąp|verzenden|verstuur|plaatsen|kopen|betalen|bestellen|bevestigen|verwijderen|wissen|vervangen)(?!\p{L})/iu
// Enter can send, Delete deletes, and these shortcuts close the application or belong to the desktop.
const FAR_KEY =
  /(^|\+)(return|enter|kp_enter|delete|kp_delete|print)$|cmd\+(\w+\+)*(backspace|space|tab|q)$|super|meta|win|logo|ctrl\+alt|alt\+ctrl|alt\+(shift\+)?(tab|space|f\d+)$/i
const TERMINAL =
  /term|konsole|kitty|alacritty|tabby|contour|blackbox|^st$|^rio$|ptyxis|^kgx$|^console$|^foot|yakuake|guake|tilix|ghostty|^warp|^hyper$|powershell|pwsh|^cmd|conhost|krunner/i

/**
 * The application the user can allow until Praex restarts, or nothing when this action has to be asked about each time:
 * it can send or delete something, it can reach another window, or the application runs commands, which have their own
 * approvals. `app` is the application's own name, never the one the model gave.
 */
export function allowableApp(
  app: string | undefined,
  action: Pick<DesktopActionParams, "action" | "key" | "text" | "x" | "y"> & { button?: string },
): string[] {
  // * and ? are wildcards in permission rules
  if (!app?.trim() || /[*?]/.test(app) || TERMINAL.test(app)) return []
  switch (action.action) {
    case "press":
      return action.button && !FINAL.test(action.button) ? [app] : []
    case "fill":
      return [app]
    case "type":
      return /[\r\n]/.test(action.text ?? "") ? [] : [app]
    case "key":
      return FAR_KEY.test(action.key ?? "") ? [] : [app]
    case "scroll":
      return action.x === undefined && action.y === undefined ? [app] : []
    default:
      return []
  }
}

export function parseActiveWindowMatch(active: ActiveWindowInfo | null, expectedWindow: string): boolean {
  const needle = expectedWindow.trim().toLowerCase()
  if (!needle) return true
  if (!active) return false
  return active.app.toLowerCase().includes(needle) || active.title.toLowerCase().includes(needle)
}

export function clampRecordDuration(seconds?: number): number {
  if (seconds === undefined || !Number.isFinite(seconds)) return DEFAULT_RECORD_SECONDS
  return Math.round(Math.min(Math.max(seconds, MIN_RECORD_SECONDS), MAX_RECORD_SECONDS))
}

export function sanitizeKeySpec(key: string): string | null {
  const trimmed = key.trim()
  if (!KEY_SPEC_RE.test(trimmed)) return null
  return trimmed
}

export function sanitizeAppName(app: string): string | null {
  const trimmed = app.trim()
  if (!APP_NAME_RE.test(trimmed)) return null
  return trimmed
}

export function validateDesktopAction(
  params: DesktopActionParams,
): { ok: true; normalized: DesktopActionParams } | { ok: false; error: string } {
  const action = params.action
  const expectedWindow = params.expected_window?.trim()

  if (expectedWindow) {
    const blocked = isBlockedTargetWindow(expectedWindow)
    if (blocked) return { ok: false, error: `Refused: ${blocked}.` }
  }

  if (action === "click" || action === "double_click" || action === "right_click") {
    if (
      typeof params.x !== "number" ||
      typeof params.y !== "number" ||
      !Number.isFinite(params.x) ||
      !Number.isFinite(params.y)
    ) {
      return { ok: false, error: `${action} requires finite numeric x and y screen coordinates.` }
    }
    const x = Math.round(params.x)
    const y = Math.round(params.y)
    if (x < 0 || y < 0 || x > MAX_COORD || y > MAX_COORD) {
      return { ok: false, error: `Coordinates (${x}, ${y}) must be between 0 and ${MAX_COORD}.` }
    }
    return { ok: true, normalized: { ...params, x, y, expected_window: expectedWindow } }
  }

  if (action === "press" || action === "fill") {
    const element = params.element?.trim() ?? ""
    if (!/^e\d{1,6}$/.test(element)) {
      return { ok: false, error: `${action} needs an element id from desktop_snapshot, such as "e12".` }
    }
    if (action === "press") return { ok: true, normalized: { ...params, element } }
    if (params.text === undefined) return { ok: false, error: "fill needs text (an empty text clears the field)." }
    if (params.text.length > MAX_FILL_CHARS) {
      return { ok: false, error: `fill text exceeds the ${MAX_FILL_CHARS}-character limit.` }
    }
    if (params.text.includes("\0")) return { ok: false, error: "fill text must not contain NUL bytes." }
    return { ok: true, normalized: { ...params, element } }
  }

  if (action === "type") {
    const text = params.text ?? ""
    if (!text) return { ok: false, error: "type requires non-empty text." }
    if (text.length > MAX_TEXT_CHARS) {
      return { ok: false, error: `type text exceeds the ${MAX_TEXT_CHARS}-character safety limit.` }
    }
    if (text.includes("\0")) return { ok: false, error: "type text must not contain NUL bytes." }
    return { ok: true, normalized: { ...params, text, expected_window: expectedWindow } }
  }

  if (action === "key") {
    const safe = sanitizeKeySpec(params.key ?? "")
    if (!safe) {
      return {
        ok: false,
        error: 'key must be a safe key combo such as "Return", "Tab", "cmd+c", or "ctrl+shift+p".',
      }
    }
    return { ok: true, normalized: { ...params, key: safe, expected_window: expectedWindow } }
  }

  if (action === "scroll") {
    const rawDelta = params.delta_y ?? -3
    if (!Number.isFinite(rawDelta)) return { ok: false, error: "delta_y must be a finite number." }
    const delta = Math.round(Math.min(Math.max(rawDelta, -20), 20))
    const x = typeof params.x === "number" && Number.isFinite(params.x) ? Math.round(params.x) : undefined
    const y = typeof params.y === "number" && Number.isFinite(params.y) ? Math.round(params.y) : undefined
    if ((x !== undefined && (x < 0 || x > MAX_COORD)) || (y !== undefined && (y < 0 || y > MAX_COORD))) {
      return { ok: false, error: `Optional scroll coordinates must be between 0 and ${MAX_COORD}.` }
    }
    return { ok: true, normalized: { ...params, delta_y: delta, x, y, expected_window: expectedWindow } }
  }

  if (action === "focus_app" || action === "open_app") {
    const safeApp = sanitizeAppName(params.app ?? "")
    if (!safeApp) {
      return { ok: false, error: `${action} requires an application name using letters, digits, spaces, ., _, or -.` }
    }
    const blocked = isBlockedTargetWindow(safeApp)
    if (blocked) return { ok: false, error: `Refused: ${blocked}.` }
    return { ok: true, normalized: { ...params, app: safeApp, expected_window: expectedWindow } }
  }

  return { ok: false, error: `Unsupported desktop action: ${String(action)}` }
}

const MACOS_SNAPSHOT_JXA = `
const se = Application("System Events");
const procs = se.applicationProcesses.whose({ backgroundOnly: false })();
const names = procs.map(p => { try { return String(p.name()); } catch (e) { return ""; } }).filter(Boolean).slice(0, 20);
const front = procs.find(p => { try { return Boolean(p.frontmost()); } catch (e) { return false; } });
let active = null;
const elements = [];
if (front) {
  const appName = String(front.name());
  let title = "";
  try {
    const wins = front.windows();
    if (wins.length > 0) {
      title = String(wins[0].name() || "");
      const items = wins[0].entireContents();
      for (let i = 0; i < Math.min(items.length, 60); i++) {
        try {
          const role = String(items[i].role() || "");
          if (role === "AXSecureTextField") {
            elements.push(role + " [REDACTED]");
            continue;
          }
          const label = String(items[i].title() || items[i].description() || items[i].value() || "").trim().slice(0, 80);
          if (!label) continue;
          const pos = items[i].position();
          const sz = items[i].size();
          const coords = pos && sz ? " @(" + Math.round(pos[0] + sz[0] / 2) + "," + Math.round(pos[1] + sz[1] / 2) + ")" : "";
          elements.push(role + ' "' + label.replace(/\\s+/g, " ") + '"' + coords);
        } catch (e) {}
      }
    }
  } catch (e) {}
  active = { app: appName, title };
}
JSON.stringify({ active, windows: names, elements });
`.trim()

const WINDOWS_SNAPSHOT_PS = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$focused = $null
try { $focused = [System.Windows.Automation.AutomationElement]::FocusedElement } catch {}
$active = $null
if ($focused -ne $null) {
  $w = $focused
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  while ($w -ne $null -and $w.Current.ControlType -ne [System.Windows.Automation.ControlType]::Window) {
    $parent = $walker.GetParent($w)
    if ($parent -eq $null -or $parent -eq $root) { break }
    $w = $parent
  }
  $procName = ""
  try { $procName = (Get-Process -Id $w.Current.ProcessId -ErrorAction SilentlyContinue).ProcessName } catch {}
  $active = @{ app = [string]$procName; title = [string]$w.Current.Name }
}
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
$winNames = @()
foreach ($item in $wins) {
  if ($item.Current.Name) { $winNames += [string]$item.Current.Name }
  if ($winNames.Count -ge 20) { break }
}
$elements = @()
if ($focused -ne $null) {
  $name = if ($focused.Current.IsPassword) { "[REDACTED]" } else { [string]$focused.Current.Name }
  $rect = $focused.Current.BoundingRectangle
  $cx = [Math]::Round($rect.X + ($rect.Width / 2))
  $cy = [Math]::Round($rect.Y + ($rect.Height / 2))
  $elements += ($focused.Current.ControlType.ProgrammaticName + ' "' + $name + '" @(' + $cx + ',' + $cy + ')')
}
@{ active = $active; windows = $winNames; elements = $elements } | ConvertTo-Json -Depth 4 -Compress
`.trim()

/** Pure command builder for reading OS desktop metadata + accessibility tree. */
export function buildSnapshotCommand(platform: NodeJS.Platform): CommandSpec {
  if (platform === "darwin") {
    return { bin: "osascript", args: ["-l", "JavaScript", "-e", MACOS_SNAPSHOT_JXA], timeoutMs: 8000 }
  }
  if (platform === "win32") {
    return {
      bin: "powershell",
      args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SNAPSHOT_PS],
      timeoutMs: 8000,
    }
  }
  return { bin: "xdotool", args: ["getactivewindow", "getwindowname"], timeoutMs: 5000 }
}

const MACOS_ACTION_JXA = `
ObjC.import("Cocoa");
ObjC.import("CoreGraphics");
const env = $.NSProcessInfo.processInfo.environment;
const readEnv = (k) => { const v = env.objectForKey(k); return v ? ObjC.unwrap(v) : ""; };
const action = readEnv("PRAEX_DESKTOP_ACTION");
const x = Number(readEnv("PRAEX_DESKTOP_X") || "0");
const y = Number(readEnv("PRAEX_DESKTOP_Y") || "0");
const text = readEnv("PRAEX_DESKTOP_TEXT");
const key = readEnv("PRAEX_DESKTOP_KEY");
const appName = readEnv("PRAEX_DESKTOP_APP");
const deltaY = Number(readEnv("PRAEX_DESKTOP_DELTA_Y") || "-3");

function postMouse(type, px, py, button, clicks) {
  const pt = $.CGPointMake(px, py);
  const ev = $.CGEventCreateMouseEvent(null, type, pt, button);
  if (clicks > 1) $.CGEventSetIntegerValueField(ev, $.kCGMouseEventClickState, clicks);
  $.CGEventPost($.kCGHIDEventTap, ev);
}

if (action === "click" || action === "double_click") {
  const clicks = action === "double_click" ? 2 : 1;
  for (let c = 1; c <= clicks; c++) {
    postMouse($.kCGEventLeftMouseDown, x, y, $.kCGMouseButtonLeft, c);
    postMouse($.kCGEventLeftMouseUp, x, y, $.kCGMouseButtonLeft, c);
  }
} else if (action === "right_click") {
  postMouse($.kCGEventRightMouseDown, x, y, $.kCGMouseButtonRight, 1);
  postMouse($.kCGEventRightMouseUp, x, y, $.kCGMouseButtonRight, 1);
} else if (action === "scroll") {
  const ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, deltaY);
  $.CGEventPost($.kCGHIDEventTap, ev);
} else if (action === "type") {
  Application("System Events").keystroke(text);
} else if (action === "key") {
  const se = Application("System Events");
  const parts = key.toLowerCase().split("+").filter(Boolean);
  const mainKey = parts.pop() || "";
  const mods = [];
  for (const m of parts) {
    if (m === "cmd" || m === "command" || m === "meta") mods.push("command down");
    if (m === "ctrl" || m === "control") mods.push("control down");
    if (m === "alt" || m === "option") mods.push("option down");
    if (m === "shift") mods.push("shift down");
  }
  const codes = { return: 36, enter: 36, tab: 48, escape: 53, esc: 53, space: 49, backspace: 51, up: 126, down: 125, left: 123, right: 124 };
  if (mainKey in codes) se.keyCode(codes[mainKey], mods.length ? { using: mods } : {});
  else se.keystroke(mainKey, mods.length ? { using: mods } : {});
} else if (action === "focus_app") {
  Application(appName).activate();
}
"ok";
`.trim()

const WINDOWS_ACTION_PS = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class PraexNativeInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
}
"@
$action = $env:PRAEX_DESKTOP_ACTION
$x = [int]($env:PRAEX_DESKTOP_X)
$y = [int]($env:PRAEX_DESKTOP_Y)
$text = $env:PRAEX_DESKTOP_TEXT
$key = $env:PRAEX_DESKTOP_KEY
$appName = $env:PRAEX_DESKTOP_APP
$deltaY = [int]($env:PRAEX_DESKTOP_DELTA_Y)

if ($action -eq "click" -or $action -eq "double_click") {
  [PraexNativeInput]::SetCursorPos($x, $y) | Out-Null
  $times = if ($action -eq "double_click") { 2 } else { 1 }
  for ($i = 0; $i -lt $times; $i++) {
    [PraexNativeInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    [PraexNativeInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  }
} elseif ($action -eq "right_click") {
  [PraexNativeInput]::SetCursorPos($x, $y) | Out-Null
  [PraexNativeInput]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)
  [PraexNativeInput]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)
} elseif ($action -eq "scroll") {
  [PraexNativeInput]::mouse_event(0x0800, 0, 0, $deltaY * 120, [UIntPtr]::Zero)
} elseif ($action -eq "type") {
  $escaped = $text -replace '([+^%~(){}\\[\\]])', '{$1}'
  [System.Windows.Forms.SendKeys]::SendWait($escaped)
} elseif ($action -eq "key") {
  $map = @{ "return" = "{ENTER}"; "enter" = "{ENTER}"; "tab" = "{TAB}"; "escape" = "{ESC}"; "esc" = "{ESC}"; "backspace" = "{BS}"; "up" = "{UP}"; "down" = "{DOWN}"; "left" = "{LEFT}"; "right" = "{RIGHT}" }
  $parts = $key.ToLower().Split("+")
  $main = $parts[$parts.Length - 1]
  $prefix = ""
  for ($i = 0; $i -lt $parts.Length - 1; $i++) {
    if ($parts[$i] -eq "ctrl" -or $parts[$i] -eq "control") { $prefix += "^" }
    elseif ($parts[$i] -eq "alt") { $prefix += "%" }
    elseif ($parts[$i] -eq "shift") { $prefix += "+" }
  }
  $token = if ($map.ContainsKey($main)) { $map[$main] } else { $main }
  [System.Windows.Forms.SendKeys]::SendWait($prefix + $token)
} elseif ($action -eq "focus_app") {
  $ws = New-Object -ComObject WScript.Shell
  $ws.AppActivate($appName) | Out-Null
} elseif ($action -eq "open_app") {
  Start-Process -FilePath $appName
}
Write-Output "ok"
`.trim()

/** Pure command builder for executing validated cross-platform OS input actions with zero shell interpolation. */
export function buildActionCommand(platform: NodeJS.Platform, params: DesktopActionParams): CommandSpec {
  const env: Record<string, string> = {
    PRAEX_DESKTOP_ACTION: params.action,
    PRAEX_DESKTOP_X: String(params.x ?? 0),
    PRAEX_DESKTOP_Y: String(params.y ?? 0),
    PRAEX_DESKTOP_TEXT: params.text ?? "",
    PRAEX_DESKTOP_KEY: params.key ?? "",
    PRAEX_DESKTOP_APP: params.app ?? "",
    PRAEX_DESKTOP_DELTA_Y: String(params.delta_y ?? -3),
  }

  if (platform === "darwin") {
    if (params.action === "open_app" && params.app) {
      return { bin: "open", args: ["-a", params.app], timeoutMs: 8000 }
    }
    return { bin: "osascript", args: ["-l", "JavaScript", "-e", MACOS_ACTION_JXA], env, timeoutMs: 10_000 }
  }

  if (platform === "win32") {
    return {
      bin: "powershell",
      args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_ACTION_PS],
      env,
      timeoutMs: 10_000,
    }
  }

  // Linux (X11 / XWayland via xdotool / wmctrl / xdg-open; safe array args, never a shell)
  if (params.action === "click") {
    return {
      bin: "xdotool",
      args: ["mousemove", "--sync", String(params.x), String(params.y), "click", "1"],
      timeoutMs: 8000,
    }
  }
  if (params.action === "double_click") {
    return {
      bin: "xdotool",
      args: ["mousemove", "--sync", String(params.x), String(params.y), "click", "--repeat", "2", "1"],
      timeoutMs: 8000,
    }
  }
  if (params.action === "right_click") {
    return {
      bin: "xdotool",
      args: ["mousemove", "--sync", String(params.x), String(params.y), "click", "3"],
      timeoutMs: 8000,
    }
  }
  if (params.action === "type") {
    return {
      bin: "xdotool",
      args: ["type", "--clearmodifiers", "--delay", "12", "--", params.text ?? ""],
      timeoutMs: 10_000,
    }
  }
  if (params.action === "key") {
    return {
      bin: "xdotool",
      args: ["key", "--clearmodifiers", params.key ?? "Return"],
      timeoutMs: 8000,
    }
  }
  if (params.action === "scroll") {
    const delta = params.delta_y ?? -3
    const button = delta >= 0 ? "4" : "5"
    const count = String(Math.max(1, Math.abs(delta)))
    const move =
      params.x !== undefined && params.y !== undefined
        ? ["mousemove", "--sync", String(params.x), String(params.y)]
        : []
    return { bin: "xdotool", args: [...move, "click", "--repeat", count, button], timeoutMs: 8000 }
  }
  if (params.action === "focus_app") {
    return { bin: "wmctrl", args: ["-a", params.app ?? ""], timeoutMs: 8000 }
  }
  return { bin: "gtk-launch", args: [params.app ?? ""], timeoutMs: 8000 }
}

/** Pure command builder for bounded short screen recordings (1..15s MP4). */
export function buildRecordCommand(
  platform: NodeJS.Platform,
  outPath: string,
  durationSeconds: number,
  env: Record<string, string | undefined> = process.env,
): CommandSpec {
  const sec = String(clampRecordDuration(durationSeconds))
  const timeoutMs = (Number(sec) + 12) * 1000

  if (platform === "darwin") {
    return {
      bin: "ffmpeg",
      args: ["-y", "-f", "avfoundation", "-framerate", "24", "-i", "1:none", "-t", sec, "-pix_fmt", "yuv420p", outPath],
      timeoutMs,
    }
  }
  if (platform === "win32") {
    return {
      bin: "ffmpeg",
      args: ["-y", "-f", "gdigrab", "-framerate", "24", "-i", "desktop", "-t", sec, "-pix_fmt", "yuv420p", outPath],
      timeoutMs,
    }
  }
  if (env.WAYLAND_DISPLAY && !env.DISPLAY) {
    return {
      bin: "timeout",
      args: [`${sec}s`, "wf-recorder", "-f", outPath],
      timeoutMs,
    }
  }
  const display = env.DISPLAY?.trim() || ":0.0"
  return {
    bin: "ffmpeg",
    args: ["-y", "-f", "x11grab", "-framerate", "24", "-i", display, "-t", sec, "-pix_fmt", "yuv420p", outPath],
    timeoutMs,
  }
}

export const defaultCommandRunner: CommandRunner = (spec, signal) =>
  new Promise<ExecResult>((resolve) => {
    const child = execFile(
      spec.bin,
      spec.args,
      {
        encoding: "utf8",
        timeout: spec.timeoutMs ?? 10_000,
        maxBuffer: 4 * 1024 * 1024,
        env: spec.env ? { ...process.env, ...spec.env } : process.env,
        signal,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "" })
          return
        }
        const errObj = error as NodeJS.ErrnoException & { code?: number | string }
        const code = typeof errObj.code === "number" ? errObj.code : errObj.code === "ENOENT" ? 127 : 1
        resolve({ code, stdout: stdout ?? "", stderr: stderr || error.message })
      },
    )
    child.stdin?.end()
  })

export async function readDesktopSnapshot(
  platform: NodeJS.Platform = process.platform,
  runner: CommandRunner = defaultCommandRunner,
  signal?: AbortSignal,
): Promise<SnapshotResult> {
  if (platform === "darwin" || platform === "win32") {
    const res = await runner(buildSnapshotCommand(platform), signal)
    if (res.code === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout.trim()) as {
          active?: ActiveWindowInfo | null
          windows?: string[]
          elements?: string[]
        }
        return {
          platform,
          active: parsed.active ?? null,
          windows: Array.isArray(parsed.windows) ? parsed.windows : [],
          elements: Array.isArray(parsed.elements) ? parsed.elements : [],
        }
      } catch {
        return {
          platform,
          active: null,
          windows: [],
          elements: [],
          hint: "Desktop accessibility query returned unparseable output.",
        }
      }
    }
    const hint =
      platform === "darwin"
        ? "Grant Accessibility permission to Praex or your terminal in System Settings > Privacy & Security > Accessibility."
        : "Windows UIAutomation query failed. Ensure PowerShell can run in this desktop session."
    return { platform, active: null, windows: [], elements: [], hint: res.stderr.trim() || hint }
  }

  // Linux: best-effort active window + window list across X11 / KDE / Sway / Hyprland
  const activeRes = await runner({ bin: "xdotool", args: ["getactivewindow", "getwindowname"], timeoutMs: 4000 }, signal)
  const listRes = await runner({ bin: "wmctrl", args: ["-l"], timeoutMs: 4000 }, signal)
  const activeTitle = activeRes.code === 0 ? activeRes.stdout.trim() : ""
  const windows =
    listRes.code === 0
      ? listRes.stdout
          .split(/\r?\n/)
          .map((line) => line.replace(/^\S+\s+\S+\s+\S+\s+/, "").trim())
          .filter(Boolean)
          .slice(0, 20)
      : []

  if (!activeTitle && windows.length === 0) {
    return {
      platform,
      active: null,
      windows: [],
      elements: [],
      hint: "Install xdotool and wmctrl (X11/XWayland), or attach a screen/window chip directly in Praex Pilot.",
    }
  }

  return {
    platform,
    active: activeTitle ? { app: activeTitle, title: activeTitle } : null,
    windows,
    elements: [],
  }
}

export async function captureDesktopScreenshotPng(
  platform: NodeJS.Platform = process.platform,
  runner: CommandRunner = defaultCommandRunner,
  signal?: AbortSignal,
): Promise<{ ok: true; base64: string } | { ok: false; error: string }> {
  const dir = join(tmpdir(), "praex-desktop")
  mkdirSync(dir, { recursive: true })
  const out = join(dir, `shot-${randomUUID()}.png`)

  const candidates: CommandSpec[] =
    platform === "darwin"
      ? [{ bin: "screencapture", args: ["-x", out], timeoutMs: 8000 }]
      : platform === "win32"
        ? [
            {
              bin: "powershell",
              args: [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b = [System.Windows.Forms.SystemInformation]::VirtualScreen; $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height; $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size); $bmp.Save($env:PRAEX_SHOT_OUT, [System.Drawing.Imaging.ImageFormat]::Png)`,
              ],
              env: { PRAEX_SHOT_OUT: out },
              timeoutMs: 8000,
            },
          ]
        : [
            { bin: "grim", args: [out], timeoutMs: 8000 },
            { bin: "spectacle", args: ["-b", "-n", "-o", out], timeoutMs: 8000 },
            { bin: "scrot", args: [out], timeoutMs: 8000 },
            { bin: "import", args: ["-window", "root", out], timeoutMs: 8000 },
          ]

  try {
    for (const spec of candidates) {
      const res = await runner(spec, signal)
      if (res.code === 0 && existsSync(out) && statSync(out).size > 0) {
        const base64 = readFileSync(out).toString("base64")
        return { ok: true, base64 }
      }
    }
    return {
      ok: false,
      error:
        platform === "darwin"
          ? "Could not capture screen. Grant Screen Recording permission in System Settings > Privacy & Security."
          : platform === "win32"
            ? "Could not capture screen via PowerShell System.Drawing."
            : "No screenshot helper found (tried grim, spectacle, scrot, import). Install one or attach a screen chip in Praex Pilot.",
    }
  } finally {
    try {
      if (existsSync(out)) unlinkSync(out)
    } catch {}
  }
}
