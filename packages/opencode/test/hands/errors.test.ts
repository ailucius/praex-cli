import { describe, expect, test } from "bun:test"
import { HandsError, message } from "../../src/hands/errors"

describe("hands errors", () => {
  test("a page request for a tab that moved to another site is refused with one plain text", () => {
    expect(message("site_changed")).toBe("The tab moved to another site. List the tabs again.")
    expect(new HandsError("site_changed").message).toBe("The tab moved to another site. List the tabs again.")
  })
})
