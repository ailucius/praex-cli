import { describe, expect, test } from "bun:test"
import { verdict, webOrigin } from "../src/navigation"

const approved = new Set(["https://a.test", "http://127.0.0.1:8080"])

describe("verdict", () => {
  test("an approved origin passes, whatever the path", () => {
    expect(verdict("https://a.test/deep/path?x=1#h", approved)).toEqual({ kind: "pass" })
    expect(verdict("http://127.0.0.1:8080/", approved)).toEqual({ kind: "pass" })
  })

  test("any other web origin is held, and named by its origin", () => {
    expect(verdict("https://b.test/login?next=%2F", approved)).toEqual({ kind: "hold", origin: "https://b.test" })
    // scheme, host and port all count
    expect(verdict("http://a.test/", approved)).toEqual({ kind: "hold", origin: "http://a.test" })
    expect(verdict("https://sub.a.test/", approved)).toEqual({ kind: "hold", origin: "https://sub.a.test" })
    expect(verdict("http://127.0.0.1:8081/", approved)).toEqual({ kind: "hold", origin: "http://127.0.0.1:8081" })
  })

  test("addresses that are not web pages are not held", () => {
    for (const url of ["about:blank", "chrome-error://chromewebdata/", "blob:https://b.test/1", "data:text/html,hi", "", "not a url"])
      expect(verdict(url, approved)).toEqual({ kind: "pass" })
  })
})

describe("webOrigin", () => {
  test("is the origin of an http or https address and nothing else", () => {
    expect(webOrigin("https://a.test:8443/x")).toBe("https://a.test:8443")
    expect(webOrigin("ftp://a.test/")).toBeUndefined()
    expect(webOrigin("nope")).toBeUndefined()
  })
})
