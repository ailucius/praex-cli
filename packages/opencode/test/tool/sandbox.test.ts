import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Sandbox } from "@/tool/sandbox"
import { runDoctor } from "@/cli/cmd/doctor"

describe("tool.sandbox", () => {
  test("isSandboxEnabled is off by default and honors config and PRAEX_SANDBOX overrides", () => {
    expect(Sandbox.isSandboxEnabled({ env: {} })).toBe(false)
    expect(Sandbox.isSandboxEnabled({ configSandbox: false, env: {} })).toBe(false)
    expect(Sandbox.isSandboxEnabled({ configSandbox: true, env: {} })).toBe(true)
    expect(Sandbox.isSandboxEnabled({ configSandbox: false, env: { PRAEX_SANDBOX: "1" } })).toBe(true)
    expect(Sandbox.isSandboxEnabled({ configSandbox: false, env: { PRAEX_SANDBOX: "true" } })).toBe(true)
    expect(Sandbox.isSandboxEnabled({ configSandbox: true, env: { PRAEX_SANDBOX: "0" } })).toBe(false)
    expect(Sandbox.isSandboxEnabled({ configSandbox: true, env: { PRAEX_SANDBOX: "false" } })).toBe(false)
  })

  test("detectSandbox identifies bwrap on linux, sandbox-exec on darwin, and none when missing", () => {
    const linuxOk = Sandbox.detectSandbox({
      platform: "linux",
      which: (name) => (name === "bwrap" ? "/usr/bin/bwrap" : null),
    })
    expect(linuxOk).toEqual({
      runtime: "bwrap",
      available: true,
      path: "/usr/bin/bwrap",
      platform: "linux",
    })

    const linuxMissing = Sandbox.detectSandbox({
      platform: "linux",
      which: () => null,
    })
    expect(linuxMissing.available).toBe(false)
    expect(linuxMissing.runtime).toBe("none")
    expect(linuxMissing.reason).toContain("bwrap")

    const macOk = Sandbox.detectSandbox({
      platform: "darwin",
      which: (name) => (name === "sandbox-exec" ? "/usr/bin/sandbox-exec" : null),
    })
    expect(macOk).toEqual({
      runtime: "sandbox-exec",
      available: true,
      path: "/usr/bin/sandbox-exec",
      platform: "darwin",
    })

    const win = Sandbox.detectSandbox({
      platform: "win32",
      which: () => null,
    })
    expect(win.available).toBe(false)
    expect(win.runtime).toBe("none")
  })

  test("wrapCommand produces workspace-scoped read-write and system read-only argv for Linux bwrap", () => {
    const wrapped = Sandbox.wrapCommand({
      shell: "/bin/bash",
      command: "echo hello",
      cwd: "/work/repo/sub",
      workspace: "/work/repo",
      tmpDirs: ["/tmp"],
      platform: "linux",
      which: (name) => (name === "bwrap" ? "/usr/bin/bwrap" : null),
    })

    expect(wrapped.sandboxed).toBe(true)
    expect(wrapped.runtime).toBe("bwrap")
    expect(wrapped.command).toBe("/usr/bin/bwrap")
    expect(wrapped.warning).toBeUndefined()
    expect(wrapped.args.slice(0, 3)).toEqual(["--ro-bind", "/", "/"])
    expect(wrapped.args).toContain("--dev")
    expect(wrapped.args).toContain("--proc")
    expect(wrapped.args).toContain("--die-with-parent")
    const bindIdx = wrapped.args.indexOf("--bind")
    expect(bindIdx).toBeGreaterThan(-1)
    expect(wrapped.args.slice(bindIdx, bindIdx + 3)).toEqual(["--bind", "/work/repo", "/work/repo"])
    expect(wrapped.args.slice(-4)).toEqual(["--", "/bin/bash", "-c", "echo hello"])
  })

  test("wrapCommand produces Seatbelt profile argv for macOS sandbox-exec", () => {
    const wrapped = Sandbox.wrapCommand({
      shell: "/bin/zsh",
      command: "ls -la",
      cwd: "/Users/dev/project",
      workspace: "/Users/dev/project",
      tmpDirs: ["/tmp", "/private/tmp"],
      platform: "darwin",
      which: (name) => (name === "sandbox-exec" ? "/usr/bin/sandbox-exec" : null),
    })

    expect(wrapped.sandboxed).toBe(true)
    expect(wrapped.runtime).toBe("sandbox-exec")
    expect(wrapped.command).toBe("/usr/bin/sandbox-exec")
    expect(wrapped.args[0]).toBe("-p")
    const profile = wrapped.args[1]!
    expect(profile).toContain("(version 1)")
    expect(profile).toContain("(deny file-write*)")
    expect(profile).toContain('(subpath "/Users/dev/project")')
    expect(profile).toContain('(subpath "/tmp")')
    expect(wrapped.args.slice(2)).toEqual(["/bin/zsh", "-c", "ls -la"])
  })

  test("wrapCommand falls back gracefully with warning when runtime is unavailable", () => {
    const wrapped = Sandbox.wrapCommand({
      shell: "/bin/bash",
      command: "echo fallback",
      cwd: "/work/repo",
      workspace: "/work/repo",
      platform: "linux",
      which: () => null,
    })

    expect(wrapped.sandboxed).toBe(false)
    expect(wrapped.runtime).toBe("none")
    expect(wrapped.command).toBe("/bin/bash")
    expect(wrapped.args).toEqual(["-c", "echo fallback"])
    expect(wrapped.warning).toContain("falling back to direct shell execution")
    expect(wrapped.warning).not.toContain("—")
    expect(wrapped.warning).not.toContain("–")
  })

  test("doctor reports sandbox availability cleanly as an ok info line", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "praex-doctor-sandbox-"))
    try {
      const reportAvailable = await runDoctor({
        cwd: root,
        configDir: root,
        dataDir: root,
        binDir: root,
        env: { PRAEX_OFFLINE: "1" },
        which: (name) => (name === "git" || name === "rg" || name === "bwrap" || name === "sandbox-exec" ? `/usr/bin/${name}` : null),
      })
      const sandboxOk = reportAvailable.checks.find((c) => c.id === "sandbox")
      expect(sandboxOk).toBeDefined()
      expect(sandboxOk?.status).toBe("ok")
      if (process.platform === "linux" || process.platform === "darwin") {
        expect(sandboxOk?.summary).toContain("available")
        expect(sandboxOk?.data?.available).toBe(true)
      }

      const reportMissing = await runDoctor({
        cwd: root,
        configDir: root,
        dataDir: root,
        binDir: root,
        env: { PRAEX_OFFLINE: "1" },
        which: (name) => (name === "git" || name === "rg" ? `/usr/bin/${name}` : null),
      })
      const sandboxNone = reportMissing.checks.find((c) => c.id === "sandbox")
      expect(sandboxNone).toBeDefined()
      expect(sandboxNone?.status).toBe("ok")
      expect(sandboxNone?.data?.available).toBe(false)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})
