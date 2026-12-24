import { afterEach, expect, spyOn, test } from "bun:test"
import * as PraexUpdate from "../../src/installation/praex-update"
import { UpgradeCommand } from "../../src/cli/cmd/upgrade"

const tty = process.stdout.isTTY
const undo: Array<() => void> = []
afterEach(() => {
  process.stdout.isTTY = tty
  undo.splice(0).forEach((x) => x())
})

/** Runs `praex upgrade` against a stand-in update that takes a moment, and returns what it wrote. */
async function upgrade(terminal: boolean) {
  const out: string[] = []
  const slow = <T>(value: T) => Bun.sleep(400).then(() => value)
  const manifest = { version: "999.0.0" } as NonNullable<Awaited<ReturnType<typeof PraexUpdate.fetchManifest>>>
  const spies = [
    spyOn(PraexUpdate, "supported").mockReturnValue(true),
    spyOn(PraexUpdate, "fetchManifest").mockImplementation(() => slow(manifest)),
    spyOn(PraexUpdate, "apply").mockImplementation(() => slow("999.0.0")),
    spyOn(process.stdout, "write").mockImplementation((text) => {
      out.push(String(text))
      return true
    }),
  ]
  undo.push(() => spies.forEach((x) => x.mockRestore()))
  process.stdout.isTTY = terminal
  await UpgradeCommand.handler({})
  spies.forEach((x) => x.mockRestore())
  return out.join("")
}

test("a spinner that is not on a terminal writes each message once", async () => {
  const text = await upgrade(false)
  expect(text.split("Checking for updates").length - 1).toBe(1)
  expect(text.split("Updating to v999.0.0").length - 1).toBe(1)
  expect(text.split("Updated to v999.0.0").length - 1).toBe(1)
  expect(text).not.toContain("\x1b[?25l")
})

test("on a terminal it still turns", async () => {
  const text = await upgrade(true)
  expect(text.split("Updating to v999.0.0").length - 1).toBeGreaterThan(2)
  expect(text).toContain("Updated to v999.0.0")
})
