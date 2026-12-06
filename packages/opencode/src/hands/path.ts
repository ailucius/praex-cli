import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { HandsError } from "./errors"

/**
 * Socket location. Linux and macOS: /tmp/praex-hands-<uid>/hands.sock.
 * Windows: a named pipe per user. `base` is for tests only.
 * PRAEX_HANDS_SOCKET overrides everything: for tests and the e2e harness only.
 */
export function socketPath(opts: { platform?: NodeJS.Platform; uid?: number; user?: string; base?: string } = {}): string {
  const override = process.env.PRAEX_HANDS_SOCKET
  if (override) return override
  const platform = opts.platform ?? process.platform
  if (platform === "win32") {
    const user = opts.user ?? os.userInfo().username
    return `\\\\.\\pipe\\praex-hands-${user}`
  }
  const uid = opts.uid ?? process.getuid!()
  return path.posix.join(opts.base ?? "/tmp", `praex-hands-${uid}`, "hands.sock")
}

/** Takes the socket file path; creates its folder 0700 or verifies it is private to this user. */
export function ensureSocketDir(file: string): void {
  if (process.platform === "win32") return
  const dir = path.dirname(file)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
  }
  const st = fs.lstatSync(dir)
  if (!st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0) {
    throw new HandsError("socket_unsafe")
  }
}
