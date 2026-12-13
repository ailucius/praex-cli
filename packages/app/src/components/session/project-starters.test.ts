import { describe, expect, test } from "bun:test"
import { dict as en } from "@/i18n/en"
import { PROJECT_STARTERS, projectStarterHref } from "./project-starters"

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

  test("encodes project starter handoff href with directory and prefill prompt query", () => {
    const href = projectStarterHref("/home/user/my-app", "Run the test suite & fix failures")
    expect(href).toContain("/session?prompt=")
    const query = new URLSearchParams(href.split("?")[1])
    expect(query.get("prompt")).toBe("Run the test suite & fix failures")
  })
})
