import { describe, expect, test } from "bun:test"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { EXTENSION_IDS } from "../../src/hands/install"

const dir = path.resolve(import.meta.dir, "../../../hands-extension")

describe("hands extension identity", () => {
  const pem = fs.readFileSync(path.join(dir, "dev-key.pem.pub"), "utf8")
  const der = crypto.createPublicKey(pem).export({ type: "spki", format: "der" })
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"))

  test("the public key file is a public key only", () => {
    expect(pem).toContain("BEGIN PUBLIC KEY")
    expect(pem).not.toContain("PRIVATE")
  })

  test("the manifest key is the base64 DER of the public key", () => {
    expect(manifest.key).toBe(der.toString("base64"))
  })

  test("the derived extension id is the first allowed id", () => {
    const hex = crypto.createHash("sha256").update(der).digest("hex").slice(0, 32)
    const id = [...hex].map((c) => String.fromCharCode("a".charCodeAt(0) + parseInt(c, 16))).join("")
    expect(id).toBe(EXTENSION_IDS[0])
  })

  test("the manifest asks for exactly the agreed permissions and nothing else", () => {
    // webNavigation tells which tab opened a popup (tabs.onCreated names the active tab instead). Its install
    // warning is the one "tabs" already shows.
    expect([...manifest.permissions].sort()).toEqual([
      "alarms",
      "debugger",
      "nativeMessaging",
      "storage",
      "tabGroups",
      "tabs",
      "webNavigation",
    ])
    expect(manifest.host_permissions).toBeUndefined()
    expect(manifest.content_scripts).toBeUndefined()
    expect(manifest.externally_connectable).toBeUndefined()
  })
})
