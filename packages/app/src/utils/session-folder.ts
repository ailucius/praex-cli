import { getFilename } from "@opencode-ai/core/util/path"
import type { Prompt } from "@/context/prompt"
import { CHAT_AGENT, isChatDirectory } from "./chat-workspace"
import { pathKey } from "./path-key"

type Folder = { worktree: string; name?: string; sandboxes?: string[] }

// 15 Dec: one kind of session. New sessions start in the user's home folder (the server's path.home) or in a
// project, with the normal agent. The old private chat folder only keeps its existing chats; nothing new is
// made there.

/** True when `directory` is exactly the home folder the server reports. */
export function isHomeDirectory(directory: string | undefined, home: string | undefined) {
  if (!directory || !home) return false
  return pathKey(directory) === pathKey(home)
}

/**
 * The folder Ctrl+N starts a new session in: the folder of the session you are in, or home when you are in
 * home, in an old chat, or in no folder.
 */
export function newSessionFolder(input: { current?: string; home?: string; chat?: string }) {
  if (!input.current || isChatDirectory(input.current, input.chat)) return input.home
  return input.current
}

/**
 * Where the old chat folder's new-session page sends you: home, so a new session is never made in the chat
 * folder. Its existing chats (a session id in the route) stay where they are.
 */
export function chatRedirect(input: { directory: string; sessionID?: string; home?: string; chat?: string }) {
  if (input.sessionID || !input.home) return
  if (!isChatDirectory(input.directory, input.chat)) return
  return input.home
}

/**
 * The agents offered in a folder. An old chat keeps its one chat agent; home and projects get the visible
 * primary agents in the server's order (the user's default_agent, else build, first).
 */
export function agentsForFolder<T extends { name: string; mode?: string; hidden?: boolean }>(
  directory: string,
  chat: string | undefined,
  agents: readonly T[],
) {
  if (isChatDirectory(directory, chat)) return agents.filter((item) => item.name === CHAT_AGENT)
  return agents.filter((item) => item.mode !== "subagent" && !item.hidden)
}

/** The open projects to list and pick: never the filesystem root, the old chat folder or home. */
export function projectFolders<T extends Folder>(projects: readonly T[], input: { home?: string; chat?: string }) {
  return projects.filter(
    (project) =>
      project.worktree !== "/" &&
      !isChatDirectory(project.worktree, input.chat) &&
      !isHomeDirectory(project.worktree, input.home),
  )
}

const nameOf = (folder: Folder) => folder.name || getFilename(folder.worktree) || folder.worktree

function projectOf<T extends Folder>(directory: string, projects: readonly T[]) {
  const key = pathKey(directory)
  return projects.find(
    (project) => pathKey(project.worktree) === key || project.sandboxes?.some((dir) => pathKey(dir) === key),
  )
}

/**
 * The small tag that says where a session runs: "~" for home, the project's name for a project or one of its
 * worktrees, the folder's name for any other folder, and kind "chat" for an old chat (the caller names it).
 */
export function folderTag(input: { directory: string; home?: string; chat?: string; projects: readonly Folder[] }) {
  if (isHomeDirectory(input.directory, input.home)) return { kind: "home" as const, name: "~" }
  if (isChatDirectory(input.directory, input.chat)) return { kind: "chat" as const, name: "" }
  const project = projectOf(input.directory, input.projects)
  return { kind: "project" as const, name: project ? nameOf(project) : nameOf({ worktree: input.directory }) }
}

/**
 * What the composer's folder chip offers. With no messages yet ("move") it lists home and the open projects,
 * the current one checked, and picking one opens that folder's new-session page. Once the session has
 * messages ("new") it offers a new session in another folder, so the current folder is left out.
 */
export function chipOptions(input: {
  directory: string
  home?: string
  projects: readonly Folder[]
  hasMessages: boolean
}) {
  const current = projectOf(input.directory, input.projects)?.worktree ?? input.directory
  const items = [
    ...(input.home ? [{ kind: "home" as const, worktree: input.home, name: "~" }] : []),
    ...input.projects.map((project) => ({
      kind: "project" as const,
      worktree: project.worktree,
      name: nameOf(project),
    })),
  ].map((item) => ({ ...item, current: pathKey(item.worktree) === pathKey(current) }))
  if (!input.hasMessages) return { mode: "move" as const, items }
  return { mode: "new" as const, items: items.filter((item) => !item.current) }
}

/**
 * The draft to take along when a new session moves to another folder (the folder chip): text, agent mentions
 * and images as they are; a file mention becomes the text that was typed, since its path belongs to the old
 * folder. Undefined when nothing was typed, so an empty composer never overwrites the other folder's draft.
 */
export function carryDraft(prompt: Prompt): Prompt | undefined {
  const typed = prompt.some((part) => part.type !== "text" || part.content.length > 0)
  if (!typed) return
  const out: Prompt = []
  for (const part of prompt) {
    const next =
      part.type === "file" ? { type: "text" as const, content: part.content, start: part.start, end: part.end } : part
    const last = out[out.length - 1]
    if (next.type === "text" && last?.type === "text") {
      out[out.length - 1] = { ...last, content: last.content + next.content, end: next.end }
      continue
    }
    out.push(next)
  }
  return out
}
