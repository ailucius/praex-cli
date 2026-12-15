import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import {
  resolvePraexSkillsRoot,
  savePilotSchedule,
  savePilotSkill,
  type PilotMiniScope,
  type PilotSaveScheduleResult,
  type PilotSaveSkillResult,
} from "./pilot-hud"

export type PilotHomeThread = {
  sessionID: string
  directory: string
  updatedAt: number
}

export type PilotProactivePreset = {
  id: string
  name: string
  description: string
  at: string
  scope: PilotMiniScope
  prompt: string
}

export type PilotBriefRun = {
  name: string
  started: number
  ended: number
  result: "ok" | "no-changes" | "failed" | "timeout" | "skipped"
  sessionID: string | null
  branch: string | null
  filesChanged: number
  summary: string
}

export type PilotActiveSchedule = {
  name: string
  at: string
  dir: string
  prompt: string
}

export type PilotLocalMini = {
  slug: string
  name: string
  description: string
  prompt: string
  path: string
  mini: boolean
  schedule?: string
  folder?: string
  scope: PilotMiniScope
  model?: string
}

export type PilotMemorySummary = {
  dir: string
  count: number
  titles: string[]
}

export type PilotContinuitySnapshot = {
  homeThread: PilotHomeThread | null
  recentRuns: PilotBriefRun[]
  schedules: PilotActiveSchedule[]
  minis: PilotLocalMini[]
  memory: PilotMemorySummary
  presets: PilotProactivePreset[]
}

export type PilotSaveMiniInput = {
  name: string
  description?: string
  prompt: string
  scope?: PilotMiniScope
  schedule?: string
  folder?: string
  model?: string
  overwrite?: boolean
}

export type PilotSaveMiniResult = {
  skill: PilotSaveSkillResult
  schedule?: PilotSaveScheduleResult
}

/**
 * Built-in local-first proactive presets (run via real OS timers through `praex schedule`,
 * zero cloud surveillance, strictly read-only by default).
 */
export const PROACTIVE_WATCHER_PRESETS: readonly PilotProactivePreset[] = [
  {
    id: "morning-brief",
    name: "Morning Brief",
    description: "Summarize git changes, open PRs/CI, and connected MCP items every weekday morning.",
    at: "weekdays 08:30",
    scope: "read-only",
    prompt:
      "Prepare a concise Morning Brief for this workspace: inspect git status, commits from the last 24 hours, open pull requests or failing CI checks if gh is available, and any connected MCP inbox or calendar items. List top priorities, blockers, and concrete next actions. Stay strictly read-only and do not modify files or push anything.",
  },
  {
    id: "ci-pr-watcher",
    name: "CI & PR Watcher",
    description: "Check open pull requests and failing checks every 4 hours and list the smallest fix.",
    at: "every 4h",
    scope: "read-only",
    prompt:
      "Inspect open pull requests and recent CI workflow runs for this repository using git and gh if available. Report failing checks, merge conflicts, or unanswered review comments with the smallest concrete fix for each. Stay strictly read-only.",
  },
  {
    id: "repo-health",
    name: "Repo Health",
    description: "Run read-only test and typecheck verification on weekday mornings and flag concrete regressions.",
    at: "weekdays 09:00",
    scope: "read-only",
    prompt:
      "Inspect this repository's health: check git status and recent commits, run the project's test and typecheck commands if fast and safe, and report only concrete failures with exact file paths and line numbers. Do not edit files.",
  },
]

export function parseStoredHomeThread(raw: unknown): PilotHomeThread | null {
  if (!raw) return null
  let value: unknown = raw
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (typeof value !== "object" || value === null) return null
  const rec = value as Record<string, unknown>
  const sessionID = typeof rec.sessionID === "string" ? rec.sessionID.trim() : ""
  const directory = typeof rec.directory === "string" ? rec.directory.trim() : ""
  const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now()
  if (!sessionID || !directory) return null
  return { sessionID, directory, updatedAt }
}

export function resolvePraexConfigRoot(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  const base = xdg && isAbsolute(xdg) ? xdg : join(home, ".config")
  return resolve(base, "praex")
}

