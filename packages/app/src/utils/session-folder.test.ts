import { describe, expect, test } from "bun:test"
import { agentsForFolder, chatRedirect, isHomeDirectory, newSessionFolder } from "./session-folder"

const home = "/home/ana"
const chat = "/home/ana/.local/state/praex/chat"

describe("isHomeDirectory", () => {
  test("only the home folder itself", () => {
    expect(isHomeDirectory(home, home)).toBe(true)
    expect(isHomeDirectory(home + "/", home)).toBe(true)
    expect(isHomeDirectory(home + "/dev/app", home)).toBe(false)
    expect(isHomeDirectory("/home", home)).toBe(false)
  })

  test("nothing is home while the server's paths are unknown", () => {
    expect(isHomeDirectory(home, undefined)).toBe(false)
    expect(isHomeDirectory(undefined, home)).toBe(false)
  })
})

describe("newSessionFolder (Ctrl+N)", () => {
  test("in a project: that project's folder", () => {
    expect(newSessionFolder({ current: "/home/ana/dev/app", home, chat })).toBe("/home/ana/dev/app")
  })

  test("in a worktree of a project: that worktree", () => {
    expect(newSessionFolder({ current: "/home/ana/dev/app-wt", home, chat })).toBe("/home/ana/dev/app-wt")
  })

  test("in home: home", () => {
    expect(newSessionFolder({ current: home, home, chat })).toBe(home)
  })

  test("in an old chat: home, never the chat folder", () => {
    expect(newSessionFolder({ current: chat, home, chat })).toBe(home)
    expect(newSessionFolder({ current: chat + "/", home, chat })).toBe(home)
  })

  test("with no folder open: home", () => {
    expect(newSessionFolder({ current: undefined, home, chat })).toBe(home)
    expect(newSessionFolder({ current: "", home, chat })).toBe(home)
  })

  test("before the server's paths load: undefined unless a project is open", () => {
    expect(newSessionFolder({ current: undefined, home: undefined, chat: undefined })).toBeUndefined()
    expect(newSessionFolder({ current: "/srv/app", home: undefined, chat: undefined })).toBe("/srv/app")
  })
})

describe("chatRedirect (nothing new is made in the old chat folder)", () => {
  test("the chat folder's new-session page goes to home", () => {
    expect(chatRedirect({ directory: chat, sessionID: undefined, home, chat })).toBe(home)
  })

  test("an old chat keeps working where it is", () => {
    expect(chatRedirect({ directory: chat, sessionID: "ses_1", home, chat })).toBeUndefined()
  })

  test("home and projects are not redirected", () => {
    expect(chatRedirect({ directory: home, sessionID: undefined, home, chat })).toBeUndefined()
    expect(chatRedirect({ directory: "/home/ana/dev/app", sessionID: undefined, home, chat })).toBeUndefined()
  })

  test("no redirect before home is known", () => {
    expect(chatRedirect({ directory: chat, sessionID: undefined, home: undefined, chat })).toBeUndefined()
  })
})

describe("agentsForFolder", () => {
  const agents = [
    { name: "build", mode: "primary" },
    { name: "plan", mode: "primary" },
    { name: "chat", mode: "primary", hidden: true },
    { name: "explore", mode: "subagent" },
    { name: "title", mode: "primary", hidden: true },
  ]
  const names = (list: { name: string }[]) => list.map((item) => item.name)

  test("home gets the normal agents, build first, never the chat agent", () => {
    expect(names(agentsForFolder(home, chat, agents))).toEqual(["build", "plan"])
  })

  test("a project gets the normal agents", () => {
    expect(names(agentsForFolder("/home/ana/dev/app", chat, agents))).toEqual(["build", "plan"])
  })

  test("an old chat keeps its one chat agent", () => {
    expect(names(agentsForFolder(chat, chat, agents))).toEqual(["chat"])
  })

  test("the user's default agent stays first, as the server orders it", () => {
    const custom = [{ name: "mine", mode: "primary" }, ...agents]
    expect(names(agentsForFolder(home, chat, custom))).toEqual(["mine", "build", "plan"])
  })
})
