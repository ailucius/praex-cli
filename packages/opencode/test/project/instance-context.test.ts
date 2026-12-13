import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { containsPath, type InstanceContext } from "../../src/project/instance-context"

describe("containsPath symlink canonicalization", () => {
  test("rejects symlinks escaping the workspace while allowing in-workspace targets", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "praex-symlink-"))
    const work = path.join(base, "work")
    const outside = path.join(base, "outside")
    fs.mkdirSync(path.join(work, "sub"), { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(work, "sub", "ok.txt"), "ok")
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret")
    fs.symlinkSync(outside, path.join(work, "escape-dir"))
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(work, "escape-file"))
    fs.symlinkSync(path.join(work, "sub", "ok.txt"), path.join(work, "inside-link"))

    const ctx = { directory: work, worktree: work, project: { id: "p", worktree: work, time: { created: 0 } } as any } as InstanceContext
    try {
      expect(containsPath(path.join(work, "sub", "ok.txt"), ctx)).toBe(true)
      expect(containsPath(path.join(work, "inside-link"), ctx)).toBe(true)
      expect(containsPath(path.join(work, "escape-file"), ctx)).toBe(false)
      expect(containsPath(path.join(work, "escape-dir", "secret.txt"), ctx)).toBe(false)
      expect(containsPath(path.join(work, "escape-dir", "nonexistent-new.txt"), ctx)).toBe(false)
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })
})
