import { describe, expect, test } from "bun:test"
import path from "path"
import { InstallationVersion } from "@opencode-ai/core/installation/version"

const pkgDir = path.resolve(import.meta.dir, "../..")
const entry = path.join(pkgDir, "src/index.ts")

async function runCli(args: string[]) {
  const proc = Bun.spawn([process.execPath, entry, ...args], {
    cwd: pkgDir,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

describe("CLI --version / -v startup fast-path", () => {
  test("praex --version writes the exact version to stdout with zero stderr bytes", async () => {
    const res = await runCli(["--version"])
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toBe(`${InstallationVersion}\n`)
    expect(res.stderr).toBe("")
  })

  test("praex -v writes the exact version to stdout with zero stderr bytes", async () => {
    const res = await runCli(["-v"])
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toBe(`${InstallationVersion}\n`)
    expect(res.stderr).toBe("")
  })
})
