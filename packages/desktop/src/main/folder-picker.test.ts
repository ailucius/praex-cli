import { describe, expect, test } from "bun:test"
import { createFolderPickerStart } from "./folder-picker"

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
