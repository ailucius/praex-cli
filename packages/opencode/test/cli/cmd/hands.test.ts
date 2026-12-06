import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import net from "node:net"
import path from "node:path"
import yargs from "yargs"
import { HandsCommand, runStatus } from "../../../src/cli/cmd/hands"
import { install, type RegistryWriter } from "../../../src/hands/install"

const roots: string[] = []
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hands-cmd-"))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const noRegistry: RegistryWriter = { set() {}, remove() {}, has: () => true }

describe("hands command", () => {
  test("is hidden from help", () => {
    expect(HandsCommand.describe).toBe(false)
  })

  test("parses install, status, uninstall and host to the right subcommand without running handlers", async () => {
    for (const name of ["install", "status", "uninstall", "host"]) {
      const seen: string[][] = []
      const parser = yargs([])
        .command(HandsCommand as any)
        .middleware((argv: any) => {
          seen.push(argv._.map(String))
          throw new Error("stop before handler")
        }, false)
        .exitProcess(false)
        .fail(false)
      try {
        await parser.parseAsync(["hands", name])
      } catch {}
      expect(seen).toEqual([["hands", name]])
    }
  })

  test("hands without a subcommand is refused", async () => {
    const parser = yargs([])
      .command(HandsCommand as any)
      .exitProcess(false)
      .fail(false)
    let failed = false
    try {
      await parser.parseAsync(["hands"])
    } catch {
      failed = true
    }
    expect(failed).toBe(true)
  })

  test("praex --help does not mention hands", () => {
    const home = tmp()
    const proc = Bun.spawnSync([process.execPath, "run", "src/index.ts", "--help"], {
      cwd: path.resolve(import.meta.dir, "../../.."),
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, "c"),
        XDG_DATA_HOME: path.join(home, "d"),
        XDG_STATE_HOME: path.join(home, "s"),
        XDG_CACHE_HOME: path.join(home, "k"),
      },
    })
    const out = proc.stdout.toString() + proc.stderr.toString()
    expect(out.length).toBeGreaterThan(0)
    expect(out.toLowerCase()).not.toContain("hands")
  }, 30000)
})

describe("status output", () => {
  test("nothing installed and no extension", async () => {
    const lines: string[] = []
    await runStatus({
      platform: "linux",
      home: tmp(),
      socket: path.join(tmp(), "none.sock"),
      print: (l) => lines.push(l),
    })
    const text = lines.join("\n")
    expect(text).toContain("Browsers with the host installed: none")
    expect(text).toContain("Browser extension: not connected")
  })

  test("a connect failure other than not_running prints its own message", async () => {
    const dir = tmp()
    const sock = path.join(dir, "silent.sock")
    const server = net.createServer(() => {})
    await new Promise<void>((resolve) => server.listen(sock, resolve))
    try {
      const lines: string[] = []
      await runStatus({ platform: "linux", home: tmp(), socket: sock, print: (l) => lines.push(l) })
      const text = lines.join("\n")
      expect(text).toContain("The browser did not answer in time.")
      expect(text).not.toContain("not connected")
    } finally {
      server.close()
    }
  })

  test("moved binary sentence", async () => {
    const home = tmp()
    fs.mkdirSync(path.join(home, ".config/google-chrome"), { recursive: true })
    install({
      platform: "linux",
      home,
      binary: path.join(home, "missing", "praex"),
      extensionIds: ["a".repeat(32)],
      registry: noRegistry,
      onlyExisting: true,
    })
    const lines: string[] = []
    await runStatus({ platform: "linux", home, socket: path.join(tmp(), "none.sock"), print: (l) => lines.push(l) })
    const text = lines.join("\n")
    expect(text).toContain("chrome")
    expect(text).toContain("The praex binary moved. Run praex hands install again.")
    expect(text).not.toMatch(/[\u2013\u2014]/)
  })
})
