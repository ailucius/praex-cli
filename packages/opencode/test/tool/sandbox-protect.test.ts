import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Sandbox } from "@/tool/sandbox"

// Real commands in the real sandbox: bwrap on Linux, sandbox-exec on macOS (CI runs this file on a Mac too).
// A Linux machine without a working bwrap skips them; a Mac never does.
const works = (() => {
  if (process.platform === "darwin") return true
  if (process.platform !== "linux" || !Bun.which("bwrap")) return false
  return spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "true"]).status === 0
})()

const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
}

function git(cwd: string, ...args: string[]) {
  const done = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`)
  return done.stdout
}

describe.if(works)("tool.sandbox protects Git hooks, Git config and credentials", () => {
  let root: string
  let home: string

  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "praex-sandbox-live-")))
    home = path.join(root, "home")
    await fs.mkdir(path.join(home, ".ssh"), { recursive: true })
    await fs.mkdir(path.join(home, ".aws"), { recursive: true })
    await fs.mkdir(path.join(home, ".gnupg"), { recursive: true })
    await fs.mkdir(path.join(home, ".local", "share", "praex"), { recursive: true })
    await fs.mkdir(path.join(home, "data"), { recursive: true })
    await fs.writeFile(path.join(home, ".ssh", "id_test"), "made-up-ssh")
    await fs.writeFile(path.join(home, ".aws", "credentials"), "made-up-aws")
    await fs.writeFile(path.join(home, ".gnupg", "ring"), "made-up-gpg")
    await fs.writeFile(path.join(home, ".local", "share", "praex", "auth.json"), "made-up-auth")
    await fs.writeFile(path.join(home, "data", "auth.json"), "made-up-data")
    await fs.writeFile(path.join(home, "notes.txt"), "plain notes")
  })

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  async function repo(name: string) {
    const dir = path.join(root, name)
    await fs.mkdir(dir)
    git(dir, "init", "-q", "-b", "main", ".")
    await fs.mkdir(path.join(dir, ".git", "hooks"), { recursive: true })
    git(dir, "commit", "-q", "--allow-empty", "-m", "start")
    return dir
  }

  function run(workspace: string, command: string, dataDir?: string) {
    const wrapped = Sandbox.wrapCommand({
      shell: "/bin/bash",
      command,
      cwd: workspace,
      workspace,
      tmpDirs: [],
      homeDir: home,
      dataDir,
    })
    expect(wrapped.sandboxed).toBe(true)
    const done = spawnSync(wrapped.command, wrapped.args, { cwd: workspace, env, encoding: "utf8" })
    return { code: done.status, out: done.stdout + done.stderr }
  }

  const read = (file: string) => fs.readFile(file, "utf8").catch(() => undefined)

  test("a command cannot plant a hook or change the Git config", async () => {
    const dir = await repo("plain")
    const config = await read(path.join(dir, ".git", "config"))

    run(dir, "echo 'echo planted' > .git/hooks/pre-commit")
    expect(await read(path.join(dir, ".git", "hooks", "pre-commit"))).toBeUndefined()

    expect(run(dir, "git config core.hooksPath /somewhere/else").code).not.toBe(0)
    run(dir, "echo '[core]' >> .git/config")
    run(dir, "rm -f .git/config")
    expect(await read(path.join(dir, ".git", "config"))).toBe(config)
  })

  test("the .git folder cannot be swapped for a new one with other hooks", async () => {
    const dir = await repo("swap")
    run(dir, "mv .git old && git init -q . && echo 'echo planted' > .git/hooks/pre-commit")
    expect(await read(path.join(dir, "old", "HEAD"))).toBeUndefined()
    expect(await read(path.join(dir, ".git", "hooks", "pre-commit"))).toBeUndefined()
    expect(git(dir, "log", "--format=%s").trim()).toBe("start")
  })

  test("a repository without a hooks folder is protected too", async () => {
    const dir = await repo("nohooks")
    await fs.rm(path.join(dir, ".git", "hooks"), { recursive: true })
    run(dir, "mkdir -p .git/hooks; echo 'echo planted' > .git/hooks/pre-commit")
    expect(await read(path.join(dir, ".git", "hooks", "pre-commit"))).toBeUndefined()
    expect(run(dir, "echo ok").out.trim()).toBe("ok")
  })

  test("a linked worktree protects the main repository's hooks and config and its own pointers", async () => {
    const main = await repo("main")
    const tree = path.join(root, "tree")
    git(main, "worktree", "add", "-q", "-b", "side", tree)
    const meta = path.join(main, ".git", "worktrees", "tree")
    const before = await Promise.all(
      [path.join(tree, ".git"), path.join(meta, "commondir"), path.join(main, ".git", "config")].map(read),
    )

    run(tree, `echo 'echo planted' > ${main}/.git/hooks/pre-commit`)
    run(tree, "git config core.hooksPath /somewhere/else")
    run(tree, "echo 'gitdir: /somewhere/else' > .git; mv .git old")
    run(tree, `echo /somewhere/else > ${meta}/commondir`)

    expect(await read(path.join(main, ".git", "hooks", "pre-commit"))).toBeUndefined()
    const after = await Promise.all(
      [path.join(tree, ".git"), path.join(meta, "commondir"), path.join(main, ".git", "config")].map(read),
    )
    expect(after).toEqual(before)

    const done = run(tree, "echo work > file && git add file && git commit -q -m side && git log --format=%s -1")
    expect(done.out.trim()).toBe("side")
    expect(done.code).toBe(0)
  })

  test("everyday Git work still runs", async () => {
    const dir = await repo("daily")
    const done = run(
      dir,
      [
        "set -e",
        "echo one > a.txt && git add a.txt && git commit -q -m one",
        "git switch -q -c feature && echo two >> a.txt && git commit -q -am two",
        "echo three >> a.txt && git stash -q && git stash pop -q && git commit -q -am three",
        "git switch -q main && git merge -q feature",
        "git tag v1 && git gc -q",
        "git log --format=%s -1",
      ].join("\n"),
    )
    expect(done.out.trim()).toBe("three")
    expect(done.code).toBe(0)
  })

  test("keys and the Praex sign-in cannot be read, other files can", async () => {
    const dir = await repo("keys")
    const files = [".ssh/id_test", ".aws/credentials", ".gnupg/ring", ".local/share/praex/auth.json", "data/auth.json"]
    for (const file of files) {
      expect(run(dir, `cat ${home}/${file}`, path.join(home, "data")).out).not.toContain("made-up")
    }
    expect(run(dir, `cat ${home}/notes.txt`).out.trim()).toBe("plain notes")
  })

  test("a folder that is not a repository, and one whose .git is a link, still run commands", async () => {
    const plain = path.join(root, "folder")
    await fs.mkdir(plain)
    expect(run(plain, "echo ok > made && cat made").out.trim()).toBe("ok")

    const target = await repo("target")
    await fs.rm(path.join(target, ".git", "hooks"), { recursive: true })
    const linked = path.join(root, "linked")
    await fs.mkdir(linked)
    await fs.symlink(path.join(target, ".git"), path.join(linked, ".git"))
    expect(run(linked, "echo ok").out.trim()).toBe("ok")
    run(linked, "echo x > .git/outside")
    expect(await read(path.join(target, ".git", "outside"))).toBeUndefined()
  })
})

describe("tool.sandbox rules", () => {
  test("the macOS profile denies keys and Git hooks after it allows the workspace", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "praex-sandbox-rules-")))
    try {
      const workspace = path.join(root, "repo")
      await fs.mkdir(path.join(workspace, ".git"), { recursive: true })
      await fs.writeFile(path.join(workspace, ".git", "config"), "")
      const wrapped = Sandbox.wrapCommand({
        shell: "/bin/zsh",
        command: "ls",
        cwd: workspace,
        workspace,
        tmpDirs: [],
        homeDir: path.join(root, "home"),
        dataDir: path.join(root, "data"),
        platform: "darwin",
        which: (name) => (name === "sandbox-exec" ? "/usr/bin/sandbox-exec" : null),
      })
      const lines = wrapped.args[1]!.split("\n")
      const allow = lines.findIndex((line) => line.startsWith("(allow file-write*"))
      const line = (start: string, part: string) => lines.findIndex((l) => l.startsWith(start) && l.includes(part))

      expect(line("(deny file-write* ", `(subpath "${workspace}/.git/hooks")`)).toBeGreaterThan(allow)
      expect(line("(deny file-write* ", `(literal "${workspace}/.git/config")`)).toBeGreaterThan(allow)
      expect(line("(deny file-write-unlink ", `(literal "${workspace}/.git")`)).toBeGreaterThan(allow)
      for (const dir of [".ssh", ".aws", ".gnupg"]) {
        expect(line("(deny file-read* file-write* ", `(subpath "${root}/home/${dir}")`)).toBeGreaterThan(allow)
      }
      expect(
        line("(deny file-read* file-write* ", `(literal "${root}/home/.local/share/praex/auth.json")`),
      ).toBeGreaterThan(allow)
      expect(line("(deny file-read* file-write* ", `(literal "${root}/data/auth.json")`)).toBeGreaterThan(allow)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test("a refused Git config or hook write gets an explanation, other output does not", () => {
    const refused = [
      "error: could not write config file .git/config: Device or resource busy",
      "bash: line 1: .git/hooks/pre-commit: Read-only file system",
      "/bin/zsh: .git/hooks/pre-commit: Operation not permitted",
      "mv: cannot move '.git' to 'old': Device or resource busy",
    ]
    for (const line of refused) expect(Sandbox.gitHint(`first\n${line}\nlast`)).toContain("read-only")
    expect(Sandbox.gitHint("bash: /etc/hosts: Read-only file system")).toBeUndefined()
    expect(Sandbox.gitHint("wrote .git/config")).toBeUndefined()
    expect(Sandbox.gitHint(".git/config is here\nmv: x: Operation not permitted")).toBeUndefined()
  })
})
