import { describe, expect, test } from "bun:test"
import { dict as en } from "./en"
import { DESKTOP_MENU } from "../desktop-menu"

// 15 Dec: one kind of session. The English copy says "session", not "chat", wherever a new or untitled
// session shows; old chats keep the "Chat" tag (sidebar.mode.chat).
describe("one-session copy (English)", () => {
  test("New session everywhere one starts, and untitled sessions read New session", () => {
    expect(en["sidebar.chat.new"]).toBe("New session")
    expect(en["sidebar.chat.untitled"]).toBe("New session")
    expect(en["sidebar.recents"]).toBe("Recent")
  })

  test("sidebar and search copy names sessions, not chats", () => {
    const keys = [
      "sidebar.chats.empty",
      "sidebar.chats.loading",
      "sidebar.chat.menu",
      "sidebar.chat.delete.title",
      "sidebar.chat.delete.confirm",
      "sidebar.project.noChats",
      "search.chats.title",
      "search.chats.placeholder",
      "search.chats.empty",
      "home.chat.scope",
      "home.chat.openFolder",
      "home.welcome.chat",
      "home.welcome.chat.description",
    ] as const
    for (const key of keys) expect(en[key].toLowerCase()).not.toContain("chat")
  })

  test("no English string has an em dash or an en dash", () => {
    for (const value of Object.values(en)) expect(value).not.toMatch(/[\u2013\u2014]/)
  })

  test("the desktop menu says New Session once, on Cmd+N", () => {
    const labels = DESKTOP_MENU.flatMap((menu) => menu.items ?? []).flatMap((item) =>
      item.type === "item" && item.label ? [item.label] : [],
    )
    expect(labels.filter((label) => label === "New Session")).toHaveLength(1)
    expect(labels).not.toContain("New Chat")
    expect(labels).toContain("Search Sessions...")
    for (const label of labels) expect(label).not.toMatch(/[\u2013\u2014]/)
  })
})
