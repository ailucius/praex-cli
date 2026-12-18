import { describe, expect, test } from "bun:test"
import { modelLabel, spacedCaps, statusLine, STATUS_GAP, versionLabel } from "../../src/util/start-screen"

describe("start screen wordmark", () => {
  test("the name is set in spaced capitals", () => {
    expect(spacedCaps("Praex")).toBe("P R A E X")
    expect(spacedCaps("praex")).toBe("P R A E X")
  })

  test("a release version gets a v, a dev build keeps its label", () => {
    expect(versionLabel("0.1.100")).toBe("v0.1.100")
    expect(versionLabel("local")).toBe("local")
  })
})

describe("start screen status line", () => {
  const base = { model: "Velox IV · Free", directory: "~/dev/praex-cli", mode: "manual approvals" }

  test("model, folder and approval mode, separated by wide gaps", () => {
    const line = statusLine({ ...base, width: 100 })
    expect(line).toEqual({ model: "Velox IV · Free", directory: "~/dev/praex-cli", mode: "manual approvals" })
    expect(STATUS_GAP).toBe("   ")
  })

  test("the mode key is named when there is room and dropped first when there is not", () => {
    expect(statusLine({ ...base, modeKey: "shift+tab", width: 100 }).mode).toBe("manual approvals (shift+tab)")
    // 15 + 3 + 15 + 3 + 28 = 64 does not fit in 60; without the key it is 52
    expect(statusLine({ ...base, modeKey: "shift+tab", width: 60 })).toEqual({
      model: "Velox IV · Free",
      directory: "~/dev/praex-cli",
      mode: "manual approvals",
    })
  })

  test("a long folder is cut before the mode key is dropped", () => {
    const directory = "/tmp/claude-1000/a-very-long-scratch-folder-name/session/scratchpad/cli-look-build/work"
    const line = statusLine({ ...base, directory, modeKey: "shift+tab", width: 106 })
    expect(line.mode).toBe("manual approvals (shift+tab)")
    expect(line.directory.endsWith("/work")).toBe(true)
    expect([line.model, line.directory, line.mode].join(STATUS_GAP).length).toBeLessThanOrEqual(106)
  })

  test("a long folder is cut from the left so the project name stays", () => {
    const line = statusLine({ ...base, directory: "~/dev/clients/acme/very/deep/tree/praex-cli:main", width: 64 })
    expect(line.model).toBe("Velox IV · Free")
    expect(line.mode).toBe("manual approvals")
    expect(line.directory.endsWith("praex-cli:main")).toBe(true)
    expect(line.directory.startsWith("~/…/")).toBe(true)
    const total = [line.model, line.directory, line.mode].join(STATUS_GAP).length
    expect(total).toBeLessThanOrEqual(64)
  })

  test("a very narrow terminal keeps the model and the mode and drops the folder", () => {
    const line = statusLine({ ...base, width: 30 })
    expect(line.model).toBe("Velox IV · Free")
    expect(line.directory).toBe("")
  })
})

describe("status line model", () => {
  test("the hosted model reads as its lineup name", () => {
    expect(modelLabel({ model: "Velox IV · Free", agent: "build" })).toBe("Velox IV · Free")
  })

  test("another provider is named after the model", () => {
    expect(modelLabel({ model: "Claude Sonnet 4", provider: "Anthropic", agent: "build" })).toBe(
      "Claude Sonnet 4 · Anthropic",
    )
  })

  test("an agent other than build leads, so a mode change shows", () => {
    expect(modelLabel({ model: "Velox IV · Free", agent: "plan" })).toBe("Plan · Velox IV · Free")
  })

  test("a chosen effort and a missing sign-in are said; the default effort is not", () => {
    expect(modelLabel({ model: "Faber III", agent: "build", effort: "high" })).toBe("Faber III · effort high")
    expect(modelLabel({ model: "Faber III", agent: "build", signedOut: true })).toBe("Faber III · not signed in")
  })

  // 18 Dec: thinking switched off read "effort none"
  test("the effort is worded the way the picker words it", () => {
    expect(modelLabel({ model: "Velox IV · Free", effort: "none" })).toBe("Velox IV · Free · effort off")
    expect(modelLabel({ model: "Velox IV · Free", effort: "xhigh" })).toBe("Velox IV · Free · effort extra high")
    expect(modelLabel({ model: "Velox IV · Free", effort: "default" })).toBe("Velox IV · Free")
  })
})
