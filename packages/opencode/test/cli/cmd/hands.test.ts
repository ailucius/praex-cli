import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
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

const noRegistry: RegistryWriter = { set() {}, remove() {} }

describe("hands command", () => {
  test("is hidden from help", () => {
    expect(HandsCommand.describe).toBe(false)
  })

  test("parser knows the four subcommands", async () => {
    const seen: string[] = []
    const parser = yargs([])
      .command(HandsCommand as any)
      .exitProcess(false)
      .fail((msg: string, err: Error) => {
        throw err ?? new Error(msg)
      })
    const help = await new Promise<string>((resolve) => parser.parse(["hands", "--help"], {}, (_e, _a, out) => resolve(out)))
    for (const name of ["install", "status", "uninstall", "host"]) {
      expect(help).toContain(name)
      seen.push(name)
    }
    expect(seen.length).toBe(4)
    expect(help).not.toMatch(/[\u2013\u2014]/)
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
  })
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
