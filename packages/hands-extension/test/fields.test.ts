import { describe, expect, test } from "bun:test"
import { classifyField } from "../src/fields"

describe("classifyField password", () => {
  test("type=password", () => expect(classifyField({ tag: "input", type: "password" })).toBe("password"))
  test.each(["current-password", "new-password", "one-time-code", "section-login current-password"])("autocomplete %s", (autocomplete) =>
    expect(classifyField({ tag: "input", type: "text", autocomplete })).toBe("password"),
  )
  test("near misses", () => {
    expect(classifyField({ tag: "input", type: "text", autocomplete: "email" })).toBeNull()
    expect(classifyField({ tag: "input", type: "text", autocomplete: "username" })).toBeNull()
    expect(classifyField({ tag: "input", type: "text", name: "password_hint_question" })).toBeNull()
  })
})

describe("classifyField card", () => {
  test.each(["cc-number", "cc-csc", "cc-exp"])("autocomplete %s", (autocomplete) =>
    expect(classifyField({ tag: "input", autocomplete })).toBe("card"),
  )
  test.each([
    { name: "card_number" },
    { id: "ccnum" },
    { label: "Card number" },
    { name: "cvc" },
    { id: "CVV" },
    { label: "Security code" },
    { name: "expiry" },
    { label: "Expiration date" },
  ])("name, id or label %j", (extra) => expect(classifyField({ tag: "input", ...extra })).toBe("card"))
  test("near misses", () => {
    expect(classifyField({ tag: "input", name: "cardigan_color" })).toBeNull()
    expect(classifyField({ tag: "input", id: "discount" })).toBeNull()
    expect(classifyField({ tag: "input", label: "Gift card message" })).toBeNull()
    expect(classifyField({ tag: "input", autocomplete: "cc" })).toBeNull()
  })
})

describe("classifyField captcha", () => {
  test.each([
    "https://www.google.com/recaptcha/api2/anchor?k=x",
    "http://www.recaptcha.net:8123/recaptcha/",
    "https://newassets.hcaptcha.com/captcha/v1/abc",
    "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile",
    "https://client-api.arkoselabs.com/fc/gc/",
    "https://api.funcaptcha.com/fc/api/",
  ])("frame %s", (frameUrl) => expect(classifyField({ tag: "iframe", frameUrl })).toBe("captcha"))
  test("near misses", () => {
    expect(classifyField({ tag: "iframe", frameUrl: "https://www.google.com/maps/embed" })).toBeNull()
    expect(classifyField({ tag: "iframe", frameUrl: "https://hcaptcha.com.example.org/x" })).toBeNull()
    expect(classifyField({ tag: "iframe", frameUrl: "https://example.com/recaptcha/" })).toBeNull()
    expect(classifyField({ tag: "iframe", frameUrl: "not a url" })).toBeNull()
    expect(classifyField({ tag: "input", frameUrl: "http://127.0.0.1:1/" })).toBeNull()
  })
})
