import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"

function logText(root: string): string {
  const found: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith(".log")) found.push(fs.readFileSync(full, "utf8"))
    }
  }
  walk(root)
  return found.join("\n")
}

describe("log file", () => {
  test("keeps the lines written just before the process exits", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "praex-log-flush-"))
    try {
      const child = Bun.spawnSync({
        cmd: [process.execPath, path.join(import.meta.dir, "fixture", "log-exit-child.ts")],
        env: {
          ...process.env,
          HOME: root,
          XDG_DATA_HOME: path.join(root, "data"),
          XDG_CACHE_HOME: path.join(root, "cache"),
          XDG_CONFIG_HOME: path.join(root, "config"),
          XDG_STATE_HOME: path.join(root, "state"),
          OPENCODE_PRINT_LOGS: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(child.exitCode).toBe(0)
      const text = logText(root)
      expect(text).toContain("first line")
      expect(text).toContain("last words before exit")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
