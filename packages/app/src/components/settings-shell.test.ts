import { describe, expect, test } from "bun:test"
import { saveShell } from "./settings-shell"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("saveShell", () => {
  test("saves the picked shell", async () => {
    const saved: unknown[] = []
    const reported: string[] = []
    saveShell(
      "/bin/zsh",
      async (config) => {
        saved.push(config)
      },
      (message) => reported.push(message),
    )
    await settle()
    expect(saved).toEqual([{ shell: "/bin/zsh" }])
    expect(reported).toEqual([])
  })

  test("reports a save the server refuses instead of dropping it", async () => {
    const reported: string[] = []
    saveShell(
      "/bin/fish",
      () => Promise.reject(new Error("Config file is read-only")),
      (message) => reported.push(message),
    )
    await settle()
    expect(reported).toEqual(["Config file is read-only"])
  })

  test("reports a refusal that is not an Error", async () => {
    const reported: string[] = []
    saveShell(
      "/bin/fish",
      () => Promise.reject("server unreachable"),
      (message) => reported.push(message),
    )
    await settle()
    expect(reported).toEqual(["server unreachable"])
  })
})
