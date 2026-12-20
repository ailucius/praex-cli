import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import * as SelfKill from "@/tool/shell/self-kill"

const posix = process.platform !== "win32"

// A session installed under a versioned Node path, as on the run where the agent ended itself.
const session: SelfKill.Proc[] = [
  { pid: 4100, command: "/root/.nvm/versions/node/v22.24.0/lib/node_modules/@praex/cli/bin/praex run --format=json" },
  { pid: 4000, command: "node /root/.nvm/versions/node/v22.24.0/bin/praex run --format=json" },
]

function deps(matches: Record<string, number[]>): SelfKill.Deps {
  return {
    own: () => session,
    pgrep: (args) => matches[args.join(" ")] ?? [],
  }
}

describe("SelfKill.selectors", () => {
  test("pkill keeps its matching options and its pattern", () => {
    expect(SelfKill.selectors(["pkill", "-f", "my_bench|v2"])).toEqual([["-f", "my_bench|v2"]])
    expect(SelfKill.selectors(["pkill", "-f", '"my_bench|v2"'])).toEqual([["-f", "my_bench|v2"]])
    expect(SelfKill.selectors(["pkill", "-u", "root", "-x", "node"])).toEqual([["-u", "root", "-x", "node"]])
  })

  test("the signal is not part of the selection", () => {
    expect(SelfKill.selectors(["pkill", "-9", "-f", "x"])).toEqual([["-f", "x"]])
    expect(SelfKill.selectors(["pkill", "-KILL", "node"])).toEqual([["node"]])
    expect(SelfKill.selectors(["pkill", "-SIGTERM", "node"])).toEqual([["node"]])
    expect(SelfKill.selectors(["pkill", "--signal", "TERM", "-f", "x"])).toEqual([["-f", "x"]])
    expect(SelfKill.selectors(["pkill", "--signal=9", "x"])).toEqual([["x"]])
    expect(SelfKill.selectors(["pkill", "-e", "-f", "x"])).toEqual([["-f", "x"]])
  })

  test("signal 0 only tests for a process, so there is nothing to check", () => {
    expect(SelfKill.selectors(["pkill", "-0", "-f", "x"])).toEqual([])
    expect(SelfKill.selectors(["killall", "-0", "node"])).toEqual([])
  })

  test("a pattern only the shell knows cannot be checked", () => {
    expect(SelfKill.selectors(["pkill", "-f", "$PATTERN"])).toEqual([])
    expect(SelfKill.selectors(["pkill", "-f", '"job-$(date +%s)"'])).toEqual([])
    expect(SelfKill.selectors(["pkill", "-f", "`cat name`"])).toEqual([])
  })

  test("killall names are exact process names, one selection per name", () => {
    expect(SelfKill.selectors(["killall", "-9", "node"])).toEqual([["-x", "node"]])
    expect(SelfKill.selectors(["killall", "node", "python3"])).toEqual([
      ["-x", "node"],
      ["-x", "python3"],
    ])
    expect(SelfKill.selectors(["killall", "-s", "KILL", "node"])).toEqual([["-x", "node"]])
    expect(SelfKill.selectors(["killall", "-r", "no.e"])).toEqual([["no.e"]])
    expect(SelfKill.selectors(["killall", "-I", "Node"])).toEqual([["-i", "-x", "Node"]])
  })

  test("a wrapper in front of the command is looked through", () => {
    expect(SelfKill.selectors(["sudo", "pkill", "-f", "x"])).toEqual([["-f", "x"]])
    expect(SelfKill.selectors(["command", "killall", "node"])).toEqual([["-x", "node"]])
  })

  test("other commands select nothing, and pgrep only when asked", () => {
    expect(SelfKill.selectors(["echo", "pkill", "-f", "x"])).toEqual([])
    expect(SelfKill.selectors(["pgrep", "-f", "x"])).toEqual([])
    expect(SelfKill.selectors(["pgrep", "-f", "x"], { pgrep: true })).toEqual([["-f", "x"]])
    expect(SelfKill.selectors(["pgrep", "-fa", "x"], { pgrep: true })).toEqual([["-fa", "x"]])
  })
})

