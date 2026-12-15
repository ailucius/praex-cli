import { describe, expect, test } from "bun:test"
import { rankSlashMatches } from "../../src/component/prompt/slash-rank"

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
