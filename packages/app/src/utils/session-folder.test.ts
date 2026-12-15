import { describe, expect, test } from "bun:test"
import {
  agentsForFolder,
  carryDraft,
  chatRedirect,
  chipOptions,
  folderTag,
  isHomeDirectory,
  newSessionFolder,
  projectFolders,
} from "./session-folder"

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

describe("projectFolders", () => {
  test("the filesystem root, the old chat folder and home are never projects", () => {
    const list = [{ worktree: "/" }, { worktree: chat }, { worktree: home }, { worktree: "/home/ana/dev/app" }]
    expect(projectFolders(list, { home, chat }).map((item) => item.worktree)).toEqual(["/home/ana/dev/app"])
  })
})

describe("folderTag", () => {
  const projects = [
    { worktree: "/home/ana/dev/app", name: "App", sandboxes: ["/home/ana/dev/app-wt"] },
    { worktree: "/home/ana/dev/site" },
  ]

  test("home reads ~", () => {
    expect(folderTag({ directory: home, home, chat, projects })).toEqual({ kind: "home", name: "~" })
  })

  test("an old chat reads as a chat", () => {
    expect(folderTag({ directory: chat, home, chat, projects })).toEqual({ kind: "chat", name: "" })
  })

  test("a project reads its name, a worktree its project's name", () => {
    expect(folderTag({ directory: "/home/ana/dev/app", home, chat, projects })).toEqual({
      kind: "project",
      name: "App",
    })
    expect(folderTag({ directory: "/home/ana/dev/app-wt", home, chat, projects })).toEqual({
      kind: "project",
      name: "App",
    })
  })

  test("a project without a name and a folder not opened as a project read the folder name", () => {
    expect(folderTag({ directory: "/home/ana/dev/site", home, chat, projects }).name).toBe("site")
    expect(folderTag({ directory: "/srv/data", home, chat, projects })).toEqual({ kind: "project", name: "data" })
  })
})

describe("chipOptions (the composer's folder chip)", () => {
  const projects = [{ worktree: "/home/ana/dev/app", name: "App" }, { worktree: "/home/ana/dev/site" }]

  test("no messages yet: pick any folder to move the new session there, the current one checked", () => {
    const result = chipOptions({ directory: home, home, projects, hasMessages: false })
    expect(result.mode).toBe("move")
    expect(result.items).toEqual([
      { kind: "home", worktree: home, name: "~", current: true },
      { kind: "project", worktree: "/home/ana/dev/app", name: "App", current: false },
      { kind: "project", worktree: "/home/ana/dev/site", name: "site", current: false },
    ])
  })

  test("with messages: a new session in another folder, so the current folder is not offered", () => {
    const result = chipOptions({ directory: "/home/ana/dev/app", home, projects, hasMessages: true })
    expect(result.mode).toBe("new")
    expect(result.items.map((item) => item.worktree)).toEqual([home, "/home/ana/dev/site"])
  })

  test("in an old chat every folder is another folder", () => {
    const result = chipOptions({ directory: chat, home, projects, hasMessages: true })
    expect(result.items.map((item) => item.worktree)).toEqual([home, "/home/ana/dev/app", "/home/ana/dev/site"])
  })

  test("before home is known, only projects are offered", () => {
    const result = chipOptions({ directory: "/home/ana/dev/app", home: undefined, projects, hasMessages: false })
    expect(result.items.map((item) => item.kind)).toEqual(["project", "project"])
  })
})

describe("carryDraft (moving a new session to another folder keeps what was typed)", () => {
  test("nothing typed: nothing to carry", () => {
    expect(carryDraft([{ type: "text", content: "", start: 0, end: 0 }])).toBeUndefined()
    expect(carryDraft([])).toBeUndefined()
  })

  test("text, agent mentions and images go along as they are", () => {
    const image = { type: "image" as const, id: "img1", filename: "a.png", mime: "image/png", dataUrl: "data:x" }
    const prompt = [
      { type: "text" as const, content: "ask ", start: 0, end: 4 },
      { type: "agent" as const, name: "plan", content: "@plan", start: 4, end: 9 },
      image,
    ]
    expect(carryDraft(prompt)).toEqual(prompt)
  })

  test("a file mention from the old folder stays as the text that was typed", () => {
    const result = carryDraft([
      { type: "text", content: "fix ", start: 0, end: 4 },
      { type: "file", path: "src/a.ts", content: "@src/a.ts", start: 4, end: 13 },
      { type: "text", content: " now", start: 13, end: 17 },
    ])
    expect(result).toEqual([{ type: "text", content: "fix @src/a.ts now", start: 0, end: 17 }])
  })
})
