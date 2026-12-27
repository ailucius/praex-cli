import { describe, expect, test } from "bun:test"
import { buildPermissionOptions } from "../../src/routes/session/permission"

describe("buildPermissionOptions", () => {
  test("omits Allow always option when guarded even if always patterns exist", () => {
    const opts = buildPermissionOptions({ permission: "bash", always: ["rm -rf *"] }, true)
    expect(opts).toEqual({
      once: "1 Allow once",
      reject: "2 Reject / tell Praex",
    })
    expect("always" in opts).toBe(false)
  })

  test("omits Allow always option for guarded config file edits", () => {
    const opts = buildPermissionOptions({ permission: "edit", always: ["*"] }, true)
    expect(Object.keys(opts)).toEqual(["once", "reject"])
    expect(opts.reject).toBe("2 Reject / tell Praex")
  })

  test("includes Allow always option when unguarded and patterns exist", () => {
    const opts = buildPermissionOptions({ permission: "bash", always: ["git status"] }, false)
    expect(opts).toEqual({
      once: "1 Allow once",
      always: '2 Allow "git status" (project)',
      reject: "3 Reject / tell Praex",
    })
  })

  test("omits Allow always option when always list is empty", () => {
    const opts = buildPermissionOptions({ permission: "webfetch", always: [] }, false)
    expect(opts).toEqual({
      once: "1 Allow once",
      reject: "2 Reject / tell Praex",
    })
  })

  test("an app on the desktop can be allowed until restart, although the prompt is guarded", () => {
    expect(buildPermissionOptions({ permission: "desktop_act", always: ["kwrite"] }, true)).toEqual({
      once: "1 Allow once",
      always: '2 Allow "kwrite" (until restart)',
      reject: "3 Reject / tell Praex",
    })
    expect(buildPermissionOptions({ permission: "desktop", always: ["windows"] }, true).always).toBe(
      "2 Allow reading windows (until restart)",
    )
    expect(buildPermissionOptions({ permission: "desktop_act", always: [] }, true).always).toBeUndefined()
  })
})
