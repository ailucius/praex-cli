import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "fs/promises"
import net from "node:net"
import os from "os"
import path from "path"
import { Fence } from "@/tool/fence"
import { Sandbox } from "@/tool/sandbox"

describe("tool.fence settings", () => {
  test("only the word auto turns the fence on; true stays the write limits alone", () => {
    expect(Sandbox.sandboxMode({ configSandbox: undefined, env: {} })).toBe("off")
    expect(Sandbox.sandboxMode({ configSandbox: true, env: {} })).toBe("files")
    expect(Sandbox.sandboxMode({ configSandbox: "auto", env: {} })).toBe("fenced")
    expect(Sandbox.sandboxMode({ configSandbox: false, env: { PRAEX_SANDBOX: "auto" } })).toBe("fenced")
    expect(Sandbox.sandboxMode({ configSandbox: "auto", env: { PRAEX_SANDBOX: "1" } })).toBe("files")
    expect(Sandbox.sandboxMode({ configSandbox: "auto", env: { PRAEX_SANDBOX: "0" } })).toBe("off")
    expect(Sandbox.isSandboxEnabled({ configSandbox: "auto", env: {} })).toBe(true)
  })

  test("reads the sockets other programs listen on, without /run, /proc, abstract and unnamed ones", () => {
    const table = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "0000000000000000: 00000002 00000000 00010000 0001 01 101 /tmp/tmux-1000/default",
      "0000000000000000: 00000002 00000000 00010000 0001 01 102 /home/me/my app/agent.sock",
      "0000000000000000: 00000002 00000000 00010000 0001 01 103 /run/docker.sock",
      "0000000000000000: 00000002 00000000 00010000 0001 01 104 /var/run/docker/metrics.sock",
      "0000000000000000: 00000002 00000000 00010000 0001 01 105 @/tmp/.X11-unix/X0",
      "0000000000000000: 00000003 00000000 00000000 0001 03 106",
      "0000000000000000: 00000002 00000000 00010000 0001 01 107 /proc/self/fd/11/attach",
      "0000000000000000: 00000002 00000000 00010000 0001 01 108 /tmp/tmux-1000/default",
      "0000000000000000: 00000002 00000000 00010000 0001 01 109 relative.sock",
    ].join("\n")
    expect(Fence.socketPaths(table)).toEqual(["/tmp/tmux-1000/default", "/home/me/my app/agent.sock"])
  })

  test("a failure the fence caused is explained, any other failure is not", () => {
    for (const line of [
      "curl: (6) Could not resolve host: example.com",
      "npm error code EAI_AGAIN",
      "fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com",
      "dial tcp: lookup proxy.golang.org: no such host",
      "connect ENETUNREACH 1.1.1.1:443",
      "Error: connect ECONNREFUSED 127.0.0.1:5432",
      "touch: cannot touch '/etc/x': Read-only file system",
      "Error: EROFS: read-only file system, open '/home/me/x'",
    ])
      expect(Fence.hint(line)).toContain("outside: true")
    expect(Fence.hint("1 test failed: expected 2, got 3")).toBeUndefined()
  })
})

