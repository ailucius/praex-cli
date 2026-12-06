import { describe, expect, test } from "bun:test"
import * as errors from "../../src/hands/errors"

const { HandsError, message } = errors

describe("hands errors", () => {
  test("an action that ran, after which the tab moved to another site, says so in one plain text", () => {
    expect((errors as Record<string, unknown>).MOVED_AFTER).toBe("The tab then moved to another site. List the tabs again.")
  })

  test("a page request for a tab that moved to another site is refused with one plain text", () => {
    expect(message("site_changed")).toBe("The tab moved to another site. List the tabs again.")
    expect(new HandsError("site_changed").message).toBe("The tab moved to another site. List the tabs again.")
  })
})
