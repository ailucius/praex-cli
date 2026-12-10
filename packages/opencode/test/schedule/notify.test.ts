import { describe, expect, test } from "bun:test"
import { notify } from "../../src/schedule/notify"

const rec = () => {
  const calls: { cmd: string; args: string[] }[] = []
  return { calls, exec: (cmd: string, args: string[]) => (calls.push({ cmd, args }), { code: 0, stdout: "", stderr: "" }) }
}

describe("notify", () => {
  test("linux uses notify-send", () => {
    const r = rec()
    notify("Praex: x", "Done: ok", { platform: "linux", exec: r.exec })
    expect(r.calls).toEqual([{ cmd: "notify-send", args: ["--", "Praex: x", "Done: ok"] }])
    const d = rec()
    notify("Praex: x", "- Fixed X", { platform: "linux", exec: d.exec })
    expect(d.calls[0].args).toEqual(["--", "Praex: x", "- Fixed X"])
  })

  test("darwin uses osascript with AppleScript escaping", () => {
    const r = rec()
    notify('Praex: "x"', 'say "hi" \\ there', { platform: "darwin", exec: r.exec })
    expect(r.calls).toHaveLength(1)
    expect(r.calls[0].cmd).toBe("osascript")
    expect(r.calls[0].args[0]).toBe("-e")
    expect(r.calls[0].args[1]).toBe('display notification "say \\"hi\\" \\\\ there" with title "Praex: \\"x\\""')
  })

  test("win32 uses powershell with a toast script and quotes doubled", () => {
    const r = rec()
    notify("Praex: x", "it's done", { platform: "win32", exec: r.exec })
    expect(r.calls[0].cmd).toBe("powershell")
    expect(r.calls[0].args.slice(0, 2)).toEqual(["-NoProfile", "-Command"])
    expect(r.calls[0].args[2]).toContain("ToastNotificationManager")
    expect(r.calls[0].args[2]).toContain("it''s done")
  })

  test("an exec that throws is swallowed", () => {
    expect(() =>
      notify("a", "b", { platform: "linux", exec: () => { throw new Error("boom") } }),
    ).not.toThrow()
  })

  test("unknown platform does nothing", () => {
    const r = rec()
    notify("a", "b", { platform: "freebsd", exec: r.exec })
    expect(r.calls).toHaveLength(0)
  })
})