describe("SelfKill.check", () => {
  test("a pattern that also matches the session is refused, with the reason and the session's process ids", () => {
    const text = SelfKill.check([["pkill", "-f", '"my_bench|v2"']], deps({ "-f my_bench|v2": [4000, 4100, 9001] }))
    expect(text).toBeDefined()
    expect(text).toContain("was not run")
    expect(text).toContain("pkill -f")
    expect(text).toContain("4000")
    expect(text).toContain("4100")
    // The process it matched is shown, so the model can see what in its pattern hit.
    expect(text).toContain("v22.24.0")
  })

  test("a pattern that matches only other processes goes through", () => {
    expect(SelfKill.check([["pkill", "-f", "my_bench"]], deps({ "-f my_bench": [9001, 9002] }))).toBeUndefined()
    expect(SelfKill.check([["pkill", "-f", "nothing-runs-under-this"]], deps({}))).toBeUndefined()
  })

  test("killall by a name the session runs under is refused", () => {
    expect(SelfKill.check([["killall", "node"]], deps({ "-x node": [4000, 9001] }))).toContain("was not run")
    expect(SelfKill.check([["killall", "python3"]], deps({ "-x python3": [9001] }))).toBeUndefined()
  })

  test("pgrep is checked when the same command line also kills", () => {
    const match = deps({ "-f v2": [4000, 9001] })
    expect(SelfKill.check([["pgrep", "-f", "v2"]], match)).toBeUndefined()
    expect(
      SelfKill.check(
        [
          ["pgrep", "-f", "v2"],
          ["xargs", "kill", "-9"],
        ],
        match,
      ),
    ).toContain("was not run")
    expect(
      SelfKill.check(
        [
          ["kill", "$(pgrep -f v2)"],
          ["pgrep", "-f", "v2"],
        ],
        match,
      ),
    ).toContain("was not run")
  })

  test("a lookup that fails lets the command through", () => {
    expect(SelfKill.check([["pkill", "-f", "v2"]], { own: () => session, pgrep: () => undefined })).toBeUndefined()
  })
})

describe.skipIf(!posix || !Bun.which("pgrep"))("SelfKill on real processes", () => {
  test("the session's own processes are this process and its parents, never process 1", () => {
    const own = SelfKill.ownProcesses()
    const pids = own.map((item) => item.pid)
    expect(pids).toContain(process.pid)
    expect(pids).toContain(process.ppid)
    expect(pids).not.toContain(1)
    expect(own.find((item) => item.pid === process.pid)?.command.length).toBeGreaterThan(0)
  })

  test("a pattern taken from this process's own command line is refused", () => {
    const args = spawnSync("ps", ["-o", "args=", "-p", String(process.pid)], { encoding: "utf8" }).stdout.trim()
    expect(args.length).toBeGreaterThan(0)
    // Every character that could mean something in a pattern becomes "any character".
    const pattern = args.slice(0, 80).replace(/[^A-Za-z0-9_/-]/g, ".")
    const text = SelfKill.check([["pkill", "-f", pattern]])
    expect(text).toContain("was not run")
    expect(text).toContain(String(process.pid))
  })

  // The incident itself: Praex started from a path with "v22.24.0" in it, and the model's own pattern.
  test("the command that ended a run is refused when the runtime sits under a versioned path", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "praex-self-kill-"))
    try {
      const bin = path.join(dir, "node", "v22.24.0", "bin")
      fs.mkdirSync(bin, { recursive: true })
      const runtime = path.join(bin, "runtime")
      fs.symlinkSync(process.execPath, runtime)
      const probe = path.join(dir, "probe.ts")
      const module = path.join(import.meta.dir, "../../src/tool/shell/self-kill.ts")
      fs.writeFileSync(
        probe,
        [
          `import * as SelfKill from ${JSON.stringify(module)}`,
          `console.log(JSON.stringify(SelfKill.check([["pkill", "-f", '"my_bench|v2"']]) ?? null))`,
        ].join("\n"),
      )
      const res = spawnSync(runtime, [probe], { encoding: "utf8", timeout: 20_000 })
      expect(res.status).toBe(0)
      const text = JSON.parse(res.stdout.trim().split("\n").at(-1)!) as string | null
      expect(text).toContain("was not run")
      expect(text).toContain("v22.24.0")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a pattern nothing runs under goes through", () => {
    expect(SelfKill.check([["pkill", "-f", "praex-self-kill-test-no-such-process-7f3a91"]])).toBeUndefined()
  })
})