export function resolvePraexDataRoot(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const xdg = env.XDG_DATA_HOME?.trim()
  const base = xdg && isAbsolute(xdg) ? xdg : join(home, ".local", "share")
  return resolve(base, "praex")
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === "string") return parsed
    } catch {}
    return trimmed.slice(1, -1)
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** Lightweight, zero-dependency parser for SKILL.md frontmatter + prompt body. */
export function parseSkillMarkdown(raw: string): { meta: Record<string, string>; body: string } | null {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return null
  const front = match[1] ?? ""
  const body = (match[2] ?? "").trim()
  const meta: Record<string, string> = {}
  for (const line of front.split(/\r?\n/)) {
    const idx = line.indexOf(":")
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const value = unquoteYaml(line.slice(idx + 1))
    if (key) meta[key] = value
  }
  return { meta, body }
}

function parseMiniScope(raw: string | undefined): PilotMiniScope {
  if (raw === "read-only" || raw === "workspace" || raw === "full") return raw
  return "workspace"
}

export function readLocalMinis(skillsRoot: string): PilotLocalMini[] {
  if (!existsSync(skillsRoot)) return []
  const items: PilotLocalMini[] = []
  let entries: string[] = []
  try {
    entries = readdirSync(skillsRoot)
  } catch {
    return []
  }

  for (const slug of entries.sort()) {
    if (!slug || slug.startsWith(".")) continue
    const skillPath = join(skillsRoot, slug, "SKILL.md")
    if (!existsSync(skillPath)) continue
    let raw = ""
    try {
      raw = readFileSync(skillPath, "utf8")
    } catch {
      continue
    }
    const parsed = parseSkillMarkdown(raw)
    if (!parsed || !parsed.body) continue
    const name = parsed.meta.name?.trim() || slug
    const description = parsed.meta.description?.trim() || `Local skill: ${name}`
    const mini = parsed.meta.mini === "true" || Boolean(parsed.meta.schedule) || Boolean(parsed.meta.scope)
    items.push({
      slug,
      name,
      description,
      prompt: parsed.body,
      path: skillPath,
      mini,
      ...(parsed.meta.schedule ? { schedule: parsed.meta.schedule } : {}),
      ...(parsed.meta.folder ? { folder: parsed.meta.folder } : {}),
      ...(parsed.meta.model ? { model: parsed.meta.model } : {}),
      scope: parseMiniScope(parsed.meta.scope),
    })
  }

  // Sort explicit Minis first, then alphabetically by name.
  return items.sort((a, b) => Number(b.mini) - Number(a.mini) || a.name.localeCompare(b.name))
}

export function readRecentBriefRuns(runsFile: string, limit = 6): PilotBriefRun[] {
  if (!existsSync(runsFile)) return []
  let raw = ""
  try {
    raw = readFileSync(runsFile, "utf8")
  } catch {
    return []
  }

  const runs: PilotBriefRun[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const rec = JSON.parse(trimmed) as Record<string, unknown>
      const name = typeof rec.name === "string" ? rec.name : ""
      if (!name) continue
      const resultRaw = typeof rec.result === "string" ? rec.result : "ok"
      const result: PilotBriefRun["result"] =
        resultRaw === "ok" ||
        resultRaw === "no-changes" ||
        resultRaw === "failed" ||
        resultRaw === "timeout" ||
        resultRaw === "skipped"
          ? resultRaw
          : "ok"
      runs.push({
        name,
        started: typeof rec.started === "number" ? rec.started : 0,
        ended: typeof rec.ended === "number" ? rec.ended : 0,
        result,
        sessionID: typeof rec.sessionID === "string" ? rec.sessionID : null,
        branch: typeof rec.branch === "string" ? rec.branch : null,
        filesChanged: typeof rec.filesChanged === "number" ? rec.filesChanged : 0,
        summary: typeof rec.summary === "string" ? rec.summary.trim().slice(0, 280) : "",
      })
    } catch {
      // Skip torn or invalid JSONL lines safely.
    }
  }
  return runs.sort((a, b) => b.started - a.started).slice(0, limit)
}

