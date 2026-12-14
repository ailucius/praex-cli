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

  test("refuses cwd === '/' and workspace === '/' on both Linux and macOS", () => {
    expect(() =>
      Sandbox.wrapCommand({
        shell: "/bin/bash",
        command: "id",
        cwd: "/",
        workspace: "/work/repo",
        platform: "linux",
        which: (name) => (name === "bwrap" ? "/usr/bin/bwrap" : null),
      }),
    ).toThrow("working directory '/'")

    expect(() =>
      Sandbox.wrapCommand({
        shell: "/bin/bash",
        command: "id",
        cwd: "/work/repo",
        workspace: "/",
        platform: "linux",
        which: (name) => (name === "bwrap" ? "/usr/bin/bwrap" : null),
      }),
    ).toThrow("mount '/' writable")

    expect(() =>
      Sandbox.wrapCommand({
        shell: "/bin/zsh",
        command: "id",
        cwd: "/",
        workspace: "/Users/dev/project",
        platform: "darwin",
        which: (name) => (name === "sandbox-exec" ? "/usr/bin/sandbox-exec" : null),
      }),
    ).toThrow("working directory '/'")
  })

  test("refuses cwd === '/' and workspace === '/' even when bwrap or sandbox-exec is unavailable", () => {
    expect(() =>
      Sandbox.wrapCommand({
        shell: "/bin/bash",
        command: "id",
        cwd: "/",
        workspace: "/work/repo",
        platform: "linux",
        which: () => null,
      }),
    ).toThrow("working directory '/'")

    expect(() =>
      Sandbox.wrapCommand({
        shell: "/bin/bash",
        command: "id",
        cwd: "/work/repo",
        workspace: "/",
        platform: "linux",
        which: () => null,
      }),
    ).toThrow("mount '/' writable")

    expect(() =>
      Sandbox.wrapCommand({
        shell: "/bin/zsh",
        command: "id",
        cwd: "/",
        workspace: "/Users/dev/project",
        platform: "darwin",
        which: () => null,
      }),
    ).toThrow("working directory '/'")
  })

  test("never auto-mounts arbitrary cwd outside workspace or tmpDirs writable", () => {
    const linux = Sandbox.wrapCommand({
      shell: "/bin/bash",
      command: "ls",
      cwd: "/etc",
      workspace: "/work/repo",
      tmpDirs: ["/tmp"],
      platform: "linux",
      which: (name) => (name === "bwrap" ? "/usr/bin/bwrap" : null),
    })
    const bindTargets: string[] = []
    for (let i = 0; i < linux.args.length; i++) {
      if (linux.args[i] === "--bind") bindTargets.push(linux.args[i + 1]!)
    }
    expect(bindTargets).toContain("/work/repo")
    expect(bindTargets).not.toContain("/etc")
    expect(bindTargets).not.toContain("/")
    expect(linux.args).toContain("--chdir")
    expect(linux.args[linux.args.indexOf("--chdir") + 1]).toBe("/etc")

    const mac = Sandbox.wrapCommand({
      shell: "/bin/zsh",
      command: "ls",
      cwd: "/etc",
      workspace: "/Users/dev/project",
      tmpDirs: ["/tmp"],
      platform: "darwin",
      which: (name) => (name === "sandbox-exec" ? "/usr/bin/sandbox-exec" : null),
    })
    expect(mac.args[1]).not.toContain('(subpath "/etc")')
    expect(mac.args[1]).not.toContain('(subpath "/private/etc")')
  })

  test("Linux bwrap adds /dev/shm, skips missing extraWritable, binds worktree gitdir/commondir, and hides credentials", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "praex-sandbox-linux-"))
    try {
      const homeDir = path.join(root, "home")
      const mainGit = path.join(root, "main", ".git")
      const worktreeGit = path.join(mainGit, "worktrees", "wt1")
      const workspace = path.join(root, "wt1")
      const existingExtra = path.join(root, "tool-output")
      const missingExtra = path.join(root, "does-not-exist")

      await fs.mkdir(path.join(homeDir, ".ssh"), { recursive: true })
      await fs.mkdir(path.join(homeDir, ".aws"), { recursive: true })
      await fs.mkdir(path.join(homeDir, ".gnupg"), { recursive: true })
      await fs.mkdir(path.join(homeDir, ".local", "share", "praex"), { recursive: true })
      await fs.writeFile(path.join(homeDir, ".local", "share", "praex", "auth.json"), '{"token":"secret"}')
      await fs.mkdir(worktreeGit, { recursive: true })
      await fs.writeFile(path.join(worktreeGit, "commondir"), "../..\n")
      await fs.mkdir(workspace, { recursive: true })
      await fs.writeFile(path.join(workspace, ".git"), `gitdir: ${worktreeGit}\n`)
      await fs.mkdir(existingExtra, { recursive: true })

      const wrapped = Sandbox.wrapCommand({
        shell: "/bin/bash",
        command: "git status",
        cwd: workspace,
        workspace,
        extraWritable: [existingExtra, missingExtra],
        tmpDirs: ["/tmp"],
        homeDir,
        platform: "linux",
        which: (name) => (name === "bwrap" ? "/usr/bin/bwrap" : null),
      })

      const args = wrapped.args
      const realWorkspace = await fs.realpath(workspace)
      const realWorktreeGit = await fs.realpath(worktreeGit)
      const realMainGit = await fs.realpath(mainGit)
      const realExtra = await fs.realpath(existingExtra)

      // --tmpfs /dev/shm present
      const shmIdx = args.findIndex((a, i) => a === "--tmpfs" && args[i + 1] === "/dev/shm")
      expect(shmIdx).toBeGreaterThan(-1)

      // Collect --bind targets
      const bindTargets: string[] = []
      let lastBindIdx = -1
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--bind") {
          bindTargets.push(args[i + 1]!)
          lastBindIdx = i
        }
      }
      expect(bindTargets).toContain(realWorkspace)
      expect(bindTargets).toContain(realWorktreeGit)
      expect(bindTargets).toContain(realMainGit)
      expect(bindTargets).toContain(realExtra)
      expect(bindTargets).not.toContain(missingExtra)

      // Secret dirs overlaid with --tmpfs AFTER writable binds
      for (const secret of [".ssh", ".aws", ".gnupg"]) {
        const target = path.join(homeDir, secret)
        const idx = args.findIndex((a, i) => a === "--tmpfs" && args[i + 1] === target)
        expect(idx).toBeGreaterThan(lastBindIdx)
      }

      // auth.json masked with /dev/null AFTER writable binds
      const authPath = path.join(homeDir, ".local", "share", "praex", "auth.json")
      const authIdx = args.findIndex((a, i) => a === "--ro-bind" && args[i + 1] === "/dev/null" && args[i + 2] === authPath)
      expect(authIdx).toBeGreaterThan(lastBindIdx)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test("macOS Seatbelt canonicalizes symlinked workspace and tmpDirs via realpathSync", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "praex-sandbox-mac-"))
    try {
      const realWs = path.join(root, "real-ws")
      const linkWs = path.join(root, "link-ws")
      const realTmp = path.join(root, "real-tmp")
      const linkTmp = path.join(root, "link-tmp")
      await fs.mkdir(realWs, { recursive: true })
      await fs.mkdir(realTmp, { recursive: true })
      await fs.symlink(realWs, linkWs)
      await fs.symlink(realTmp, linkTmp)

      const canonicalWs = await fs.realpath(realWs)
      const canonicalTmp = await fs.realpath(realTmp)

      const wrapped = Sandbox.wrapCommand({
        shell: "/bin/zsh",
        command: "ls",
        cwd: linkWs,
        workspace: linkWs,
        tmpDirs: [linkTmp, path.join(root, "future-tmp")],
        platform: "darwin",
        which: (name) => (name === "sandbox-exec" ? "/usr/bin/sandbox-exec" : null),
      })

      const profile = wrapped.args[1]!
      expect(profile).toContain(`(subpath "${canonicalWs}")`)
      expect(profile).toContain(`(subpath "${canonicalTmp}")`)
      expect(profile).toContain(`(subpath "${path.join(await fs.realpath(root), "future-tmp")}")`)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})
