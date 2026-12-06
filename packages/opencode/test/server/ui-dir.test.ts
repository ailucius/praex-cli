// Stage 2 item 14 part C (6 Dec): the desktop's server reads the web app from the folder the desktop names, so a phone
// on the desktop's Remote Control gets the app from this computer.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { WEB_UI_DIR_ENV, localUIDir, readUIDir, uiSource } from "../../src/server/shared/ui"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const temp = () => {
  const d = mkdtempSync(path.join(tmpdir(), "praex-ui-dir-"))
  dirs.push(d)
  return d
}

describe("localUIDir", () => {
  test("without the variable the source checkout's folder is used", () => {
    expect(localUIDir({}, "/src/app/dist")).toBe("/src/app/dist")
    expect(localUIDir({ [WEB_UI_DIR_ENV]: "" }, "/src/app/dist")).toBe("/src/app/dist")
  })

  test("an absolute folder in the variable wins", () => {
    expect(localUIDir({ [WEB_UI_DIR_ENV]: "/opt/Praex/resources/web-ui" }, "/src/app/dist")).toBe(
      "/opt/Praex/resources/web-ui",
    )
  })

  test("a relative folder is refused (no web app), never resolved against the current folder", () => {
    expect(localUIDir({ [WEB_UI_DIR_ENV]: "web-ui" }, "/src/app/dist")).toBeUndefined()
    expect(localUIDir({ [WEB_UI_DIR_ENV]: "./web-ui" }, "/src/app/dist")).toBeUndefined()
  })
})

describe("uiSource", () => {
  test("a named folder is served even with the embedded bundle turned off (the desktop's Remote Control)", () => {
    expect(uiSource(true, { [WEB_UI_DIR_ENV]: "/opt/Praex/resources/web-ui" })).toBe("folder")
    expect(uiSource(false, { [WEB_UI_DIR_ENV]: "/opt/Praex/resources/web-ui" })).toBe("folder")
  })

  test("without a named folder: the embedded bundle, or nothing when it is turned off", () => {
    expect(uiSource(false, {})).toBe("embedded")
    expect(uiSource(true, {})).toBe("none")
    expect(uiSource(true, { [WEB_UI_DIR_ENV]: "" })).toBe("none")
  })
})

describe("readUIDir", () => {
  test("lists every file by its relative path, leaves source maps out", async () => {
    const d = temp()
    mkdirSync(path.join(d, "assets"))
    writeFileSync(path.join(d, "index.html"), "<!doctype html>")
    writeFileSync(path.join(d, "assets", "app.js"), "1")
    writeFileSync(path.join(d, "assets", "app.js.map"), "{}")
    const map = await readUIDir(d)
    expect(map).toEqual({ "index.html": path.join(d, "index.html"), "assets/app.js": path.join(d, "assets", "app.js") })
  })

  test("a folder without index.html, or a missing folder, gives no web app", async () => {
    const d = temp()
    writeFileSync(path.join(d, "app.js"), "1")
    expect(await readUIDir(d)).toBeNull()
    expect(await readUIDir(path.join(d, "missing"))).toBeNull()
  })
})
