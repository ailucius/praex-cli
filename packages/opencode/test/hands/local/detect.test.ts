import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { isWebProject, projectDirs, testBrowserOn } from "../../../src/hands/local/detect"

const roots: string[] = []
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "hands-detect-"))
  roots.push(dir)
  return dir
}
const pkg = (dir: string, value: unknown) => fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(value))
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const names = [
  "vite", "next", "react-scripts", "@angular/core", "vue", "nuxt", "svelte", "@sveltejs/kit", "astro", "remix",
  "@remix-run/dev", "gatsby", "parcel", "webpack-dev-server", "solid-start", "@solidjs/start", "qwik", "ember-cli",
]

describe("isWebProject", () => {
  test.each(names)("a devDependency on %s makes a web project", (name) => {
    const dir = tmp()
    pkg(dir, { devDependencies: { [name]: "1.0.0" } })
    expect(isWebProject(dir)).toBe(true)
  })
  test("a dependency on vite makes a web project", () => {
    const dir = tmp()
    pkg(dir, { dependencies: { vite: "^5" } })
    expect(isWebProject(dir)).toBe(true)
  })
  test("an index.html at the top makes a web project", () => {
    const dir = tmp()
    fs.writeFileSync(path.join(dir, "index.html"), "<html></html>")
    expect(isWebProject(dir)).toBe(true)
  })
  test("a plain package without web dependencies is not", () => {
    const dir = tmp()
    pkg(dir, { dependencies: { effect: "1.0.0" } })
    expect(isWebProject(dir)).toBe(false)
  })
  test("a broken package.json is not a web project and does not throw", () => {
    const dir = tmp()
    fs.writeFileSync(path.join(dir, "package.json"), "{ not json")
    expect(isWebProject(dir)).toBe(false)
  })
  test("a missing directory is not a web project", () => {
    expect(isWebProject(path.join(tmp(), "nope"))).toBe(false)
  })
})

describe("projectDirs", () => {
  test("apps/web inside a monorepo is found", () => {
    const root = tmp()
    fs.mkdirSync(path.join(root, "apps", "web"), { recursive: true })
    fs.mkdirSync(path.join(root, "packages", "ui"), { recursive: true })
    fs.writeFileSync(path.join(root, "apps", "note.txt"), "x")
    const dirs = projectDirs(root, root)
    expect(dirs).toContain(root)
    expect(dirs).toContain(path.join(root, "apps", "web"))
    expect(dirs).toContain(path.join(root, "packages", "ui"))
    expect(dirs).not.toContain(path.join(root, "apps", "note.txt"))
    expect(new Set(dirs).size).toBe(dirs.length)
  })
  test("a web app under apps/ makes the monorepo count", () => {
    const root = tmp()
    fs.mkdirSync(path.join(root, "apps", "web"), { recursive: true })
    pkg(path.join(root, "apps", "web"), { dependencies: { next: "15" } })
    expect(testBrowserOn(undefined, root, root)).toBe(true)
  })
  test("directory and worktree are both covered", () => {
    const a = tmp()
    const b = tmp()
    expect(projectDirs(a, b)).toEqual(expect.arrayContaining([a, b]))
  })
})

describe("testBrowserOn", () => {
  test("the setting wins over detection", () => {
    const web = tmp()
    pkg(web, { dependencies: { vite: "5" } })
    const plain = tmp()
    pkg(plain, { dependencies: { effect: "1" } })
    expect(testBrowserOn(false, web, web)).toBe(false)
    expect(testBrowserOn(true, plain, plain)).toBe(true)
    expect(testBrowserOn(undefined, web, web)).toBe(true)
    expect(testBrowserOn(undefined, plain, plain)).toBe(false)
  })
})
