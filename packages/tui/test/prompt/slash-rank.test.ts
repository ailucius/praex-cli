import { describe, expect, test } from "bun:test"
import { SLASH_PRIORITY, rankSlashMatches, selectSlash } from "../../src/component/prompt/slash-rank"

// 15 Dec: typing "/mod" put /mode first and Enter ran it; fuzzy scoring favours the shorter name.
const opt = (name: string, aliases?: string[]) => ({ display: "/" + name + "   ", aliases })
const names = (list: { display: string }[]) => list.map((o) => o.display.trim())

describe("slash command ranking", () => {
  test("/mod puts /models before /mode", () => {
    expect(names(rankSlashMatches("mod", [opt("mode"), opt("models", ["model", "mo"])]))[0]).toBe("/models")
  })

  test("commands that start with what was typed come before the other fuzzy matches", () => {
    const fuzzy = [opt("compact"), opt("connectors"), opt("copy")]
    expect(names(rankSlashMatches("co", fuzzy))).toEqual(["/compact", "/copy", "/connectors"])
    const withLoose = [opt("undo"), opt("diff")]
    // "di" starts /diff only; /undo stays after it in its fuzzy place
    expect(names(rankSlashMatches("di", withLoose))).toEqual(["/diff", "/undo"])
  })

  test("an alias that starts with what was typed counts as a start", () => {
    expect(names(rankSlashMatches("cle", [opt("compact"), opt("new", ["clear"])]))[0]).toBe("/new")
  })

  // 18 Dec: "/eff" offered /diff and /trust; the effort picker was called /variants
  test("/eff finds /effort, and the old name still reaches it", () => {
    const fuzzy = [opt("diff"), opt("trust"), opt("effort", ["variants", "variant"])]
    expect(names(rankSlashMatches("eff", fuzzy))[0]).toBe("/effort")
    expect(names(rankSlashMatches("var", [opt("move"), opt("effort", ["variants", "variant"])]))[0]).toBe("/effort")
    expect(names(rankSlashMatches("variants", [opt("move"), opt("effort", ["variants", "variant"])]))[0]).toBe("/effort")
  })

  test("/effort sits right after /models in the everyday order", () => {
    expect(SLASH_PRIORITY.indexOf("/effort")).toBe(SLASH_PRIORITY.indexOf("/models") + 1)
  })

  test("a command outside the everyday list keeps a stable order after the listed ones", () => {
    expect(names(rankSlashMatches("s", [opt("zeta-sync"), opt("share"), opt("sessions")]))).toEqual([
      "/sessions",
      "/share",
      "/zeta-sync",
    ])
  })

  test("nothing typed leaves the list as it was", () => {
    const list = [opt("mode"), opt("models")]
    expect(rankSlashMatches("", list)).toEqual(list)
  })
})

describe("filtered slash selection", () => {
  const rows = [opt("models", ["model"]), opt("mode"), opt("help", ["m"])]
  const filter = (q: string) => rankSlashMatches(q, rows)
  test("an exact /mode is highlighted before /models while /mod keeps everyday order", () => {
    expect(names(filter("/MODE"))[0]).toBe("/mode")
    expect(names(filter("mod"))[0]).toBe("/models")
  })
  test("exact names take priority over exact aliases and aliases beat longer names", () => {
    expect(names(filter("m"))[0]).toBe("/help")
    expect(names(rankSlashMatches("m", [...rows, opt("m")]))[0]).toBe("/m")
  })
  test("arrow and pointer selection survive Enter even when another row is an exact match", () => {
    expect(selectSlash("mod", "mod", filter("mod"), 1, filter)).toBe(rows[1])
    expect(selectSlash("mode", "mode", filter("mode"), 1, filter)).toBe(rows[0])
  })
  test("a live keystroke discards a stale highlight", () => {
    expect(selectSlash("help", "mod", filter("mod"), 1, filter)).toBe(rows[2])
    expect(selectSlash("unknown", "mod", rows, 1, () => [])).toBeUndefined()
  })
})
