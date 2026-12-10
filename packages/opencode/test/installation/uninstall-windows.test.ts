import { afterAll, describe, expect, test } from "bun:test"
import {
  defaultBinDir,
  expandWindowsVars,
  isDefaultBinDir,
  parseRegQueryPath,
  pathEntryMatches,
  readUserPathRaw,
  removeFromUserPath,
  removeUserPathEntry,
  userPathHasEntry,
  windowsFinishCommands,
} from "../../src/cli/cmd/uninstall-windows"
import { Process } from "../../src/util/process"

const env = { LOCALAPPDATA: "C:\\Users\\Ana\\AppData\\Local" }
const dir = "C:\\Users\\Ana\\AppData\\Local\\Praex\\bin"

describe("user PATH entry matching", () => {
  test("expands %VARS% case-insensitively and leaves unknown ones", () => {
    expect(expandWindowsVars("%localappdata%\\Praex\\bin", env)).toBe(dir)
    expect(expandWindowsVars("%NOPE%\\x", env)).toBe("%NOPE%\\x")
  })

  test("matches case-insensitively, ignoring a trailing backslash", () => {
    expect(pathEntryMatches("c:\\users\\ana\\appdata\\local\\praex\\BIN\\", dir, env)).toBe(true)
    expect(pathEntryMatches(" " + dir + " ", dir, env)).toBe(true)
    expect(pathEntryMatches("C:\\Users\\Ana\\AppData\\Local\\Praex\\bin2", dir, env)).toBe(false)
    expect(pathEntryMatches("C:\\Users\\Ana\\AppData\\Local\\Praex", dir, env)).toBe(false)
    expect(pathEntryMatches("", dir, env)).toBe(false)
  })

  test("matches the unexpanded %LOCALAPPDATA% form", () => {
    expect(pathEntryMatches("%LOCALAPPDATA%\\Praex\\bin", dir, env)).toBe(true)
    expect(pathEntryMatches("%LOCALAPPDATA%\\Praex\\bin\\", dir, env)).toBe(true)
    expect(pathEntryMatches("%LOCALAPPDATA%\\Other\\bin", dir, env)).toBe(false)
  })

  test("userPathHasEntry reads a whole value", () => {
    expect(userPathHasEntry("C:\\Tools;%LOCALAPPDATA%\\Praex\\bin;C:\\Go", dir, env)).toBe(true)
    expect(userPathHasEntry("C:\\Tools;C:\\Go", dir, env)).toBe(false)
    expect(userPathHasEntry("", dir, env)).toBe(false)
  })
})

describe("user PATH entry removal", () => {
  test("removes only that entry and keeps the others as they were", () => {
    const raw = "%USERPROFILE%\\bin;%LOCALAPPDATA%\\Praex\\bin;C:\\Go\\bin;"
    expect(removeUserPathEntry(raw, dir, env)).toBe("%USERPROFILE%\\bin;C:\\Go\\bin;")
  })

  test("removes every copy, in any form", () => {
    const raw = `${dir};C:\\A;${dir.toLowerCase()}\;%LOCALAPPDATA%\\Praex\\bin`
    expect(removeUserPathEntry(raw, dir, env)).toBe("C:\\A")
  })

  test("leaves a value without the entry unchanged", () => {
    const raw = "C:\\A;;%SystemRoot%\\system32;"
    expect(removeUserPathEntry(raw, dir, env)).toBe(raw)
  })
})

describe("printed commands", () => {
  const exe = `${dir}\\praex.exe`
  test("default folder: remove the exe and the folder", () => {
    expect(defaultBinDir(env)).toBe(dir)
    expect(isDefaultBinDir(dir.toUpperCase() + "\\", env)).toBe(true)
    expect(windowsFinishCommands(exe, dir, env)).toEqual([
      `Remove-Item -LiteralPath "${exe}"`,
      `Remove-Item -LiteralPath "${dir}"`,
    ])
  })

  test("custom folder: the exe only", () => {
    const custom = "D:\\tools\\praex"
    expect(isDefaultBinDir(custom, env)).toBe(false)
    expect(windowsFinishCommands(`${custom}\\praex.exe`, custom, env)).toEqual([
      `Remove-Item -LiteralPath "${custom}\\praex.exe"`,
    ])
  })

  test("no LOCALAPPDATA: never the folder", () => {
    expect(windowsFinishCommands(exe, dir, {})).toEqual([`Remove-Item -LiteralPath "${exe}"`])
  })
})

describe("reg query output", () => {
  test("reads the raw value, also with spaces and an empty one", () => {
    const out = "\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    C:\\a b;%LOCALAPPDATA%\\Praex\\bin\r\n\r\n"
    expect(parseRegQueryPath(out)).toBe("C:\\a b;%LOCALAPPDATA%\\Praex\\bin")
    expect(parseRegQueryPath("    Path    REG_SZ    \r\n")).toBe("")
    expect(parseRegQueryPath("    Other    REG_SZ    x\r\n")).toBeUndefined()
    expect(parseRegQueryPath("    Other    REG_SZ    x\r\n", "other")).toBe("x")
  })
})

// The real registry, on a throwaway user variable (never Path); removed at the end.
const NAME = `PRAEX_UNINSTALL_TEST_${process.pid}`
const winTest = process.platform === "win32" ? test : test.skip

async function psRun(script: string) {
  const out = await Process.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], {
    nothrow: true,
    env: { TEST_NAME: NAME },
  })
  if (out.code !== 0) throw new Error(out.stderr.toString() + out.stdout.toString())
  return out.stdout.toString().trim()
}

afterAll(async () => {
  if (process.platform !== "win32") return
  await Process.run(["reg.exe", "delete", "HKCU\\Environment", "/v", NAME, "/f"], { nothrow: true })
})

describe("registry round trip (Windows)", () => {
  winTest("removes only the Praex entry and writes ExpandString back", async () => {
    const praex = "%LOCALAPPDATA%\\Praex\\bin"
    const before = `%USERPROFILE%\\bin;${praex};C:\\Go\\bin`
    await psRun(
      "$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment');" +
        "try{$k.SetValue($env:TEST_NAME,'" + before + "',[Microsoft.Win32.RegistryValueKind]::ExpandString)}finally{$k.Close()}",
    )
    const localAppData = process.env.LOCALAPPDATA!
    const real = `${localAppData}\\Praex\\bin`

    const raw = await readUserPathRaw(NAME)
    expect(raw).toBe(before)
    expect(userPathHasEntry(raw!, real)).toBe(true)

    await removeFromUserPath(real, NAME)

    const after = await readUserPathRaw(NAME)
    expect(after).toBe("%USERPROFILE%\\bin;C:\\Go\\bin")
    const kind = await psRun(
      "$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment');try{$k.GetValueKind($env:TEST_NAME)}finally{$k.Close()}",
    )
    expect(kind).toBe("ExpandString")

    // a second run finds nothing to remove and leaves the value alone
    await removeFromUserPath(real, NAME)
    expect(await readUserPathRaw(NAME)).toBe(after)
  })

  winTest("reports a failure when the folder is missing", async () => {
    await expect(removeFromUserPath("", NAME)).rejects.toThrow()
  })
})
