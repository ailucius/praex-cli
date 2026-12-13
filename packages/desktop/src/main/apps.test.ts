import { describe, expect, test } from "bun:test"
import { checkLinuxApp } from "./apps"

describe("checkLinuxApp", () => {
  test("detects installed binaries via PATH lookup", async () => {
    const installed = new Set(["antigravity", "ghostty", "gnome-terminal", "konsole", "code"])
    const probe = {
      which: async (cmd: string) => installed.has(cmd),
      exists: async () => false,
      home: "/home/tester",
    }

    expect(await checkLinuxApp("antigravity", probe)).toBe(true)
    expect(await checkLinuxApp("ghostty", probe)).toBe(true)
    expect(await checkLinuxApp("gnome-terminal", probe)).toBe(true)
    expect(await checkLinuxApp("konsole", probe)).toBe(true)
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
