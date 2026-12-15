import { describe, expect, test } from "bun:test"
import { HomeGuard } from "@opencode-ai/core/filesystem/home-guard"

describe("HomeGuard.isHome", () => {
  test("the home folder itself is home", () => {
    expect(HomeGuard.isHome("/home/ana", "/home/ana", "linux")).toBe(true)
  })

  test("a trailing slash does not matter", () => {
    expect(HomeGuard.isHome("/home/ana/", "/home/ana", "linux")).toBe(true)
    expect(HomeGuard.isHome("/home/ana", "/home/ana/", "linux")).toBe(true)
  })

  test("a folder inside home is not home", () => {
    expect(HomeGuard.isHome("/home/ana/dev/app", "/home/ana", "linux")).toBe(false)
  })

  test("a folder above home is not home", () => {
    expect(HomeGuard.isHome("/home", "/home/ana", "linux")).toBe(false)
    expect(HomeGuard.isHome("/", "/home/ana", "linux")).toBe(false)
  })

  test("a sibling with the same prefix is not home", () => {
    expect(HomeGuard.isHome("/home/anabel", "/home/ana", "linux")).toBe(false)
  })

  test("case matters on linux, not on macOS or Windows", () => {
    expect(HomeGuard.isHome("/home/Ana", "/home/ana", "linux")).toBe(false)
    expect(HomeGuard.isHome("/Users/Ana", "/Users/ana", "darwin")).toBe(true)
    expect(HomeGuard.isHome("C:\\Users\\Ana", "c:\\users\\ana", "win32")).toBe(true)
  })

  test("an unknown home matches nothing", () => {
    expect(HomeGuard.isHome("/home/ana", "", "linux")).toBe(false)
  })
})

describe("HomeGuard.isHome through symlinks", () => {
  // Fedora Atomic: /home is a link to /var/home
  const links: Record<string, string> = { "/home/ana": "/var/home/ana", "/Users/Ana": "/Volumes/Data/Users/Ana" }
  const real = (p: string) => links[p] ?? p

  test("a symlinked home matches its real folder, either way round", () => {
    expect(HomeGuard.isHome("/var/home/ana", "/home/ana", "linux", real)).toBe(true)
    expect(HomeGuard.isHome("/home/ana", "/var/home/ana", "linux", real)).toBe(true)
    expect(HomeGuard.plan("/var/home/ana", "/home/ana", "linux", real)).toEqual({ watch: false, index: "bounded" })
  })

  test("a folder inside the real home is still not home", () => {
    expect(HomeGuard.isHome("/var/home/ana/dev", "/home/ana", "linux", real)).toBe(false)
  })

  test("the case rule still holds after resolving", () => {
    expect(HomeGuard.isHome("/volumes/data/users/ana", "/Users/Ana", "darwin", real)).toBe(true)
    expect(HomeGuard.isHome("/VAR/home/ana", "/home/ana", "linux", real)).toBe(false)
  })

  test("realpath falls back to the path itself when it cannot resolve", () => {
    expect(HomeGuard.realpath("/no/such/folder/praex-test")).toBe("/no/such/folder/praex-test")
  })
})

describe("HomeGuard.plan", () => {
  test("home gets no recursive watcher and no full index", () => {
    expect(HomeGuard.plan("/home/ana", "/home/ana", "linux")).toEqual({ watch: false, index: "bounded" })
  })

  test("a project inside home is watched and indexed as before", () => {
    expect(HomeGuard.plan("/home/ana/dev/app", "/home/ana", "linux")).toEqual({ watch: true, index: "full" })
  })

  test("the bounds for search in home are finite", () => {
    expect(HomeGuard.BOUNDS.depth).toBeGreaterThan(0)
    expect(HomeGuard.BOUNDS.depth).toBeLessThanOrEqual(6)
    expect(HomeGuard.BOUNDS.files).toBeGreaterThan(0)
    expect(HomeGuard.BOUNDS.files).toBeLessThanOrEqual(20_000)
  })
})
