import { describe, expect, test } from "bun:test"
import { createDialogGate, createFolderPickerStart } from "./folder-picker"

describe("createFolderPickerStart", () => {
  test("starts in the home folder before anything was picked", () => {
    expect(createFolderPickerStart(() => "/home/user").path()).toBe("/home/user")
  })

  test("starts in the folder picked last in this session", () => {
    const start = createFolderPickerStart(() => "/home/user")
    start.picked(["/work/first"])
    start.picked(["/work/second", "/work/third"])
    expect(start.path()).toBe("/work/second")
  })

  test("a path from the caller wins and is not remembered", () => {
    const start = createFolderPickerStart(() => "/home/user")
    start.picked(["/work/first"])
    expect(start.path("/asked/for")).toBe("/asked/for")
    expect(start.path()).toBe("/work/first")
  })

  test("a cancelled dialog keeps the folder picked before", () => {
    const start = createFolderPickerStart(() => "/home/user")
    start.picked(["/work/first"])
    start.picked([])
    expect(start.path()).toBe("/work/first")
  })

  test("asks for the home folder only when it is needed", () => {
    const calls: string[] = []
    const start = createFolderPickerStart(() => {
      calls.push("home")
      return "/home/user"
    })
    start.picked(["/work/first"])
    start.path()
    start.path("/asked/for")
    expect(calls).toEqual([])
  })
})

describe("createDialogGate", () => {
  test("drops a concurrent dialog for the same window while one is open", async () => {
    const gate = createDialogGate()
    let release!: (value: string) => void
    const first = gate.run(1, () => new Promise<string>((resolve) => (release = resolve)))
    expect(gate.isOpen(1)).toBe(true)

    let secondRan = false
    const second = await gate.run(1, async () => {
      secondRan = true
      return "second"
    })
    expect(second).toBeNull()
    expect(secondRan).toBe(false)

    // Another window is unaffected
    expect(await gate.run(2, async () => "other")).toBe("other")

    release("first")
    expect(await first).toBe("first")
    expect(gate.isOpen(1)).toBe(false)
    expect(await gate.run(1, async () => "after")).toBe("after")
  })

  test("releases the lock when a dialog task rejects", async () => {
    const gate = createDialogGate()
    await expect(
      gate.run(1, async () => {
        throw new Error("boom")
      }),
    ).rejects.toThrow("boom")
    expect(gate.isOpen(1)).toBe(false)
    expect(await gate.run(1, async () => "ok")).toBe("ok")
  })
})
