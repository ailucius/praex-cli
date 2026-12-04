import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "fs/promises"
import os from "os"
import path from "path"
import { isMissingFile, readJson } from "../../src/util/persistence"

describe("persistence", () => {
  test("a file that is not there yet counts as missing", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "praex-persistence-"))
    try {
      const error = await readJson(path.join(dir, "kv.json")).catch((error: unknown) => error)
      expect(isMissingFile(error)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("a file that is there but broken is not missing", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "praex-persistence-"))
    try {
      const file = path.join(dir, "kv.json")
      await writeFile(file, "{ not json")
      const error = await readJson(file).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      expect(isMissingFile(error)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("values that are not errors are not missing files", () => {
    expect(isMissingFile(undefined)).toBe(false)
    expect(isMissingFile("ENOENT")).toBe(false)
    expect(isMissingFile({ code: "EACCES" })).toBe(false)
  })
})
