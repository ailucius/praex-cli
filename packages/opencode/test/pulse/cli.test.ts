import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import yargs from "yargs"
import { PulseCommand } from "../../src/cli/cmd/pulse"
import { NetworkGuard } from "../lib/network-guard"

const roots: string[] = []
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-cli-"))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

async function parsePath(argv: string[]): Promise<string[]> {
  let seen: string[] = []
  const parser = yargs([])
    .command(PulseCommand as any)
    .middleware((a: any) => {
      seen = a._.map(String)
      throw new Error("stop-before-handler")
    }, false)
    .exitProcess(false)
    .fail(false)
  try {
    await parser.parseAsync(argv)
  } catch (err) {
    if ((err as Error).message !== "stop-before-handler") throw err
  }
  return seen
}

describe("praex pulse CLI wiring", () => {
  test("parses all Phase 1 and Phase 2 pulse subcommands cleanly", async () => {
    const cases: { argv: string[]; expected: string[] }[] = [
      { argv: ["pulse", "status"], expected: ["pulse", "status"] },
      { argv: ["pulse", "activity", "--limit", "10"], expected: ["pulse", "activity"] },
      { argv: ["pulse", "diff", "praex/pulse/a/1"], expected: ["pulse", "diff"] },
      { argv: ["pulse", "approve", "praex/pulse/a/1"], expected: ["pulse", "approve"] },
      { argv: ["pulse", "discard", "praex/pulse/a/1"], expected: ["pulse", "discard"] },
      { argv: ["pulse", "budget", "--daily", "0"], expected: ["pulse", "budget"] },
      { argv: ["pulse", "memory", "list"], expected: ["pulse", "memory", "list"] },
      { argv: ["pulse", "memory", "edit", "foo", "--title", "Foo", "--content", "Bar"], expected: ["pulse", "memory", "edit"] },
      { argv: ["pulse", "memory", "pin", "foo"], expected: ["pulse", "memory", "pin"] },
      { argv: ["pulse", "memory", "unpin", "foo"], expected: ["pulse", "memory", "unpin"] },
      { argv: ["pulse", "memory", "forget", "foo"], expected: ["pulse", "memory", "forget"] },
      { argv: ["pulse", "memory", "forget-source", "dream"], expected: ["pulse", "memory", "forget-source"] },
      { argv: ["pulse", "memory", "pending"], expected: ["pulse", "memory", "pending"] },
      { argv: ["pulse", "memory", "approve", "p1"], expected: ["pulse", "memory", "approve"] },
      { argv: ["pulse", "memory", "reject", "p1"], expected: ["pulse", "memory", "reject"] },
      { argv: ["pulse", "memory", "dream"], expected: ["pulse", "memory", "dream"] },
      { argv: ["pulse", "trigger", "list"], expected: ["pulse", "trigger", "list"] },
      {
        argv: ["pulse", "trigger", "add", "--name", "Watch", "--type", "git-branch", "--prompt", "check"],
        expected: ["pulse", "trigger", "add"],
      },
      { argv: ["pulse", "trigger", "remove", "watch"], expected: ["pulse", "trigger", "remove"] },
      { argv: ["pulse", "trigger", "toggle", "watch"], expected: ["pulse", "trigger", "toggle"] },
      { argv: ["pulse", "trigger", "check", "--dry-run"], expected: ["pulse", "trigger", "check"] },
      { argv: ["pulse", "bridge", "status"], expected: ["pulse", "bridge", "status"] },
      { argv: ["pulse", "bridge", "telegram", "--enable"], expected: ["pulse", "bridge", "telegram"] },
      { argv: ["pulse", "bridge", "slack", "--channel", "C1"], expected: ["pulse", "bridge", "slack"] },
      { argv: ["pulse", "bridge", "imap", "--host", "imap.x", "--username", "u"], expected: ["pulse", "bridge", "imap"] },
      { argv: ["pulse", "daemon", "run"], expected: ["pulse", "daemon", "run"] },
      { argv: ["pulse", "daemon", "status"], expected: ["pulse", "daemon", "status"] },
      { argv: ["pulse", "daemon", "install"], expected: ["pulse", "daemon", "install"] },
      { argv: ["pulse", "daemon", "uninstall"], expected: ["pulse", "daemon", "uninstall"] },
      { argv: ["pulse", "daemon", "docker", "./out"], expected: ["pulse", "daemon", "docker"] },
    ]

    for (const c of cases) {
      expect(await parsePath(c.argv)).toEqual(c.expected)
    }
  })

  test("praex --help shows pulse and praex pulse --help has no em or en dashes", () => {
    const home = tmp()
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, "c"),
      XDG_DATA_HOME: path.join(home, "d"),
      XDG_STATE_HOME: path.join(home, "s"),
      XDG_CACHE_HOME: path.join(home, "k"),
    }
    const cwd = path.resolve(import.meta.dir, "../..")

    const top = Bun.spawnSync([process.execPath, ...NetworkGuard.bunArgs("src/index.ts"), "--help"], { cwd, env })
    const topOut = top.stdout.toString() + top.stderr.toString()
    expect(top.exitCode).toBe(0)
    expect(topOut).toContain("pulse")
    expect(topOut.toLowerCase()).not.toContain("hands")

    const pulseHelp = Bun.spawnSync([process.execPath, ...NetworkGuard.bunArgs("src/index.ts"), "pulse", "--help"], {
      cwd,
      env,
    })
    const pulseOut = pulseHelp.stdout.toString() + pulseHelp.stderr.toString()
    expect(pulseHelp.exitCode).toBe(0)
    expect(pulseOut).toContain("status")
    expect(pulseOut).toContain("activity")
    expect(pulseOut).toContain("memory")
    expect(pulseOut).toContain("budget")
    expect(pulseOut).toContain("trigger")
    expect(pulseOut).toContain("bridge")
    expect(pulseOut).toContain("daemon")
    expect(pulseOut).not.toMatch(/[\u2013\u2014]/)
  }, 30000)
})
