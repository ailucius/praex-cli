import { describe, expect, test } from "bun:test"
import { updaterSettings } from "./updater-settings"

// 15 Dec: an update downloaded on 13 Dec was never installed, because closing the app did not install it and the
// "restart to update" button was never pressed; the app stayed on 0.1.32 while 0.1.57 was out.
describe("desktop updater settings", () => {
  test("a downloaded update installs when the app quits, where it can install in place", () => {
    expect(updaterSettings({ canInstall: true }).autoInstallOnAppQuit).toBe(true)
  })

  test("never where it cannot install in place (an unsigned macOS build gets a download link instead)", () => {
    expect(updaterSettings({ canInstall: false }).autoInstallOnAppQuit).toBe(false)
  })

  test("the rest stays as it was: no automatic download by the library, no older build offered", () => {
    expect(updaterSettings({ canInstall: true })).toMatchObject({
      channel: "latest",
      allowPrerelease: false,
      allowDowngrade: false,
      autoDownload: false,
    })
  })
})
