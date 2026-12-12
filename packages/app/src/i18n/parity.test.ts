import { describe, expect, test } from "bun:test"
import { dict as en } from "./en"
import { dict as ar } from "./ar"
import { dict as br } from "./br"
import { dict as bs } from "./bs"
import { dict as da } from "./da"
import { dict as de } from "./de"
import { dict as es } from "./es"
import { dict as fr } from "./fr"
import { dict as ja } from "./ja"
import { dict as ko } from "./ko"
import { dict as no } from "./no"
import { dict as pl } from "./pl"
import { dict as ru } from "./ru"
import { dict as uk } from "./uk"
import { dict as th } from "./th"
import { dict as zh } from "./zh"
import { dict as zht } from "./zht"
import { dict as tr } from "./tr"

const locales = [ar, br, bs, da, de, es, fr, ja, ko, no, pl, ru, uk, th, tr, zh, zht]
const keys = ["command.session.previous.unseen", "command.session.next.unseen"] as const

describe("i18n parity", () => {
  test("non-English locales translate targeted unseen session keys", () => {
    for (const locale of locales) {
      for (const key of keys) {
        expect(locale[key]).toBeDefined()
        expect(locale[key]).not.toBe(en[key])
      }
    }
  })

  test("each locale covers the workspace choices and connection steps", () => {
    const welcome = Object.keys(en).filter((key) => key.startsWith("home.welcome."))
    for (const locale of locales) {
      const labels: Record<string, string> = locale
      for (const key of welcome) expect(labels[key]?.trim()).toBeTruthy()
      expect(locale["home.welcome.where"]).not.toBe(en["home.welcome.where"])
    }
  })

  test("every locale names a missing project folder and keeps its path", () => {
    expect(en["toast.file.projectMissing.title"]).toBe("Project folder not found")
    expect(en["toast.file.projectMissing.description"]).toBe("{{path}} was moved or deleted.")
    for (const locale of locales) {
      const title = locale["toast.file.projectMissing.title"]
      const description = locale["toast.file.projectMissing.description"]
      expect(title).toBeDefined()
      expect(title).not.toBe(en["toast.file.projectMissing.title"])
      expect(description).not.toBe(en["toast.file.projectMissing.description"])
      expect(description.match(/\{\{\s*\w+\s*\}\}/g)).toEqual(["{{path}}"])
      expect(title + description).not.toMatch(/[\u2013\u2014]/)
    }
  })
})