describe.if(Fence.ready())("tool.fence with real commands", () => {
  let root: string
  let home: string
  let work: string
  let cache: string

  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "praex-fence-")))
    home = path.join(root, "home")
    work = path.join(root, "work")
    cache = path.join(root, "cache")
    for (const dir of [work, cache, path.join(home, ".config", "gh"), path.join(home, ".local", "share", "praex", "tool-output")])
      await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(home, ".config", "gh", "hosts.yml"), "made-up-gh")
    await fs.writeFile(path.join(home, ".npmrc"), "made-up-npm")
    await fs.writeFile(path.join(home, ".git-credentials"), "made-up-git")
    await fs.writeFile(path.join(home, ".local", "share", "praex", "opencode.db"), "made-up-db")
    await fs.writeFile(path.join(home, "notes.txt"), "plain notes")
  })
  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  function run(command: string) {
    const wrapped = Sandbox.wrapCommand({
      shell: "/bin/bash",
      command,
      cwd: work,
      workspace: work,
      homeDir: home,
      tmpDirs: [],
      extraWritable: [path.join(home, ".local", "share", "praex", "tool-output")],
      fence: { cache },
    })
    expect(wrapped.sandboxed).toBe(true)
    const done = spawnSync(wrapped.command, wrapped.args, { encoding: "utf8", timeout: 20_000 })
    return { code: done.status, out: done.stdout.trim(), all: done.stdout + done.stderr }
  }

  test("a command works in the project and keeps its exit code", async () => {
    expect(run("echo hi > made.txt && cat made.txt").out).toBe("hi")
    expect(await fs.readFile(path.join(work, "made.txt"), "utf8")).toBe("hi\n")
    expect(run("exit 7").code).toBe(7)
  })

  test("nothing on this computer or beyond answers over the network, a server the command starts itself does", async () => {
    const server = net.createServer((socket) => socket.end("host"))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as net.AddressInfo).port
    try {
      expect(run(`exec 3<>/dev/tcp/127.0.0.1/${port}`).code).not.toBe(0)
      expect(run("exec 3<>/dev/tcp/1.1.1.1/443").code).not.toBe(0)
    } finally {
      server.close()
    }
    expect(run("ls /sys/class/net 2>/dev/null; cat /proc/net/dev | grep -c :").out.split("\n").at(-1)).toBe("1")
  })

  test("a socket of a program outside cannot be reached, in the project or elsewhere", async () => {
    let calls = 0
    const outside = path.join(root, "agent.sock")
    const inside = path.join(work, "agent.sock")
    const servers = [outside, inside].map((file) => net.createServer(() => void calls++).listen(file))
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => (server.listening ? resolve() : server.once("listening", resolve)))))
    try {
      for (const file of [outside, inside, "/run/docker.sock", `/run/user/${process.getuid!()}/bus`])
        expect(run(`python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).connect(sys.argv[1])' '${file}'`).code).not.toBe(0)
      expect(calls).toBe(0)
    } finally {
      servers.forEach((server) => server.close())
    }
  })

  test("a command can open sockets of its own", () => {
    const code = `import socket,threading
s=socket.socket(socket.AF_UNIX); s.bind("own.sock"); s.listen()
threading.Thread(target=lambda: s.accept()[0].send(b"mine")).start()
c=socket.socket(socket.AF_UNIX); c.connect("own.sock"); print(c.recv(9).decode())`
    expect(run(`python3 -c '${code}'; rm -f own.sock`).out).toBe("mine")
  })

  test("other processes are out of sight and out of reach", () => {
    expect(run(`kill -0 ${process.pid}`).code).not.toBe(0)
    expect(run(`ls /proc/${process.pid}/root 2>/dev/null | wc -l`).out).toBe("0")
  })

  test("sign-ins of other tools and the Praex data folder cannot be read, plain files can", () => {
    const share = path.join(home, ".local", "share", "praex")
    for (const file of [path.join(home, ".config/gh/hosts.yml"), path.join(home, ".npmrc"), path.join(home, ".git-credentials"), path.join(share, "opencode.db")])
      expect(run(`cat '${file}'`).all).not.toContain("made-up")
    expect(run(`cat '${home}/notes.txt'`).out).toBe("plain notes")
    expect(run(`echo long > '${share}/tool-output/a' && cat '${share}/tool-output/a'`).out).toBe("long")
  })

  test("nothing outside the project is written; build caches go to a folder of their own", async () => {
    expect(run(`echo x > '${home}/x'`).code).not.toBe(0)
    expect(run('echo kept > "$XDG_CACHE_HOME/a"').code).toBe(0)
    expect(await fs.readFile(path.join(cache, "a"), "utf8")).toBe("kept\n")
    expect(run('echo "$npm_config_cache"').out).toBe(path.join(cache, "npm"))
  })
})
