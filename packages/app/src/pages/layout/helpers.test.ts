import { describe, expect, test } from "bun:test"
import {
  collectNewSessionDeepLinks,
  collectOpenProjectDeepLinks,
  deepLinkNeedsConfirm,
  drainPendingDeepLinks,
  parseDeepLink,
  parseNewSessionDeepLink,
} from "./deep-links"
import { type Session } from "@opencode-ai/sdk/v2/client"
import {
  childSessionOnPath,
  closeHomeProject,
  displayName,
  effectiveWorkspaceOrder,
  errorMessage,
  hasProjectPermissions,
  homeProjectNavigation,
  homeProjectDirectories,
  homeSessionServerStatus,
  latestRootSession,
  recentFolders,
  recentLoads,
  recentRows,
  toggleHomeProjectSelection,
} from "./helpers"
import { pathKey } from "@/utils/path-key"
import { ServerConnection } from "@/context/server"

const serverKey = ServerConnection.Key.make

const session = (input: Partial<Session> & Pick<Session, "id" | "directory">) =>
  ({
    title: "",
    version: "v2",
    parentID: undefined,
    messageCount: 0,
    permissions: { session: {}, share: {} },
    time: { created: 0, updated: 0, archived: undefined },
    ...input,
  }) as Session

describe("layout deep links", () => {
  test("parses open-project deep links", () => {
    expect(parseDeepLink("praex://open-project?directory=/tmp/demo")).toBe("/tmp/demo")
  })

  test("ignores non-project deep links", () => {
    expect(parseDeepLink("praex://other?directory=/tmp/demo")).toBeUndefined()
    expect(parseDeepLink("https://example.com")).toBeUndefined()
  })

  test("ignores malformed deep links safely", () => {
    expect(() => parseDeepLink("praex://open-project/%E0%A4%A%")).not.toThrow()
    expect(parseDeepLink("praex://open-project/%E0%A4%A%")).toBeUndefined()
  })

  test("parses links when URL.canParse is unavailable", () => {
    const original = Object.getOwnPropertyDescriptor(URL, "canParse")
    Object.defineProperty(URL, "canParse", { configurable: true, value: undefined })
    try {
      expect(parseDeepLink("praex://open-project?directory=/tmp/demo")).toBe("/tmp/demo")
    } finally {
      if (original) Object.defineProperty(URL, "canParse", original)
      if (!original) Reflect.deleteProperty(URL, "canParse")
    }
  })

  test("ignores open-project deep links without directory", () => {
    expect(parseDeepLink("praex://open-project")).toBeUndefined()
    expect(parseDeepLink("praex://open-project?directory=")).toBeUndefined()
  })

  test("collects only valid open-project directories", () => {
    const result = collectOpenProjectDeepLinks([
      "praex://open-project?directory=/a",
      "praex://other?directory=/b",
      "praex://open-project?directory=/c",
    ])
    expect(result).toEqual(["/a", "/c"])
  })

  test("parses new-session deep links with optional prompt", () => {
    expect(parseNewSessionDeepLink("praex://new-session?directory=/tmp/demo")).toEqual({ directory: "/tmp/demo" })
    expect(parseNewSessionDeepLink("praex://new-session?directory=/tmp/demo&prompt=hello%20world")).toEqual({
      directory: "/tmp/demo",
      prompt: "hello world",
    })
  })

  test("ignores new-session deep links without directory", () => {
    expect(parseNewSessionDeepLink("praex://new-session")).toBeUndefined()
    expect(parseNewSessionDeepLink("praex://new-session?directory=")).toBeUndefined()
  })

  test("collects only valid new-session deep links", () => {
    const result = collectNewSessionDeepLinks([
      "praex://new-session?directory=/a",
      "praex://open-project?directory=/b",
      "praex://new-session?directory=/c&prompt=ship%20it",
    ])
    expect(result).toEqual([{ directory: "/a" }, { directory: "/c", prompt: "ship it" }])
  })

  test("ignores legacy opencode:// links", () => {
    expect(parseDeepLink("opencode://open-project?directory=/tmp/demo")).toBeUndefined()
    expect(parseNewSessionDeepLink("opencode://new-session?directory=/tmp/demo")).toBeUndefined()
  })

  test("asks before opening a folder that is not already a project", () => {
    const key = (path: string) => path.replace(/\/+$/, "")
    expect(deepLinkNeedsConfirm("/home/me/Downloads/repo", ["/home/me/work"], key)).toBe(true)
    expect(deepLinkNeedsConfirm("/home/me/work/", ["/home/me/work"], key)).toBe(false)
    expect(deepLinkNeedsConfirm("/tmp/demo", [], key)).toBe(true)
  })

  test("drains global deep links once", () => {
    const target = {
      __OPENCODE__: {
        deepLinks: ["praex://open-project?directory=/a"],
      },
    } as unknown as Window & { __OPENCODE__?: { deepLinks?: string[] } }

    expect(drainPendingDeepLinks(target)).toEqual(["praex://open-project?directory=/a"])
    expect(drainPendingDeepLinks(target)).toEqual([])
  })
})

