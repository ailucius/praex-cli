import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { HandsError, message, type HandsErrorCode } from "../../src/hands/errors"
import { ensureSocketDir, socketPath } from "../../src/hands/path"

const roots: string[] = []
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hands-path-"))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("socketPath", () => {
  test("linux", () => {
    expect(socketPath({ platform: "linux", uid: 1000 })).toBe("/tmp/praex-hands-1000/hands.sock")
  })
  test("darwin", () => {
    expect(socketPath({ platform: "darwin", uid: 501 })).toBe("/tmp/praex-hands-501/hands.sock")
  })
  test("win32", () => {
    expect(socketPath({ platform: "win32", user: "alice" })).toBe("\\\\.\\pipe\\praex-hands-alice")
  })
  test("base override", () => {
    expect(socketPath({ platform: "linux", uid: 7, base: "/x" })).toBe("/x/praex-hands-7/hands.sock")
  })
})

describe("ensureSocketDir", () => {
  test.skipIf(process.platform === "win32")("creates a missing folder with mode 0700", () => {
    const root = tmp()
    const file = socketPath({ platform: "linux", uid: process.getuid!(), base: root })
    ensureSocketDir(file)
    const st = fs.statSync(path.dirname(file))
    expect(st.mode & 0o777).toBe(0o700)
    expect(() => ensureSocketDir(file)).not.toThrow()
  })

  test.skipIf(process.platform === "win32")("rejects a folder with mode 0755", () => {
    const root = tmp()
    const file = socketPath({ platform: "linux", uid: process.getuid!(), base: root })
    fs.mkdirSync(path.dirname(file), { mode: 0o755 })
    fs.chmodSync(path.dirname(file), 0o755)
    try {
      ensureSocketDir(file)
      throw new Error("should have thrown")
    } catch (e) {
      expect(e).toBeInstanceOf(HandsError)
      expect((e as HandsError).code).toBe("socket_unsafe")
    }
  })
})

describe("messages", () => {
  const codes: HandsErrorCode[] = [
    "not_installed",
    "not_running",
    "protocol_mismatch",
    "stopped",
    "tab_closed",
    "stale_ref",
    "refused_field",
    "not_interactive",
    "socket_unsafe",
    "busy_profile",
    "timeout",
    "failed",
  ]
  test.each(codes)("%s has text without em or en dashes", (code) => {
    const text = message(code)
    expect(text.length).toBeGreaterThan(0)
    expect(text).not.toMatch(/[–—]/)
  })
  test("HandsError carries code and default message", () => {
    const err = new HandsError("timeout")
    expect(err.code).toBe("timeout")
    expect(err.message).toBe(message("timeout"))
  })
})
