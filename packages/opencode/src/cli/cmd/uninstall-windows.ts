// Windows parts of `praex uninstall`: the user PATH entry that packaging/windows/install.ps1 adds
// (HKCU\Environment, value Path) and the PowerShell lines printed at the end. The string logic is
// pure so it is tested on every OS; the registry work runs in one powershell.exe child.
import { Process } from "@/util/process"

const REG_VALUE = "Path"

function lookup(env: Record<string, string | undefined>, name: string) {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : env[key]
}

/** Expands %NAME% the way Windows does: unknown names stay as written, names match case-insensitively. */
export function expandWindowsVars(value: string, env: Record<string, string | undefined> = process.env) {
  return value.replace(/%([^%;]+)%/g, (whole, name: string) => lookup(env, name) ?? whole)
}

function normalize(p: string) {
  return p.trim().replace(/[\\/]+$/, "").toLowerCase()
}

/** True when one PATH entry (as stored, maybe with %VARS%) names the folder: case-insensitive, trailing backslash ignored. */
export function pathEntryMatches(entry: string, dir: string, env: Record<string, string | undefined> = process.env) {
  if (!entry.trim()) return false
  const want = normalize(dir)
  if (!want) return false
  return normalize(entry) === want || normalize(expandWindowsVars(entry, env)) === want
}

/** True when the raw (unexpanded) user PATH value has an entry for the folder. */
export function userPathHasEntry(raw: string, dir: string, env: Record<string, string | undefined> = process.env) {
  return raw.split(";").some((entry) => pathEntryMatches(entry, dir, env))
}

/** The raw user PATH value without the folder's entries; every other entry keeps its order and its unexpanded form. */
export function removeUserPathEntry(raw: string, dir: string, env: Record<string, string | undefined> = process.env) {
  return raw
    .split(";")
    .filter((entry) => !pathEntryMatches(entry, dir, env))
    .join(";")
}

/** The folder install.ps1 uses when PRAEX_INSTALL_DIR is not set. */
export function defaultBinDir(env: Record<string, string | undefined> = process.env) {
  const base = lookup(env, "LOCALAPPDATA")
  return base ? `${base.replace(/[\\/]+$/, "")}\\Praex\\bin` : undefined
}

export function isDefaultBinDir(dir: string, env: Record<string, string | undefined> = process.env) {
  const def = defaultBinDir(env)
  return def !== undefined && normalize(dir) === normalize(def)
}

/** The PowerShell lines shown after uninstall: a running exe cannot delete itself, so the user runs them. */
export function windowsFinishCommands(exe: string, dir: string, env: Record<string, string | undefined> = process.env) {
  const lines = [`Remove-Item -LiteralPath "${exe}"`]
  if (isDefaultBinDir(dir, env)) lines.push(`Remove-Item -LiteralPath "${dir}"`)
  return lines
}

// Reads the raw (unexpanded) value in a powershell.exe child and writes it as UTF-8 without a BOM:
// reg.exe prints in the console's OEM code page, which mangles a non-ASCII profile folder.
export const READ_PATH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$name = [string]$env:PRAEX_UNINSTALL_VALUE; if (-not $name) { $name = 'Path' }",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
  "try { [Console]::Out.Write([string]$key.GetValue($name, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)) } finally { $key.Close() }",
].join("\n")

/** The user PATH, raw. undefined when it cannot be read. */
export async function readUserPathRaw(valueName: string = REG_VALUE) {
  const out = await Process.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", READ_PATH_SCRIPT], {
    nothrow: true,
    env: { PRAEX_UNINSTALL_VALUE: valueName },
  })
  if (out.code !== 0) return undefined
  return out.stdout.toString("utf8").replace(/^\uFEFF/, "")
}

// Mirrors Add-UserPath in packaging/windows/install.ps1: raw read, ExpandString write, then the
// set-and-clear of a throwaway user variable, which makes .NET broadcast WM_SETTINGCHANGE. The
// folder comes in through PRAEX_UNINSTALL_DIR, never through this text. Single quotes only.
export const REMOVE_PATH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$want = ([string]$env:PRAEX_UNINSTALL_DIR).Trim().TrimEnd('\\')",
  "if (-not $want) { throw 'PRAEX_UNINSTALL_DIR is not set' }",
  "$removed = $false",
  "$name = [string]$env:PRAEX_UNINSTALL_VALUE; if (-not $name) { $name = 'Path' }",
  "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
  "try {",
  "$raw = [string]$key.GetValue($name, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
  "$kept = @()",
  "foreach ($entry in ($raw -split ';')) {",
  "$t = $entry.Trim()",
  "if ($t -and ([Environment]::ExpandEnvironmentVariables($t).TrimEnd('\\') -ieq $want -or $t.TrimEnd('\\') -ieq $want)) { $removed = $true; continue }",
  "$kept += $entry",
  "}",
  "if ($removed) { $key.SetValue($name, ($kept -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString) }",
  "} finally { $key.Close() }",
  "if ($removed) {",
  "[Environment]::SetEnvironmentVariable('PRAEX_UNINSTALL_REFRESH', '1', 'User')",
  "[Environment]::SetEnvironmentVariable('PRAEX_UNINSTALL_REFRESH', [NullString]::Value, 'User')",
  "}",
].join("\n")

/** Removes the folder from the user PATH with one powershell.exe child. Throws with the child's message on failure. */
export async function removeFromUserPath(dir: string, valueName: string = REG_VALUE) {
  const out = await Process.run(
    ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", REMOVE_PATH_SCRIPT],
    { nothrow: true, env: { PRAEX_UNINSTALL_DIR: dir, PRAEX_UNINSTALL_VALUE: valueName } },
  )
  if (out.code === 0) return
  const text = `${out.stderr.toString("utf8")}\n${out.stdout.toString("utf8")}`.trim()
  throw new Error(text || `powershell.exe exited with code ${out.code}`)
}
