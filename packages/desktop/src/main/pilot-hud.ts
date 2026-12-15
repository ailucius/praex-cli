import { spawn } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve } from "node:path"

export const PILOT_WIDTH = 680
export const PILOT_MIN_HEIGHT = 96
export const PILOT_DEFAULT_HEIGHT = 132
export const PILOT_MAX_HEIGHT = 600
export const PILOT_TOP_MARGIN_RATIO = 0.14
export const PILOT_MAX_CLIPBOARD_CHARS = 4000
export const PILOT_MAX_WINDOWS = 8

export type WorkArea = {
  x: number
  y: number
  width: number
  height: number
}

export type PilotBounds = {
  x: number
  y: number
  width: number
  height: number
}

export type PilotScreenCapture = {
  dataUrl: string
  width: number
  height: number
  displayName: string
}

export type PilotWindowCapture = {
  id: string
  name: string
  thumbnailDataUrl: string
}

export type PilotClipboardImage = {
  dataUrl: string
  width: number
  height: number
}

export type PilotContextSnapshot = {
  screen: PilotScreenCapture | null
  windows: PilotWindowCapture[]
  clipboardText: string | null
  clipboardImage: PilotClipboardImage | null
  capturedAt: number
}

export type PilotMiniScope = "read-only" | "workspace" | "full"

export type PilotSaveSkillInput = {
  name: string
  description?: string
  prompt: string
  overwrite?: boolean
  mini?: boolean
  schedule?: string
  folder?: string
  scope?: PilotMiniScope
  model?: string
}

export type PilotSaveSkillResult =
  | { ok: true; slug: string; path: string }
  | { ok: false; exists?: boolean; slug?: string; path?: string; error: string }

export type PilotSaveScheduleInput = {
  prompt: string
  at: string
  directory: string
  name?: string
  model?: string
}

export type PilotSaveScheduleResult = {
  ok: boolean
  message: string
  command: string
}

/** Clamps Pilot HUD height to a safe, readable vertical range. */
export function clampPilotHeight(height: number): number {
  if (!Number.isFinite(height)) return PILOT_DEFAULT_HEIGHT
  return Math.round(Math.min(Math.max(height, PILOT_MIN_HEIGHT), PILOT_MAX_HEIGHT))
}

/**
 * Computes centered floating HUD bounds near the upper fifth of the active display's workArea,
 * safely clamped inside small screens so the bar is never clipped off-screen.
 */
export function computePilotBounds(workArea: WorkArea, requestedHeight = PILOT_DEFAULT_HEIGHT): PilotBounds {
  const safeAreaWidth = Math.max(320, Math.round(workArea.width))
  const safeAreaHeight = Math.max(PILOT_MIN_HEIGHT + 16, Math.round(workArea.height))
  const width = Math.min(PILOT_WIDTH, Math.max(320, safeAreaWidth - 24))
  const maxAllowedHeight = Math.max(PILOT_MIN_HEIGHT, Math.min(PILOT_MAX_HEIGHT, safeAreaHeight - 32))
  const height = Math.min(clampPilotHeight(requestedHeight), maxAllowedHeight)
  const x = Math.round(workArea.x + (safeAreaWidth - width) / 2)
  const preferredY = Math.round(workArea.y + Math.min(120, safeAreaHeight * PILOT_TOP_MARGIN_RATIO))
  const maxY = Math.round(workArea.y + safeAreaHeight - height - 16)
  const y = Math.max(workArea.y + 12, Math.min(preferredY, maxY))
  return { x, y, width, height }
}

/**
 * Converts a user-supplied name into a strict lowercase skill slug ([a-z0-9-], max 48 chars).
 * Returns an empty string if no valid characters remain.
 */
export function slugifySkillName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "")
}

/** Returns Praex's user-global skills root (~/.config/praex/skills or $XDG_CONFIG_HOME/praex/skills). */
export function resolvePraexSkillsRoot(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  const base = xdg && isAbsolute(xdg) ? xdg : join(home, ".config")
  return resolve(base, "praex", "skills")
}