export function readActiveSchedules(schedulesFile: string): PilotActiveSchedule[] {
  if (!existsSync(schedulesFile)) return []
  try {
    const parsed = JSON.parse(readFileSync(schedulesFile, "utf8")) as { schedules?: unknown }
    if (!Array.isArray(parsed?.schedules)) return []
    const out: PilotActiveSchedule[] = []
    for (const item of parsed.schedules) {
      if (typeof item !== "object" || item === null) continue
      const rec = item as Record<string, unknown>
      if (typeof rec.name !== "string" || typeof rec.at !== "string" || typeof rec.dir !== "string") continue
      out.push({
        name: rec.name,
        at: rec.at,
        dir: rec.dir,
        prompt: typeof rec.prompt === "string" ? rec.prompt : "",
      })
    }
    return out
  } catch {
    return []
  }
}

export function readMemorySummary(memoryDir: string): PilotMemorySummary {
  const indexPath = join(memoryDir, "MEMORY.md")
  if (!existsSync(indexPath)) return { dir: memoryDir, count: 0, titles: [] }
  try {
    const raw = readFileSync(indexPath, "utf8")
    const titles: string[] = []
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*-\s*\[([^\]]+)\]\([^)]+\.md\)/)
      if (m?.[1]) titles.push(m[1].trim())
    }
    return { dir: memoryDir, count: titles.length, titles: titles.slice(0, 12) }
  } catch {
    return { dir: memoryDir, count: 0, titles: [] }
  }
}

export function readPilotContinuitySnapshot(opts?: {
  homeThread?: PilotHomeThread | null
  env?: Record<string, string | undefined>
  home?: string
  configRoot?: string
  dataRoot?: string
  skillsRoot?: string
}): PilotContinuitySnapshot {
  const configRoot = opts?.configRoot ?? resolvePraexConfigRoot(opts?.env, opts?.home)
  const dataRoot = opts?.dataRoot ?? resolvePraexDataRoot(opts?.env, opts?.home)
  const skillsRoot = opts?.skillsRoot ?? resolvePraexSkillsRoot(opts?.env, opts?.home)

  return {
    homeThread: opts?.homeThread ?? null,
    recentRuns: readRecentBriefRuns(join(dataRoot, "schedule", "runs.jsonl")),
    schedules: readActiveSchedules(join(configRoot, "schedules.json")),
    minis: readLocalMinis(skillsRoot),
    memory: readMemorySummary(join(dataRoot, "memory")),
    presets: [...PROACTIVE_WATCHER_PRESETS],
  }
}

/**
 * Saves a portable Local Mini (`~/.config/praex/skills/<slug>/SKILL.md`) with explicit scope
 * and optional OS schedule wiring via `praex schedule add`.
 */
export async function savePilotMini(
  input: PilotSaveMiniInput,
  deps?: {
    skillsRoot?: string
    env?: Record<string, string | undefined>
    home?: string
    runSchedule?: (bin: string, args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>
    bin?: string
  },
): Promise<PilotSaveMiniResult> {
  const scope: PilotMiniScope = input.scope ?? "read-only"
  const schedule = input.schedule?.trim() || undefined
  const folder = input.folder?.trim() || undefined
  const model = input.model?.trim() || undefined

  const skill = savePilotSkill(
    {
      name: input.name,
      description: input.description,
      prompt: input.prompt,
      overwrite: input.overwrite,
      mini: true,
      schedule,
      folder,
      scope,
      model,
    },
    { skillsRoot: deps?.skillsRoot, env: deps?.env, home: deps?.home },
  )

  if (!skill.ok || !schedule) {
    return { skill }
  }

  const targetDir = folder && isAbsolute(folder) ? folder : deps?.home ?? homedir()
  const scheduleResult = await savePilotSchedule(
    {
      prompt: input.prompt,
      at: schedule,
      directory: targetDir,
      name: skill.slug,
      model,
    },
    { run: deps?.runSchedule, bin: deps?.bin },
  )
  return { skill, schedule: scheduleResult }
}