describe("layout workspace helpers", () => {
  test("normalizes trailing slash in workspace key", () => {
    expect(String(pathKey("/tmp/demo///"))).toBe("/tmp/demo")
    expect(String(pathKey("C:\\tmp\\demo\\\\"))).toBe("C:/tmp/demo")
  })

  test("preserves posix and drive roots in workspace key", () => {
    expect(String(pathKey("/"))).toBe("/")
    expect(String(pathKey("///"))).toBe("/")
    expect(String(pathKey("C:\\"))).toBe("C:/")
    expect(String(pathKey("C://"))).toBe("C:/")
    expect(String(pathKey("C:///"))).toBe("C:/")
  })

  test("keeps local first while preserving known order", () => {
    const result = effectiveWorkspaceOrder("/root", ["/root", "/b", "/c"], ["/root", "/c", "/a", "/b"])
    expect(result).toEqual(["/root", "/c", "/b"])
  })

  test("finds the latest root session across workspaces", () => {
    const result = latestRootSession(
      [
        {
          path: { directory: "/root" },
          session: [session({ id: "root", directory: "/root", time: { created: 1, updated: 1, archived: undefined } })],
        },
        {
          path: { directory: "/workspace" },
          session: [
            session({
              id: "workspace",
              directory: "/workspace",
              time: { created: 2, updated: 2, archived: undefined },
            }),
          ],
        },
      ],
      120_000,
    )

    expect(result?.id).toBe("workspace")
  })

  test("detects project permissions with a filter", () => {
    const result = hasProjectPermissions(
      {
        root: [{ id: "perm-root" }, { id: "perm-hidden" }],
        child: [{ id: "perm-child" }],
      },
      (item) => item.id === "perm-child",
    )

    expect(result).toBe(true)
  })

  test("ignores project permissions filtered out", () => {
    const result = hasProjectPermissions(
      {
        root: [{ id: "perm-root" }],
      },
      () => false,
    )

    expect(result).toBe(false)
  })

  test("ignores archived and child sessions when finding latest root session", () => {
    const result = latestRootSession(
      [
        {
          path: { directory: "/workspace" },
          session: [
            session({
              id: "archived",
              directory: "/workspace",
              time: { created: 10, updated: 10, archived: 10 },
            }),
            session({
              id: "child",
              directory: "/workspace",
              parentID: "parent",
              time: { created: 20, updated: 20, archived: undefined },
            }),
            session({
              id: "root",
              directory: "/workspace",
              time: { created: 30, updated: 30, archived: undefined },
            }),
          ],
        },
      ],
      120_000,
    )

    expect(result?.id).toBe("root")
  })

  test("finds the direct child on the active session path", () => {
    const list = [
      session({ id: "root", directory: "/workspace" }),
      session({ id: "child", directory: "/workspace", parentID: "root" }),
      session({ id: "leaf", directory: "/workspace", parentID: "child" }),
    ]

    expect(childSessionOnPath(list, "root", "leaf")?.id).toBe("child")
    expect(childSessionOnPath(list, "child", "leaf")?.id).toBe("leaf")
    expect(childSessionOnPath(list, "root", "root")).toBeUndefined()
    expect(childSessionOnPath(list, "root", "other")).toBeUndefined()
  })

  test("formats fallback project display name", () => {
    expect(displayName({ worktree: "/tmp/app" })).toBe("app")
    expect(displayName({ worktree: "/tmp/app", name: "My App" })).toBe("My App")
    expect(displayName({ worktree: "/" })).toBe("/")
  })

  test("scopes home project selection by server", () => {
    expect(
      toggleHomeProjectSelection(undefined, serverKey("https://debian.example"), "/home/luke/repos/amazon"),
    ).toEqual({
      server: serverKey("https://debian.example"),
      directory: "/home/luke/repos/amazon",
    })
    expect(
      toggleHomeProjectSelection(
        { server: serverKey("https://windows.example"), directory: "/home/luke/repos/amazon" },
        serverKey("https://debian.example"),
        "/home/luke/repos/amazon",
      ),
    ).toEqual({ server: serverKey("https://debian.example"), directory: "/home/luke/repos/amazon" })
    expect(
      toggleHomeProjectSelection(
        { server: serverKey("https://debian.example"), directory: "/home/luke/repos/amazon" },
        serverKey("https://debian.example"),
        "/home/luke/repos/amazon",
      ),
    ).toEqual({ server: serverKey("https://debian.example") })
  })

  test("closes a home project through its server context", () => {
    const closed: string[] = []

    expect(
      closeHomeProject(
        { server: serverKey("https://windows.example"), directory: "/shared" },
        serverKey("https://debian.example"),
        { close: (directory) => closed.push(directory) },
        "/shared",
      ),
    ).toEqual({ server: serverKey("https://windows.example"), directory: "/shared" })
    expect(closed).toEqual(["/shared"])
    expect(
      closeHomeProject(
        { server: serverKey("https://debian.example"), directory: "/shared" },
        serverKey("https://debian.example"),
        { close: (directory) => closed.push(directory) },
        "/shared",
      ),
    ).toEqual({ server: serverKey("https://debian.example") })
  })

  test("defers home project navigation until its server is active", () => {
    expect(
      homeProjectNavigation(serverKey("sidecar"), serverKey("https://debian.example"), "/YW1hem9u/session"),
    ).toEqual({
      server: serverKey("https://debian.example"),
      href: "/YW1hem9u/session",
    })
    expect(
      homeProjectNavigation(
        serverKey("https://debian.example"),
        serverKey("https://debian.example"),
        "/YW1hem9u/session",
      ),
    ).toEqual({
      href: "/YW1hem9u/session",
    })
  })

  test("preserves picker order when adding multiple projects", () => {
    expect(homeProjectDirectories(["/first", "/second"])).toEqual(["/first", "/second"])
    expect(homeProjectDirectories("/only")).toEqual(["/only"])
    expect(homeProjectDirectories(null)).toEqual([])
  })

  test("hides status derived from an inactive server", () => {
    let reads = 0
    const status = () => {
      reads++
      return { working: true, tint: "red" }
    }
    expect(homeSessionServerStatus(false, status)).toEqual({
      working: false,
      tint: undefined,
    })
    expect(reads).toBe(0)
    expect(homeSessionServerStatus(true, status)).toEqual({
      working: true,
      tint: "red",
    })
    expect(reads).toBe(1)
  })

  test("extracts api error message and fallback", () => {
    expect(errorMessage({ data: { message: "boom" } }, "fallback")).toBe("boom")
    expect(errorMessage(new Error("broken"), "fallback")).toBe("broken")
    expect(errorMessage("unknown", "fallback")).toBe("fallback")
  })
})

