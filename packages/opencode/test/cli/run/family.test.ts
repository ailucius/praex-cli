import { describe, expect, test } from "bun:test"
import { sessionFamily } from "../../../src/cli/cmd/run/family"

const created = (id: string, parentID?: string) => ({ type: "session.created", properties: { sessionID: id, info: { id, parentID } } })

describe("sessionFamily", () => {
  test("holds the root, its subagents and theirs, nothing else", () => {
    const f = sessionFamily("ses_root")
    f.observe(created("ses_sub", "ses_root"))
    f.observe({ type: "session.updated", properties: { sessionID: "ses_subsub", info: { id: "ses_subsub", parentID: "ses_sub" } } })
    f.observe(created("ses_other", "ses_elsewhere"))
    f.observe(created("ses_top"))
    f.observe({ type: "message.part.updated", properties: { part: { sessionID: "ses_x" } } })
    f.observe({ type: "session.created" })
    expect(["ses_root", "ses_sub", "ses_subsub"].every(f.has)).toBe(true)
    expect(["ses_other", "ses_top", "ses_x", "ses_elsewhere"].some(f.has)).toBe(false)
  })
})
