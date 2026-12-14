import { describe, expect, test } from "bun:test"
import { checkLinuxApp, checkWindowsApp, resolveWindowsAppPath, type WindowsProbe } from "./apps"

describe("checkLinuxApp", () => {
  test("detects installed binaries via PATH lookup and maps Sublime Text to subl", async () => {
    const installed = new Set(["antigravity", "ghostty", "gnome-terminal", "konsole", "code", "subl"])
    const probe = {
      which: async (cmd: string) => installed.has(cmd),
      exists: async () => false,
      home: "/home/tester",
    }

    expect(await checkLinuxApp("antigravity", probe)).toBe(true)
    expect(await checkLinuxApp("ghostty", probe)).toBe(true)
    expect(await checkLinuxApp("gnome-terminal", probe)).toBe(true)
    expect(await checkLinuxApp("konsole", probe)).toBe(true)
    expect(await checkLinuxApp("Sublime Text", probe)).toBe(true)
    expect(await checkLinuxApp("zed", probe)).toBe(false)
  })

  test("falls back to standard Linux binary locations when which fails", async () => {
    const files = new Set(["/usr/local/bin/ghostty", "/home/tester/.local/bin/antigravity"])
    const probe = {
      which: async () => false,
      exists: async (path: string) => files.has(path),
      home: "/home/tester",
    }

    expect(await checkLinuxApp("ghostty", probe)).toBe(true)
    expect(await checkLinuxApp("antigravity", probe)).toBe(true)
    expect(await checkLinuxApp("konsole", probe)).toBe(false)
  })

  test("rejects empty names and path traversal inputs", async () => {
    const probe = {
      which: async () => true,
      exists: async () => true,
      home: "/home/tester",
    }

    expect(await checkLinuxApp("", probe)).toBe(false)
    expect(await checkLinuxApp("/bin/sh", probe)).toBe(false)
    expect(await checkLinuxApp("../bin/sh", probe)).toBe(false)
    expect(await checkLinuxApp("foo\\bar", probe)).toBe(false)
  })
})

describe("checkWindowsApp and resolveWindowsAppPath", () => {
  function makeProbe(opts: {
    where?: Record<string, string[]>
    files?: Record<string, string>
    dirs?: Record<string, string[]>
    programFiles?: string
  }): WindowsProbe {
    const files = new Map(Object.entries(opts.files ?? {}))
    return {
      where: async (cmd) => opts.where?.[cmd] ?? [],
      exists: async (path) => files.has(path),
      readFile: async (path) => {
        const content = files.get(path)
        if (content === undefined) throw new Error("ENOENT")
        return content
      },
      readdir: async (dir) => opts.dirs?.[dir] ?? [],
      programFiles: opts.programFiles ?? "C:\\Program Files",
    }
  }

  test("returns false when app is not installed on Windows (no blind true)", async () => {
    const probe = makeProbe({ where: { powershell: ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"] } })

    expect(await checkWindowsApp("powershell", probe)).toBe(true)
    expect(await checkWindowsApp("cursor", probe)).toBe(false)
    expect(await checkWindowsApp("antigravity", probe)).toBe(false)
    expect(await checkWindowsApp("Sublime Text", probe)).toBe(false)
  })

  test("resolves .exe from .cmd shim %~dp0 references and falls back to .cmd rather than extensionless POSIX shims", async () => {
    const resolvedExe = makeProbe({
      where: {
        code: [
          "C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code",
          "C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd",
        ],
      },
      files: {
        "C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd": '"%~dp0..\\Code.exe" %*',
        "C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe": "",
      },
    })
    expect(await resolveWindowsAppPath("code", resolvedExe)).toBe(
      "C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
    )

    // When .cmd does not point to an existing .exe, return the .cmd shim (never the extensionless bash shim).
    const cmdFallback = makeProbe({
      where: {
        zed: ["C:\\tools\\zed", "C:\\tools\\zed.cmd"],
      },
      files: {
        "C:\\tools\\zed.cmd": "@echo off\r\nnode zed.js %*",
      },
    })
    expect(await resolveWindowsAppPath("zed", cmdFallback)).toBe("C:\\tools\\zed.cmd")
    expect(await checkWindowsApp("zed", cmdFallback)).toBe(true)
  })

  test("finds Sublime Text on Windows via subl/sublime_text or Program Files", async () => {
    const probe = makeProbe({
      files: {
        "C:\\Program Files\\Sublime Text\\sublime_text.exe": "",
      },
    })
    expect(await resolveWindowsAppPath("Sublime Text", probe)).toBe("C:\\Program Files\\Sublime Text\\sublime_text.exe")
    expect(await checkWindowsApp("Sublime Text", probe)).toBe(true)
  })

  test("rejects unsafe app names on Windows", async () => {
    const probe = makeProbe({ where: { code: ["C:\\Code.exe"] } })
    expect(await checkWindowsApp("", probe)).toBe(false)
    expect(await checkWindowsApp("../cmd", probe)).toBe(false)
    expect(await checkWindowsApp("C:\\Windows\\cmd.exe", probe)).toBe(false)
  })
})
