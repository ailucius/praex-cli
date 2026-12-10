import { realExec, type Exec } from "./backend"

const applescript = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`
const xmlText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

// 10 Dec: Windows drops a toast from an app id it does not know. This is the id Windows registers for PowerShell itself.
export const TOAST_APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"

// 10 Dec: best effort desktop notice; any failure is swallowed so a run never fails on it.
export function notify(title: string, body: string, opts: { platform?: NodeJS.Platform; exec?: Exec } = {}): void {
  const platform = opts.platform ?? process.platform
  const exec = opts.exec ?? realExec
  try {
    if (platform === "linux") {
      // 10 Dec: "--" so a body that starts with "-" is not read as an option.
      exec("notify-send", ["--", title, body])
    } else if (platform === "darwin") {
      exec("osascript", ["-e", `display notification "${applescript(body)}" with title "${applescript(title)}"`])
    } else if (platform === "win32") {
      const toast = `<toast><visual><binding template="ToastText02"><text id="1">${xmlText(title)}</text><text id="2">${xmlText(body)}</text></binding></visual></toast>`
      const script = [
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
        "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
        `$x.LoadXml(${psQuote(toast)})`,
        "$t = [Windows.UI.Notifications.ToastNotification]::new($x)",
        `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier(${psQuote(TOAST_APP_ID)}).Show($t)`,
      ].join("; ")
      exec("powershell", ["-NoProfile", "-Command", script])
    }
  } catch {}
}
