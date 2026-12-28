import { beforeEach, describe, expect, test } from "bun:test"
import { OwnName } from "../../src/tool/own-name"

const user = (text: string, synthetic = false) => ({
  info: { role: "user" },
  parts: [{ type: "text", text, synthetic }],
})
const ask = (over: Partial<OwnName.Input>) =>
  OwnName.slip({
    sessionID: "ses_1",
    file: "/work/app/tree.py",
    before: "x = 1\n",
    after: "x = 1\n",
    messages: [],
    ...over,
  })

describe("own name in an edit", () => {
  beforeEach(() => OwnName.reset())

  test("a slip is sent back with its line", () => {
    const text = ask({ after: "x = 1\nfrom .extractor import PraexmodExtractor\n" })
    expect(text).toContain("from .extractor import PraexmodExtractor")
    expect(text).toContain("/work/app/tree.py")
  })

  test("after a dot it is still a slip", () => {
    expect(ask({ after: 'p = lxml.html.Praex(encoding="utf-8")' })).toBeDefined()
    expect(ask({ after: "# like velox.DataFrame" })).toBeDefined()
  })

  test("the same edit sent again is let through, in that session and file only", () => {
    const after = "Praex = None\n"
    expect(ask({ after })).toBeDefined()
    expect(ask({ after })).toBeUndefined()
    expect(ask({ after, file: "/work/app/other.py" })).toBeDefined()
    expect(ask({ after, sessionID: "ses_2" })).toBeDefined()
  })

  test("nothing is said when the file, the path or the user has the name", () => {
    const after = "Praex = None\n"
    expect(ask({ after, before: "# made with praex\n" })).toBeUndefined()
    expect(ask({ after, file: "/work/praex-site/a.py" })).toBeUndefined()
    expect(ask({ after, messages: [user("add a Praex badge")] })).toBeUndefined()
  })

  test("text the program added itself does not count as the user", () => {
    expect(ask({ after: "Praex = None\n", messages: [user("You are Praex", true)] })).toBeDefined()
  })

  test("our own folders, files and site are not a slip", () => {
    for (const after of ["cp a /tmp/praex/b", ".praex/", "see https://praex.ai/docs", "praex.json", "nothing here"])
      expect(ask({ after })).toBeUndefined()
  })
})