function sanitizeYamlScalar(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 240)
}

/**
 * Saves a Pilot run prompt as a reusable SKILL.md under ~/.config/praex/skills/<slug>/SKILL.md.
 * Refuses path traversal and refuses silently overwriting an existing skill unless overwrite=true.
 */
export function savePilotSkill(
  input: PilotSaveSkillInput,
  deps?: {
    skillsRoot?: string
    env?: Record<string, string | undefined>
    home?: string
  },
): PilotSaveSkillResult {
  const slug = slugifySkillName(input.name)
  if (!slug) {
    return { ok: false, error: "Give the skill a short name using letters or numbers." }
  }
  const prompt = input.prompt.trim()
  if (!prompt) {
    return { ok: false, error: "Cannot save an empty prompt as a skill." }
  }

  const root = resolve(deps?.skillsRoot ?? resolvePraexSkillsRoot(deps?.env, deps?.home))
  const skillDir = resolve(root, slug)
  const rel = relative(root, skillDir)
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) {
    return { ok: false, error: "Skill name resolved outside the skills directory." }
  }

  const target = join(skillDir, "SKILL.md")
  if (existsSync(target) && !input.overwrite) {
    return {
      ok: false,
      exists: true,
      slug,
      path: target,
      error: `Skill "${slug}" already exists. Pick another name or confirm overwrite.`,
    }
  }

  const description = sanitizeYamlScalar(input.description?.trim() || `Saved from Praex Pilot: ${slug}`)
  const yamlDescription = JSON.stringify(description)
  const frontmatterLines = [`---`, `name: ${slug}`, `description: ${yamlDescription}`]
  if (input.mini) frontmatterLines.push(`mini: true`)
  const schedule = input.schedule?.trim()
  if (schedule) frontmatterLines.push(`schedule: ${JSON.stringify(sanitizeYamlScalar(schedule))}`)
  const folder = input.folder?.trim()
  if (folder) frontmatterLines.push(`folder: ${JSON.stringify(sanitizeYamlScalar(folder))}`)
  if (input.scope === "read-only" || input.scope === "workspace" || input.scope === "full") {
    frontmatterLines.push(`scope: ${input.scope}`)
  }
  const model = input.model?.trim()
  if (model) frontmatterLines.push(`model: ${JSON.stringify(sanitizeYamlScalar(model))}`)
  frontmatterLines.push(`---`)
  const body = `${frontmatterLines.join("\n")}\n\n${prompt}\n`

  try {
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(target, body, "utf8")
    return { ok: true, slug, path: target }
  } catch (error) {
    return {
      ok: false,
      slug,
      path: target,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export function formatScheduleCommand(input: PilotSaveScheduleInput): string {
  const quote = (value: string) => JSON.stringify(value)
  const parts = ["praex", "schedule", "add", quote(input.prompt.trim()), "--at", quote(input.at.trim())]
  if (input.name?.trim()) parts.push("--name", quote(slugifySkillName(input.name)))
  if (input.model?.trim()) parts.push("--model", quote(input.model.trim()))
  return parts.join(" ")
}

const VALID_AT_RE = /^[a-z0-9:,\s-]+$/i

/**
 * Delegates schedule creation to the installed `praex schedule add` binary with array args
 * (never a shell string) so real OS timers (systemd/launchd/schtasks) are installed safely.
 */
export async function savePilotSchedule(
  input: PilotSaveScheduleInput,
  deps?: {
    run?: (bin: string, args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>
    bin?: string
  },
): Promise<PilotSaveScheduleResult> {
  const prompt = input.prompt.trim()
  const at = input.at.trim()
  const directory = input.directory.trim()
  const command = formatScheduleCommand(input)

  if (!prompt) return { ok: false, message: "Give a prompt to schedule.", command }
  if (!at || !VALID_AT_RE.test(at)) {
    return { ok: false, message: 'Use a plain schedule like "weekdays 09:00", "daily 09:00", or "every 6h".', command }
  }
  if (/^\/ship(\s|$)/.test(prompt)) {
    return { ok: false, message: "Scheduled runs stay local, so /ship cannot be scheduled.", command }
  }
  if (!directory || !isAbsolute(directory)) {
    return { ok: false, message: "Pick a local project folder before scheduling.", command }
  }

  const args = ["schedule", "add", prompt, "--at", at]
  const slug = input.name ? slugifySkillName(input.name) : ""
  if (slug) args.push("--name", slug)
  const model = input.model?.trim()
  if (model) args.push("--model", model)

  const runner =
    deps?.run ??
    ((bin: string, cmdArgs: string[], cwd: string) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun) => {
        let stdout = ""
        let stderr = ""
        const child = spawn(bin, cmdArgs, { cwd, stdio: ["ignore", "pipe", "pipe"] })
        const timer = setTimeout(() => {
          child.kill()
          resolveRun({ code: 124, stdout, stderr: "Timed out while creating schedule." })
        }, 10_000)
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8")
        })
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8")
        })
        child.once("error", (err) => {
          clearTimeout(timer)
          resolveRun({ code: 127, stdout, stderr: err.message })
        })
        child.once("close", (code) => {
          clearTimeout(timer)
          resolveRun({ code: code ?? 1, stdout, stderr })
        })
      }))

  const bin = deps?.bin ?? "praex"
  const result = await runner(bin, args, directory)
  if (result.code === 0) {
    const firstLine = result.stdout.trim().split(/\r?\n/)[0] || "Schedule created."
    return { ok: true, message: firstLine, command }
  }
  if (result.code === 127 || /ENOENT/i.test(result.stderr)) {
    return {
      ok: false,
      message: "Install the Praex CLI on PATH to create OS schedules from Pilot, or run the command below in a terminal.",
      command,
    }
  }
  const detail = result.stderr.trim() || result.stdout.trim() || "Could not create schedule."
  return { ok: false, message: detail.split(/\r?\n/)[0], command }
}

