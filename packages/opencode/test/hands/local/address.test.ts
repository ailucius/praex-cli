import { expect, test } from "bun:test"
import { isLocalOrigin, isLocalUrl } from "../../../src/hands/local/address"

test.each([
  ["http://localhost:3000/", true],
  ["https://localhost/", true],
  ["http://app.localhost:5173/x", true],
  ["http://127.0.0.1:8080/", true],
  ["http://127.1.2.3/", true],
  ["http://127.1/", true],
  ["http://[::1]:4000/", true],
  ["http://0.0.0.0:3000/", true],
  ["http://localhost.:3000/", true],
  ["http://localhost.evil.com/", false],
  ["http://128.0.0.1/", false],
  ["http://127.0.0.1.evil.com/", false],
  ["file:///tmp/a.html", false],
  ["https://example.com/", false],
  ["not a url", false],
  ["", false],
  ["ws://localhost:3000/", false],
])("isLocalUrl(%s) is %s", (url, local) => expect(isLocalUrl(url)).toBe(local))

test("isLocalOrigin takes an origin", () => {
  expect(isLocalOrigin("http://localhost:3000")).toBe(true)
  expect(isLocalOrigin("https://shop.test")).toBe(false)
})
