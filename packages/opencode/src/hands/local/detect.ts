import fs from "node:fs"
import path from "node:path"

const WEB_DEPENDENCIES = new Set([
  "vite",
  "next",
  "react-scripts",
  "@angular/core",
  "vue",
  "nuxt",
  "svelte",
  "@sveltejs/kit",
  "astro",
  "remix",
  "@remix-run/dev",
  "gatsby",
  "parcel",
  "webpack-dev-server",
  "solid-start",
  "@solidjs/start",
  "qwik",
  "ember-cli",
])

function hasWebDependency(dir: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
    return [pkg?.dependencies, pkg?.devDependencies].some(
      (deps) => deps && typeof deps === "object" && Object.keys(deps).some((name) => WEB_DEPENDENCIES.has(name)),
    )
  } catch {
    return false
  }
}

function hasIndexHtml(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, "index.html")).isFile()
  } catch {
    return false
  }
}

export function isWebProject(dir: string): boolean {
  return hasWebDependency(dir) || hasIndexHtml(dir)
}

function childDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name))
  } catch {
    return []
  }
}

/** The directory, the worktree, and the direct children of their apps/ and packages/ folders. */
export function projectDirs(directory: string, worktree: string): string[] {
  const out = new Set<string>()
  for (const base of [directory, worktree]) {
    out.add(base)
    for (const group of ["apps", "packages"]) for (const child of childDirs(path.join(base, group))) out.add(child)
  }
  return [...out]
}

export function testBrowserOn(setting: boolean | undefined, directory: string, worktree: string): boolean {
  if (typeof setting === "boolean") return setting
  return projectDirs(directory, worktree).some(isWebProject)
}
