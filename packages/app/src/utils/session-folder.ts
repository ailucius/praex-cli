import { CHAT_AGENT, isChatDirectory } from "./chat-workspace"
import { pathKey } from "./path-key"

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
