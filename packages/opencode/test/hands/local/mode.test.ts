import { afterEach, describe, expect, test } from "bun:test"
import { mode, registerMode, resetMode, setMode } from "../../../src/hands/local/mode"

afterEach(() => resetMode())

describe("registerMode", () => {
  test("the first registration replaces the default", () => {
    resetMode()
    expect(mode()).toEqual({ hands: true, test: false })
    registerMode({ hands: false, test: true })
    expect(mode()).toEqual({ hands: false, test: true })
  })

  test("later registrations only turn things on", () => {
    resetMode()
    registerMode({ hands: false, test: true })
    registerMode({ hands: false, test: false })
    expect(mode()).toEqual({ hands: false, test: true })
    registerMode({ hands: true, test: false })
    expect(mode()).toEqual({ hands: true, test: true })
  })

  test("resetMode goes back to the default and forgets earlier registrations", () => {
    registerMode({ hands: false, test: true })
    resetMode()
    expect(mode()).toEqual({ hands: true, test: false })
    registerMode({ hands: false, test: false })
    expect(mode()).toEqual({ hands: false, test: false })
  })

  test("setMode still replaces the value outright", () => {
    setMode({ hands: false, test: true })
    expect(mode()).toEqual({ hands: false, test: true })
  })
})