/**
 * Normalizes captured desktop windows and clipboard text into a bounded, explicit snapshot.
 * Excludes Praex's own windows so users attach the app they were actually looking at.
 */
export function normalizePilotContextCapture(input: {
  screen: PilotScreenCapture | null
  windows: Array<{ id: string; name: string; thumbnailDataUrl: string }>
  clipboardText?: string | null
  clipboardImage?: PilotClipboardImage | null
  now?: number
}): PilotContextSnapshot {
  const seenNames = new Set<string>()
  const windows: PilotWindowCapture[] = []
  for (const win of input.windows) {
    const name = win.name.trim()
    if (!name) continue
    if (/^praex(\s+(dev|beta|pilot))?$/i.test(name)) continue
    if (!win.thumbnailDataUrl) continue
    const key = `${win.id}:${name}`
    if (seenNames.has(key)) continue
    seenNames.add(key)
    windows.push({ id: win.id, name: name.slice(0, 80), thumbnailDataUrl: win.thumbnailDataUrl })
    if (windows.length >= PILOT_MAX_WINDOWS) break
  }

  const rawText = input.clipboardText?.trim() ?? ""
  const clipboardText = rawText ? rawText.slice(0, PILOT_MAX_CLIPBOARD_CHARS) : null

  return {
    screen: input.screen,
    windows,
    clipboardText,
    clipboardImage: input.clipboardImage ?? null,
    capturedAt: input.now ?? Date.now(),
  }
}

export function shouldUsePilotForQuickLauncher(env: Record<string, string | undefined> = process.env): boolean {
  return env.PRAEX_PILOT_DISABLED !== "1"
}

/** Matches @opencode-ai/core base64Encode URL-safe encoding for main workspace session routing. */
export function encodePilotSessionHref(directory?: string, sessionID?: string): string | undefined {
  const dir = directory?.trim()
  if (!dir) return undefined
  const encodedDir = Buffer.from(dir, "utf8").toString("base64url")
  const sid = sessionID?.trim()
  if (sid) return `/${encodedDir}/session/${encodeURIComponent(sid)}`
  return `/${encodedDir}/session`
}
