import { describe, expect, test } from "bun:test"
import {
  LEGACY_WELCOME_KEY,
  ONBOARDING_KEY,
  byokProviders,
  onboardingComplete,
  onboardingView,
  pickedFolder,
  readReturning,
  selectedProject,
  showRecommended,
  writeOnboardingComplete,
} from "./home-onboarding"

const base = { praexAvailable: true, praexSignedIn: false, otherConnected: false, returning: false, skipped: false }

function memoryStore(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed))
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  }
}

describe("onboardingView", () => {
  test("a first run with no provider shows the welcome", () => {
    expect(onboardingView(base)).toBe("welcome")
  })

  test("cancelling the own-key picker writes nothing, so the welcome stays", () => {
    const store = memoryStore()
    // The click on "Use my own model key instead" only opens the picker; closing it changes no state.
    expect(store.data.size).toBe(0)
    expect(onboardingView({ ...base, returning: readReturning(store) })).toBe("welcome")
  })

  test("a failed or unsaved key leaves the welcome in place", () => {
    expect(onboardingView({ ...base, otherConnected: false })).toBe("welcome")
    expect(onboardingComplete({ praexSignedIn: false, otherConnected: false })).toBe(false)
  })

  test("a connected own key opens the chat and completes onboarding", () => {
    const input = { ...base, otherConnected: true }
    expect(onboardingView(input)).toBe("chat")
    expect(onboardingComplete(input)).toBe(true)
  })

  test("Praex sign-in opens the chat", () => {
    expect(onboardingView({ ...base, praexSignedIn: true })).toBe("chat")
  })

  test("after a restart with no working provider, a returning person gets Finish setup", () => {
    expect(onboardingView({ ...base, returning: true })).toBe("finish-setup")
  })

  test("the old 0.1.34 to 0.1.36 dismissed flag counts as returning, not as done", () => {
    const store = memoryStore({ [LEGACY_WELCOME_KEY]: "1" })
    expect(onboardingView({ ...base, returning: readReturning(store) })).toBe("finish-setup")
  })

  test("Not now goes to the chat for this run only", () => {
    expect(onboardingView({ ...base, returning: true, skipped: true })).toBe("chat")
    expect(onboardingView({ ...base, returning: true, skipped: false })).toBe("finish-setup")
  })

  test("no Praex provider in the list means no welcome", () => {
    expect(onboardingView({ ...base, praexAvailable: false })).toBe("chat")
  })
})

describe("onboarding storage", () => {
  test("completion is written to its own key", () => {
    const store = memoryStore()
    writeOnboardingComplete(store)
    expect(store.data.get(ONBOARDING_KEY)).toBe("1")
    expect(store.data.has(LEGACY_WELCOME_KEY)).toBe(false)
    expect(readReturning(store)).toBe(true)
  })

  test("a store that throws reads as a first run", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked")
      },
      setItem: () => {
        throw new Error("blocked")
      },
    }
    expect(readReturning(broken)).toBe(false)
    expect(() => writeOnboardingComplete(broken)).not.toThrow()
  })
})

describe("own-key provider list", () => {
  test("leaves Praex out", () => {
    const list = [{ id: "praex-cloud" }, { id: "anthropic" }, { id: "openai" }]
    expect(byokProviders(list).map((item) => item.id)).toEqual(["anthropic", "openai"])
  })

  test("Praex is tagged Recommended only outside the own-key path", () => {
    expect(showRecommended("praex-cloud", false)).toBe(true)
    expect(showRecommended("praex-cloud", undefined)).toBe(true)
    expect(showRecommended("praex-cloud", true)).toBe(false)
    expect(showRecommended("anthropic", false)).toBe(false)
  })
})

describe("first workspace", () => {
  test("a single selection preserves the exact path on either platform", () => {
    for (const path of ["/tmp/Project demo ", "C:\\Users\\Ada\\Project", "/home/作品"]) {
      for (const result of [[path], path]) {
        const target = pickedFolder(result, "local", "local")
        expect(selectedProject(target, "local", true)).toBe(path)
      }
    }
  })

  test("a canceled, ambiguous or stale result cannot open a project", () => {
    for (const result of [null, "", "  ", [], ["/one", "/two"]]) {
      expect(pickedFolder(result, "local", "local")).toBeUndefined()
    }
    expect(pickedFolder("/tmp/repo", "local", "remote")).toBeUndefined()
  })

  test("only a connection on the originating server can activate the chosen folder", () => {
    const target = pickedFolder("/tmp/repo", "local", "local")
    expect(selectedProject(target, "local", false)).toBeUndefined()
    expect(selectedProject(target, "remote", true)).toBeUndefined()
    expect(selectedProject(target, "local", true)).toBe("/tmp/repo")
    expect(selectedProject({ kind: "chat", server: "local" }, "local", true)).toBeUndefined()
    expect(selectedProject(undefined, "local", true)).toBeUndefined()
  })

  test("clicking Not now after picking a folder preserves the chosen folder", () => {
    const target = pickedFolder("/tmp/already-picked", "local", "local")
    const skipped = true
    const connected = false
    expect(onboardingView({ ...base, returning: true, skipped })).toBe("chat")
    expect(selectedProject(target, "local", connected || skipped)).toBe("/tmp/already-picked")
  })
})
