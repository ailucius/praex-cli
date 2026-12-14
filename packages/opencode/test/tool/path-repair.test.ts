import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PathRepair } from "../../src/tool/path-repair"

const probe = PathRepair.disk

const made: string[] = []
afterAll(() => {
  for (const root of made) fs.rmSync(root, { recursive: true, force: true })
})

function project(shape: string, files: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "path-repair-"))
  made.push(root)
  const dir = path.join(root, shape)
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), "x")
  }
  return { root, dir }
}

describe("path-repair: the working folder was mis-copied", () => {
  test("dashes written as slashes (the case from the study)", () => {
    const { root, dir } = project("praex-next-level-2026-12/sandbox/repo-praex", ["calc.py"])
    const wrong = path.join(root, "praex/next-level/2026-12/sandbox/repo-praex/calc.py")
    expect(PathRepair.closest(wrong, dir, probe)).toBe(path.join(dir, "calc.py"))
  })

  test("spaces and brackets dropped or replaced", () => {
    const { root, dir } = project("My Projects (2026)/calc demo", ["src/calc.py"])
    for (const wrong of ["My_Projects_2026/calc_demo/src/calc.py", "MyProjects(2026)/calc-demo/src/calc.py"])
      expect(PathRepair.closest(path.join(root, wrong), dir, probe)).toBe(path.join(dir, "src/calc.py"))
  })

  test("a file that is still to be written keeps its place inside the real working folder", () => {
    const { root, dir } = project("praex-next-level-2026-12", ["calc.py"])
    const wrong = path.join(root, "praex/next/level/2026/12/new/module.py")
    expect(PathRepair.insideWorkdir(wrong, dir)).toBe(path.join(dir, "new/module.py"))
    // closest() only returns files that exist
    expect(PathRepair.closest(wrong, dir, probe)).toBeUndefined()
  })

  test("a path that is simply somewhere else is left alone", () => {
    const { dir } = project("repo", ["calc.py"])
    expect(PathRepair.insideWorkdir("/etc/hosts", dir)).toBeUndefined()
    expect(PathRepair.closest("/etc/definitely-not-here.conf", dir, probe)).toBeUndefined()
  })

  test("a path that is already right is not touched", () => {
    const { dir } = project("praex-next-level-2026-12", ["calc.py"])
    expect(PathRepair.closest(path.join(dir, "calc.py"), dir, probe)).toBeUndefined()
    expect(PathRepair.insideWorkdir(path.join(dir, "calc.py"), dir)).toBeUndefined()
  })
})

describe("path-repair: a name that lives somewhere below the working folder", () => {
  test("a bare file name with exactly one match", () => {
    const { dir } = project("repo", ["src/app/calc.py", "README.md"])
    expect(PathRepair.closest("calc.py", dir, probe)).toBe(path.join(dir, "src/app/calc.py"))
  })

  test("a relative path that leads nowhere, one file of that name", () => {
    const { dir } = project("repo", ["src/app/calc.py"])
    expect(PathRepair.closest("lib/calc.py", dir, probe)).toBe(path.join(dir, "src/app/calc.py"))
  })

  test("two files of that name: no guess", () => {
    const { dir } = project("repo", ["a/calc.py", "b/calc.py"])
    expect(PathRepair.closest("calc.py", dir, probe)).toBeUndefined()
  })

  test("folders with a dot in their name are searched too", () => {
    const { dir } = project("repo", ["pkg.v2/inner/calc.py"])
    expect(PathRepair.closest("calc.py", dir, probe)).toBe(path.join(dir, "pkg.v2/inner/calc.py"))
  })

  test("no file of that name: no guess, and folders like node_modules are not searched", () => {
    const { dir } = project("repo", ["node_modules/pkg/calc.py", ".git/calc.py"])
    expect(PathRepair.closest("calc.py", dir, probe)).toBeUndefined()
  })

  test("an absolute path outside the working folder is never matched by name", () => {
    const { dir } = project("repo", ["calc.py"])
    expect(PathRepair.closest("/somewhere/else/calc.py", dir, probe)).toBeUndefined()
  })
})

describe("path-repair: what the tools get", () => {
  test("read and edit: the repaired path with a note that names both paths and the working folder", () => {
    const { root, dir } = project("praex-next-level-2026-12", ["calc.py"])
    const wrong = path.join(root, "praex/next-level/2026-12/calc.py")
    const out = PathRepair.existing(wrong, dir)
    expect(out.path).toBe(path.join(dir, "calc.py"))
    expect(out.note).toContain(`${wrong} does not exist.`)
    expect(out.note).toContain(`${path.join(dir, "calc.py")} was used instead.`)
    expect(out.note).toContain(`The working folder is ${dir}.`)
  })

  test("read and edit: a path that exists, or cannot be repaired, comes back unchanged and without a note", () => {
    const { dir } = project("repo", ["calc.py"])
    expect(PathRepair.existing("calc.py", dir)).toEqual({ path: path.join(dir, "calc.py") })
    expect(PathRepair.existing("missing.py", dir)).toEqual({ path: path.join(dir, "missing.py") })
    expect(PathRepair.existing("/etc/definitely-not-here.conf", dir)).toEqual({ path: "/etc/definitely-not-here.conf" })
  })

  test("write: a new file under a mis-copied working folder lands in the real one", () => {
    const { root, dir } = project("praex-next-level-2026-12", ["calc.py"])
    const out = PathRepair.target(path.join(root, "praex/next-level/2026-12/pkg/new.py"), dir)
    expect(out.path).toBe(path.join(dir, "pkg/new.py"))
    expect(out.note).toContain("was used instead.")
  })

  test("write: a new file by a bare name is not sent to another file of that name", () => {
    const { dir } = project("repo", ["src/calc.py"])
    expect(PathRepair.target("calc.py", dir)).toEqual({ path: path.join(dir, "calc.py") })
  })

  test("a real folder next to the working folder is never taken for a spelling mistake", () => {
    const { root, dir } = project("my-app", ["calc.py"])
    fs.mkdirSync(path.join(root, "myapp"))
    expect(PathRepair.existing(path.join(root, "myapp/calc.py"), dir).note).toBeUndefined()
    expect(PathRepair.target(path.join(root, "myapp/new.py"), dir)).toEqual({ path: path.join(root, "myapp/new.py") })
  })

  test("a path whose folder does not exist leads nowhere; a missing file in a real folder does not", () => {
    const { dir } = project("repo", ["calc.py"])
    expect(PathRepair.nowhere("/definitely/not/here/calc.py")).toBe(true)
    expect(PathRepair.nowhere("/etc/definitely-not-here.conf")).toBe(false)
    expect(PathRepair.nowhere(path.join(dir, "missing.py"))).toBe(false)
  })

  test("normalizes .. segments in absolute paths for existing and target", () => {
    const { dir } = project("repo", [".git/config", "src/index.ts"])
    const unnormalizedExisting = `${dir}/src/../.git/config`
    expect(PathRepair.existing(unnormalizedExisting, dir).path).toBe(path.join(dir, ".git/config"))
    const unnormalizedTarget = `${dir}/src/../.git/hooks/pre-commit`
    expect(PathRepair.target(unnormalizedTarget, dir).path).toBe(path.join(dir, ".git/hooks/pre-commit"))
  })
})

describe("path-repair: the sentence for a path that could not be repaired", () => {
  test("names the working folder", () => {
    expect(PathRepair.hint("/home/u/praex-next-level-2026-12")).toContain("The working folder is /home/u/praex-next-level-2026-12.")
  })
})
