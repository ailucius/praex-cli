// Pure helpers for the start screen header (15 Dec design): the wordmark in spaced capitals and
// one status line under it. Kept free of Solid/opentui so they can be unit tested.

import { effortLabel } from "./effort"
import { truncatePath } from "./status-line"

// The gap between the status line's parts: wide enough to read as separate facts without a dot.
export const STATUS_GAP = "   "

// The narrowest folder worth showing; below this the folder is left out rather than cut to noise.
const MIN_DIRECTORY = 8
// The room a folder keeps before the mode's key is dropped to make space for it.
const KEEP_DIRECTORY = 24

// "Praex" -> "P R A E X": the terminal stands in for Marcellus with spaced capitals.
export function spacedCaps(name: string): string {
  return Array.from(name.toUpperCase()).join(" ")
}

// "0.1.100" -> "v0.1.100"; a dev build ("local") keeps its own label.
export function versionLabel(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version
}

export type StatusLine = { model: string; directory: string; mode: string }

// "Velox IV · Free   ~/dev/praex-cli   manual approvals (shift+tab)". When the line does not fit,
// the folder is cut from the left (the project name stays); the mode's key goes once the folder
// would get shorter than 24 cells, and on a very narrow terminal the folder is left out.
export function statusLine(input: {
  model: string
  directory: string
  mode: string
  modeKey?: string
  width: number
}): StatusLine {
  const gap = STATUS_GAP.length
  const length = (mode: string, directory: string) =>
    input.model.length + gap + mode.length + (directory ? gap + directory.length : 0)
  const keyed = input.modeKey ? `${input.mode} (${input.modeKey})` : input.mode
  const kept = input.directory.slice(0, KEEP_DIRECTORY)
  const mode = length(keyed, kept) <= input.width ? keyed : input.mode
  const room = input.width - length(mode, "") - gap
  if (input.directory.length <= room) return { model: input.model, directory: input.directory, mode }
  if (room < MIN_DIRECTORY) return { model: input.model, directory: "", mode }
  return { model: input.model, directory: truncatePath(input.directory, room), mode }
}

// "Velox IV · Free", "Plan · Velox IV · Free", "Claude Sonnet 4 · Anthropic · effort high": the model as the
// status line names it. The default agent and the default effort are not said.
export function modelLabel(input: {
  model: string
  provider?: string
  agent?: string
  effort?: string
  signedOut?: boolean
}): string {
  const agent = input.agent && input.agent !== "build" ? input.agent.charAt(0).toUpperCase() + input.agent.slice(1) : ""
  return [
    agent,
    input.model,
    input.provider ?? "",
    input.signedOut ? "not signed in" : "",
    effortLabel(input.effort) ? `effort ${effortLabel(input.effort)}` : "",
  ]
    .filter(Boolean)
    .join(" · ")
}
