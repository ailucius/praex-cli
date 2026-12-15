import { describe, expect, test } from "bun:test"
import { dict as en } from "@/i18n/en"
import { PROJECT_STARTERS } from "./project-starters"

describe("PROJECT_STARTERS", () => {
  test("provides four calm project starters with valid i18n labels and non-empty prefill text", () => {
    expect(PROJECT_STARTERS).toHaveLength(4)
    for (const starter of PROJECT_STARTERS) {
      expect(starter.text.trim().length).toBeGreaterThan(0)
      const label = en[starter.key]
      expect(label).toBeTruthy()
      expect(label + starter.text).not.toMatch(/[\u2013\u2014]/)
    }
  })
})
