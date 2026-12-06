import { describe, expect, test } from "bun:test"
import { changelogUrl, loadReleaseHighlights } from "./highlights"

// The feeds praex-web writes: newest first, { version, date, notes }.
const desktopFeed = [
  { version: "0.1.45", date: "2026-12-20", notes: ["Note for 0.1.45"] },
  { version: "0.1.44", date: "2026-12-10", notes: ["Note for 0.1.44", "Second note for 0.1.44"] },
  { version: "0.1.43", date: "2026-12-06", notes: ["Note for 0.1.43"] },
]
const titles = (h: { title: string }[]) => h.map((x) => x.title)

describe("release notes feed", () => {
  test("the desktop app reads its own feed, the web build the CLI's", () => {
    expect(changelogUrl("desktop")).toBe("https://praex.ai/dl/desktop/changelog.json")
    expect(changelogUrl("web")).toBe("https://praex.ai/dl/changelog.json")
  })

  test("after an update, the notes run from the new version back to the one before it", () => {
    expect(titles(loadReleaseHighlights(desktopFeed, "0.1.44", "0.1.43"))).toEqual([
      "Note for 0.1.44",
      "Second note for 0.1.44",
    ])
    expect(titles(loadReleaseHighlights(desktopFeed, "0.1.45", "0.1.43"))).toEqual([
      "Note for 0.1.45",
      "Note for 0.1.44",
      "Second note for 0.1.44",
    ])
    expect(loadReleaseHighlights(desktopFeed, "0.1.44", "0.1.43")[0].description).toBe("Praex 0.1.44")
  })

  test("a version the feed does not list gets no notes, not the newest entry's", () => {
    // desktop 0.1.43 read the CLI feed: its version is not there, and v0.1.68's notes were shown
    const cliFeed = [{ version: "v0.1.68", date: "2026-12-06", notes: ["A CLI note"] }]
    expect(loadReleaseHighlights(cliFeed, "0.1.43", "0.1.42")).toEqual([])
    // the web build reports the app package version, which is not a CLI version
    expect(loadReleaseHighlights(cliFeed, "1.17.6", "1.17.5")).toEqual([])
    expect(loadReleaseHighlights(desktopFeed, "0.1.46", "0.1.45")).toEqual([])
  })

  test("a v prefix matches, and a damaged feed gives no notes", () => {
    expect(titles(loadReleaseHighlights([{ version: "v0.1.44", notes: ["Tagged note"] }], "0.1.44", "0.1.43"))).toEqual(
      ["Tagged note"],
    )
    expect(loadReleaseHighlights({ not: "a feed" }, "0.1.44", "0.1.43")).toEqual([])
    expect(loadReleaseHighlights([], "0.1.44", "0.1.43")).toEqual([])
  })
})