describe("recentRows (the sidebar's one Recent list)", () => {
  const home = "/home/ana"
  const chat = "/state/praex/chat"
  const projects = [{ worktree: "/home/ana/dev/app", name: "App" }]
  const now = 10_000_000
  const at = (minutes: number) => ({
    created: now - minutes * 60_000,
    updated: now - minutes * 60_000,
    archived: undefined,
  })
  const stores = [
    {
      path: { directory: home },
      session: [
        session({ id: "h1", directory: home, time: at(30) }),
        session({ id: "h-child", directory: home, parentID: "h1", time: at(1) }),
      ],
    },
    {
      path: { directory: chat },
      session: [
        session({ id: "c1", directory: chat, time: at(10) }),
        session({ id: "c-old", directory: chat, time: { ...at(5), archived: now } }),
      ],
    },
    {
      path: { directory: "/home/ana/dev/app" },
      session: [session({ id: "p1", directory: "/home/ana/dev/app", time: at(20) })],
    },
  ]

  test("merges home, the old chat folder and open projects, newest first", () => {
    const rows = recentRows({ stores, now, home, chat, projects })
    expect(rows.map((row) => row.session.id)).toEqual(["c1", "p1", "h1"])
  })

  test("tags each row with its folder: ~, the project's name, or chat", () => {
    const rows = recentRows({ stores, now, home, chat, projects })
    expect(rows.map((row) => row.tag)).toEqual([
      { kind: "chat", name: "" },
      { kind: "project", name: "App" },
      { kind: "home", name: "~" },
    ])
  })

  test("leaves out child and archived sessions", () => {
    const ids = recentRows({ stores, now, home, chat, projects }).map((row) => row.session.id)
    expect(ids).not.toContain("h-child")
    expect(ids).not.toContain("c-old")
  })

  test("a folder listed twice shows its sessions once", () => {
    const rows = recentRows({ stores: [...stores, stores[0]], now, home, chat, projects })
    expect(rows.filter((row) => row.session.id === "h1")).toHaveLength(1)
  })
})

describe("recentFolders (where the Recent list reads from)", () => {
  test("home, the old chat folder, each open project and its worktrees, each once", () => {
    const projects = [
      { worktree: "/home/ana/dev/app", sandboxes: ["/home/ana/dev/app-wt1", "/home/ana/dev/app-wt2"] },
      { worktree: "/home/ana/dev/site" },
      { worktree: "/home/ana/dev/app" },
    ]
    expect(recentFolders({ home: "/home/ana", chat: "/state/chat", projects })).toEqual([
      "/home/ana",
      "/state/chat",
      "/home/ana/dev/app",
      "/home/ana/dev/app-wt1",
      "/home/ana/dev/app-wt2",
      "/home/ana/dev/site",
    ])
  })

  test("before the server's paths load, only projects", () => {
    expect(recentFolders({ home: undefined, chat: undefined, projects: [{ worktree: "/srv/app" }] })).toEqual([
      "/srv/app",
    ])
  })

  test("a session in a worktree is listed with its project's name", () => {
    const rows = recentRows({
      stores: [
        {
          path: { directory: "/home/ana/dev/app-wt1" },
          session: [
            session({
              id: "w1",
              directory: "/home/ana/dev/app-wt1",
              time: { created: 1, updated: 1, archived: undefined },
            }),
          ],
        },
      ],
      now: 10_000_000,
      home: "/home/ana",
      chat: undefined,
      projects: [{ worktree: "/home/ana/dev/app", name: "App", sandboxes: ["/home/ana/dev/app-wt1"] }],
    })
    expect(rows.map((row) => [row.session.id, row.tag.name])).toEqual([["w1", "App"]])
  })
})

describe("recentLoads (which folders the Recent list fetches)", () => {
  const folders = ["/home/ana", "/chat", "/app", "/site"]

  test("first load: every folder not loaded yet and not loading", () => {
    const plan = recentLoads({ folders, loaded: new Set(), pending: new Set(["/chat"]), hasMore: () => false })
    expect(plan).toEqual({ first: ["/home/ana", "/app", "/site"], more: [] })
  })

  test("a folder whose load failed is not marked loaded, so the next load tries it again", () => {
    const plan = recentLoads({
      folders,
      loaded: new Set(["/home/ana", "/chat", "/site"]),
      pending: new Set(),
      hasMore: () => false,
    })
    expect(plan.first).toEqual(["/app"])
  })

  test("Show more fetches only loaded folders that may have more", () => {
    const plan = recentLoads({
      folders,
      loaded: new Set(folders),
      pending: new Set(["/site"]),
      hasMore: (dir) => dir === "/app" || dir === "/site",
    })
    expect(plan).toEqual({ first: [], more: ["/app"] })
  })
})
