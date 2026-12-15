import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Skill } from "../../src/skill"
import { Discovery } from "../../src/skill/discovery"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Config } from "../../src/config/config"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { provideInstance, provideTmpdirInstance, testInstanceStoreLayer, tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import path from "path"
import os from "os"
import fs from "fs/promises"
import { pathToFileURL } from "url"

const node = CrossSpawnSpawner.defaultLayer

const it = testEffect(Layer.mergeAll(Skill.defaultLayer, node, testInstanceStoreLayer))
const itWithoutClaudeCodeSkills = testEffect(
  Layer.mergeAll(
    Skill.layer.pipe(
      Layer.provide(Discovery.defaultLayer),
      Layer.provide(Config.defaultLayer),
      Layer.provide(EventV2Bridge.defaultLayer),
      Layer.provide(FSUtil.defaultLayer),
      Layer.provide(Global.layer),
      Layer.provide(RuntimeFlags.layer({ disableClaudeCodeSkills: true })),
    ),
    node,
    testInstanceStoreLayer,
  ),
)
const itWithoutExternalSkills = testEffect(
  Layer.mergeAll(
    Skill.layer.pipe(
      Layer.provide(Discovery.defaultLayer),
      Layer.provide(Config.defaultLayer),
      Layer.provide(EventV2Bridge.defaultLayer),
      Layer.provide(FSUtil.defaultLayer),
      Layer.provide(Global.layer),
      Layer.provide(RuntimeFlags.layer({ disableExternalSkills: true })),
    ),
    node,
    testInstanceStoreLayer,
  ),
)

async function createGlobalSkill(homeDir: string) {
  const skillDir = path.join(homeDir, ".claude", "skills", "global-test-skill")
  await fs.mkdir(skillDir, { recursive: true })
  await Bun.write(
    path.join(skillDir, "SKILL.md"),
    `---
name: global-test-skill
description: A global skill from ~/.claude/skills for testing.
---

# Global Test Skill

This skill is loaded from the global home directory.
`,
  )
}

const withHome = <A, E, R>(home: string, self: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.OPENCODE_TEST_HOME
      process.env.OPENCODE_TEST_HOME = home
      return prev
    }),
    () => self,
    (prev) =>
      Effect.sync(() => {
        process.env.OPENCODE_TEST_HOME = prev
      }),
  )

describe("skill", () => {
  it.live("discovers skills from .opencode/skill/ directory", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir, ".opencode", "skill", "test-skill", "SKILL.md"),
              `---
name: test-skill
description: A test skill for verification.
---

# Test Skill

Instructions here.
`,
            ),
          )

          const skill = yield* Skill.Service
          const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
          expect(list.length).toBe(1)
          const item = list.find((x) => x.name === "test-skill")
          expect(item).toBeDefined()
          expect(item!.description).toBe("A test skill for verification.")
          expect(item!.location).toContain(path.join("skill", "test-skill", "SKILL.md"))
        }),
      { git: true },
    ),
  )

  it.live("returns skill directories from Skill.dirs", () =>
    provideTmpdirInstance(
      (dir) =>
        withHome(
          dir,
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              Bun.write(
                path.join(dir, ".opencode", "skill", "dir-skill", "SKILL.md"),
                `---
name: dir-skill
description: Skill for dirs test.
---

# Dir Skill
`,
              ),
            )

            const skill = yield* Skill.Service
            const dirs = yield* skill.dirs()
            expect(dirs).toContain(path.join(dir, ".opencode", "skill", "dir-skill"))
            expect(dirs.length).toBe(1)
          }),
        ),
      { git: true },
    ),
  )

  it.live("discovers multiple skills from .opencode/skill/ directory", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Promise.all([
              Bun.write(
                path.join(dir, ".opencode", "skill", "skill-one", "SKILL.md"),
                `---
name: skill-one
description: First test skill.
---

# Skill One
`,
              ),
              Bun.write(
                path.join(dir, ".opencode", "skill", "skill-two", "SKILL.md"),
                `---
name: skill-two
description: Second test skill.
---

# Skill Two
`,
              ),
            ]),
          )

          const skill = yield* Skill.Service
          const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
          expect(list.length).toBe(2)
          expect(list.find((x) => x.name === "skill-one")).toBeDefined()
          expect(list.find((x) => x.name === "skill-two")).toBeDefined()
        }),
      { git: true },
    ),
  )

  it.live("skips skills with missing frontmatter", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir, ".opencode", "skill", "no-frontmatter", "SKILL.md"),
              `# No Frontmatter

Just some content without YAML frontmatter.
`,
            ),
          )

          const skill = yield* Skill.Service
          expect((yield* skill.all()).filter((s) => s.location !== "<built-in>")).toEqual([])
        }),
      { git: true },
    ),
  )

  it.live("discovers skills without descriptions", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir, ".opencode", "skill", "manual-skill", "SKILL.md"),
              `---
name: manual-skill
---

# Manual Skill

Instructions here.
`,
            ),
          )

          const skill = yield* Skill.Service
          const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
          expect(list.length).toBe(1)
          const item = list.find((x) => x.name === "manual-skill")
          expect(item).toBeDefined()
          expect(item!.description).toBeUndefined()
          expect(Skill.fmt(list, { verbose: false })).toBe("No skills are currently available.")
          expect(Skill.fmt(list, { verbose: true })).toBe("No skills are currently available.")
        }),
      { git: true },
    ),
  )

  it.live("verbose list shows the built-in skill's marker, the same from any folder", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const diskSkill = path.join(dir, ".opencode", "skill", "disk-skill", "SKILL.md")
          yield* Effect.promise(() =>
            Bun.write(
              diskSkill,
              `---
name: disk-skill
description: A skill on disk.
---

# Disk Skill
`,
            ),
          )
          // two folders the process could have been started from
          const folders = yield* Effect.promise(async () => [
            await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "praex-skill-cwd-a-"))),
            await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "praex-skill-cwd-b-"))),
          ])
          yield* Effect.addFinalizer(() =>
            Effect.promise(() => Promise.all(folders.map((f) => fs.rm(f, { recursive: true, force: true })))),
          )

          const list = yield* (yield* Skill.Service).all()
          expect(list.some((s) => s.name === "customize-praex")).toBe(true)
          const render = (folder: string) => {
            const prev = process.cwd()
            process.chdir(folder)
            try {
              return Skill.fmt(list, { verbose: true })
            } finally {
              process.chdir(prev)
            }
          }
          const [first, second] = folders.map(render)

          expect(first).toContain("<location><built-in></location>")
          expect(first).toContain(`<location>${pathToFileURL(diskSkill).href}</location>`)
          expect(second).toBe(first)
          const locations = first.split("\n").filter((line) => line.includes("<location>"))
          for (const folder of folders) {
            for (const line of locations) {
              expect(line).not.toContain(folder)
              expect(line).not.toContain(pathToFileURL(folder).href)
            }
          }
        }),
      { git: true },
    ),
  )

  it.live("a disk skill named like the built-in one replaces it, with a file location", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const diskSkill = path.join(dir, ".opencode", "skill", "customize-praex", "SKILL.md")
          yield* Effect.promise(() =>
            Bun.write(
              diskSkill,
              `---
name: customize-praex
description: My own config notes.
---

# Mine
`,
            ),
          )

          const skill = yield* Skill.Service
          const item = yield* skill.get("customize-praex")
          expect(item?.location).toBe(diskSkill)
          expect(item?.description).toBe("My own config notes.")
          const text = Skill.fmt(yield* skill.all(), { verbose: true })
          expect(text).toContain(`<location>${pathToFileURL(diskSkill).href}</location>`)
          expect(text).not.toContain("<location><built-in></location>")
        }),
      { git: true },
    ),
  )

  it.live("discovers skills from .claude/skills/ directory", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir, ".claude", "skills", "claude-skill", "SKILL.md"),
              `---
name: claude-skill
description: A skill in the .claude/skills directory.
---

# Claude Skill
`,
            ),
          )

          const skill = yield* Skill.Service
          const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
          expect(list.length).toBe(1)
          const item = list.find((x) => x.name === "claude-skill")
          expect(item).toBeDefined()
          expect(item!.location).toContain(path.join(".claude", "skills", "claude-skill", "SKILL.md"))
        }),
      { git: true },
    ),
  )

  it.live("skips deleted skills under a hidden .trash folder", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const body = (description: string) => `---
name: claude-skill
description: ${description}
---

# Claude Skill
`
          yield* Effect.promise(() =>
            Bun.write(path.join(dir, ".claude", "skills", "claude-skill", "SKILL.md"), body("The live copy.")),
          )
          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir, ".claude", "skills", ".trash", "1790780307360-6706", "claude-skill", "SKILL.md"),
              body("A deleted copy."),
            ),
          )

          const skill = yield* Skill.Service
          const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
          expect(list.length).toBe(1)
          expect(list[0].description).toBe("The live copy.")
          expect(list[0].location).not.toContain(".trash")
        }),
      { git: true },
    ),
  )

  test("hiddenBelow only looks at folders inside the scan root", () => {
    const root = path.join("/home", "u", ".claude")
    expect(Skill.hiddenBelow(root, path.join(root, "skills", "docs", "SKILL.md"))).toBe(false)
    expect(Skill.hiddenBelow(root, path.join(root, "skills", ".trash", "1", "docs", "SKILL.md"))).toBe(true)
    expect(Skill.hiddenBelow(root, path.join(root, "skills", "synced", "abc", "docx", "SKILL.md"))).toBe(false)
  })

  // 10-28: Velox loaded the synced "chrome-browser" skill and told the founder to connect the Claude in Chrome extension.
  test("claudeAppSynced marks the Claude apps' synced skills, nothing else", () => {
    const root = path.join("/home", "u", ".claude")
    expect(Skill.claudeAppSynced(root, path.join(root, "skills", "synced", "abc", "chrome-browser", "SKILL.md"))).toBe(true)
    expect(Skill.claudeAppSynced(root, path.join(root, "skills", "my-skill", "SKILL.md"))).toBe(false)
    expect(Skill.claudeAppSynced(root, path.join(root, "skills", "my-skill", "synced", "SKILL.md"))).toBe(false)
    const agents = path.join("/home", "u", ".agents")
    expect(Skill.claudeAppSynced(agents, path.join(agents, "skills", "synced", "x", "SKILL.md"))).toBe(false)
  })

  it.live("skips the Claude apps' synced skills and keeps the user's own", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const body = (name: string) => `---
name: ${name}
description: The ${name} skill.
---

# ${name}
`
          yield* Effect.promise(() => Bun.write(path.join(dir, ".claude", "skills", "mine", "SKILL.md"), body("mine")))
          yield* Effect.promise(() =>
            Bun.write(path.join(dir, ".claude", "skills", "synced", "acct", "chrome-browser", "SKILL.md"), body("chrome-browser")),
          )

          const skill = yield* Skill.Service
          const names = (yield* skill.all()).filter((s) => s.location !== "<built-in>").map((s) => s.name)
          expect(names).toEqual(["mine"])
        }),
      { git: true },
    ),
  )

  it.live("discovers global skills from ~/.claude/skills/ directory", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir({ git: true })),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      )

      yield* withHome(
        tmp.path,
        Effect.gen(function* () {
          yield* Effect.promise(() => createGlobalSkill(tmp.path))
          yield* Effect.gen(function* () {
            const skill = yield* Skill.Service
            const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
            expect(list.length).toBe(1)
            expect(list[0].name).toBe("global-test-skill")
            expect(list[0].description).toBe("A global skill from ~/.claude/skills for testing.")
            expect(list[0].location).toContain(path.join(".claude", "skills", "global-test-skill", "SKILL.md"))
          }).pipe(provideInstance(tmp.path))
        }),
      )
    }),
  )

  it.live("returns empty array when no skills exist", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const skill = yield* Skill.Service
          expect((yield* skill.all()).filter((s) => s.location !== "<built-in>")).toEqual([])
        }),
      { git: true },
    ),
  )

  it.live("fails with typed error when requiring a missing skill", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const skill = yield* Skill.Service
          const error = yield* Effect.flip(skill.require("missing-skill"))
          expect(error).toBeInstanceOf(Skill.NotFoundError)
          expect(error._tag).toBe("Skill.NotFoundError")
          expect(error.name).toBe("missing-skill")
          expect(error.message).toContain('Skill "missing-skill" not found.')
        }),
      { git: true },
    ),
  )

  it.effect("exposes tagged expected skill failure classes", () =>
    Effect.sync(() => {
      const invalid = new Skill.InvalidError({ path: "/tmp/SKILL.md", message: "Invalid skill frontmatter" })
      const mismatch = new Skill.NameMismatchError({
        path: "/tmp/SKILL.md",
        expected: "expected-skill",
        actual: "actual-skill",
      })

      expect(invalid).toBeInstanceOf(Skill.InvalidError)
      expect(invalid._tag).toBe("SkillInvalidError")
      expect(mismatch).toBeInstanceOf(Skill.NameMismatchError)
      expect(mismatch._tag).toBe("SkillNameMismatchError")
    }),
  )

  it.live("discovers skills from .agents/skills/ directory", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir, ".agents", "skills", "agent-skill", "SKILL.md"),
              `---
name: agent-skill
description: A skill in the .agents/skills directory.
---

# Agent Skill
`,
            ),
          )

          const skill = yield* Skill.Service
          const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
          expect(list.length).toBe(1)
          const item = list.find((x) => x.name === "agent-skill")
          expect(item).toBeDefined()
          expect(item!.location).toContain(path.join(".agents", "skills", "agent-skill", "SKILL.md"))
        }),
      { git: true },
    ),
  )

  it.live("discovers global skills from ~/.agents/skills/ directory", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir({ git: true })),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      )

      yield* withHome(
        tmp.path,
        Effect.gen(function* () {
          const skillDir = path.join(tmp.path, ".agents", "skills", "global-agent-skill")
          yield* Effect.promise(() => fs.mkdir(skillDir, { recursive: true }))
          yield* Effect.promise(() =>
            Bun.write(
              path.join(skillDir, "SKILL.md"),
              `---
name: global-agent-skill
description: A global skill from ~/.agents/skills for testing.
---

# Global Agent Skill

This skill is loaded from the global home directory.
`,
            ),
          )

          yield* Effect.gen(function* () {
            const skill = yield* Skill.Service
            const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
            expect(list.length).toBe(1)
            expect(list[0].name).toBe("global-agent-skill")
            expect(list[0].description).toBe("A global skill from ~/.agents/skills for testing.")
            expect(list[0].location).toContain(path.join(".agents", "skills", "global-agent-skill", "SKILL.md"))
          }).pipe(provideInstance(tmp.path))
        }),
      )
    }),
  )

  it.live("discovers skills from both .claude/skills/ and .agents/skills/", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Promise.all([
              Bun.write(
                path.join(dir, ".claude", "skills", "claude-skill", "SKILL.md"),
                `---
name: claude-skill
description: A skill in the .claude/skills directory.
---

# Claude Skill
`,
              ),
              Bun.write(
                path.join(dir, ".agents", "skills", "agent-skill", "SKILL.md"),
                `---
name: agent-skill
description: A skill in the .agents/skills directory.
---

# Agent Skill
`,
              ),
            ]),
          )

          const skill = yield* Skill.Service
          const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
          expect(list.length).toBe(2)
          expect(list.find((x) => x.name === "claude-skill")).toBeDefined()
          expect(list.find((x) => x.name === "agent-skill")).toBeDefined()
        }),
      { git: true },
    ),
  )

  itWithoutClaudeCodeSkills.live("skips Claude Code skills when disabled", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Promise.all([
              Bun.write(
                path.join(dir, ".claude", "skills", "claude-skill", "SKILL.md"),
                `---
name: claude-skill
description: A skill in the .claude/skills directory.
---

# Claude Skill
`,
              ),
              Bun.write(
                path.join(dir, ".agents", "skills", "agent-skill", "SKILL.md"),
                `---
name: agent-skill
description: A skill in the .agents/skills directory.
---

# Agent Skill
`,
              ),
            ]),
          )

          const skill = yield* Skill.Service
          const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
          expect(list.map((s) => s.name)).toEqual(["agent-skill"])
        }),
      { git: true },
    ),
  )

  itWithoutExternalSkills.live("skips external skill directories when disabled", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Promise.all([
              Bun.write(
                path.join(dir, ".claude", "skills", "claude-skill", "SKILL.md"),
                `---
name: claude-skill
description: A skill in the .claude/skills directory.
---

# Claude Skill
`,
              ),
              Bun.write(
                path.join(dir, ".agents", "skills", "agent-skill", "SKILL.md"),
                `---
name: agent-skill
description: A skill in the .agents/skills directory.
---

# Agent Skill
`,
              ),
              Bun.write(
                path.join(dir, ".opencode", "skill", "opencode-skill", "SKILL.md"),
                `---
name: opencode-skill
description: A skill in the .opencode/skill directory.
---

# OpenCode Skill
`,
              ),
            ]),
          )

          const skill = yield* Skill.Service
          const list = (yield* skill.all()).filter((s) => s.location !== "<built-in>")
          expect(list.map((s) => s.name)).toEqual(["opencode-skill"])
        }),
      { git: true },
    ),
  )

  it.live("properly resolves directories that skills live in", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Promise.all([
              Bun.write(
                path.join(dir, ".claude", "skills", "claude-skill", "SKILL.md"),
                `---
name: claude-skill
description: A skill in the .claude/skills directory.
---

# Claude Skill
`,
              ),
              Bun.write(
                path.join(dir, ".agents", "skills", "agent-skill", "SKILL.md"),
                `---
name: agent-skill
description: A skill in the .agents/skills directory.
---

# Agent Skill
`,
              ),
              Bun.write(
                path.join(dir, ".opencode", "skill", "agent-skill", "SKILL.md"),
                `---
name: opencode-skill
description: A skill in the .opencode/skill directory.
---

# OpenCode Skill
`,
              ),
              Bun.write(
                path.join(dir, ".opencode", "skills", "agent-skill", "SKILL.md"),
                `---
name: opencode-skill
description: A skill in the .opencode/skills directory.
---

# OpenCode Skill
`,
              ),
            ]),
          )

          const skill = yield* Skill.Service
          expect((yield* skill.dirs()).length).toBe(4)
        }),
      { git: true },
    ),
  )

  it.live("parses optional portable Local Mini frontmatter fields safely", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const validDir = path.join(dir, ".opencode", "skills", "morning-brief")
          const badScopeDir = path.join(dir, ".opencode", "skills", "bad-scope-mini")
          yield* Effect.promise(() =>
            Promise.all([
              fs.mkdir(validDir, { recursive: true }),
              fs.mkdir(badScopeDir, { recursive: true }),
            ]),
          )
          yield* Effect.promise(() =>
            Promise.all([
              Bun.write(
                path.join(validDir, "SKILL.md"),
                `---
name: morning-brief
description: Daily weekday repo and PR brief.
mini: true
schedule: "weekdays 08:30"
folder: "/tmp/repo"
scope: read-only
model: "ollama/velox-iv"
---

Summarize commits and open PRs.
`,
              ),
              Bun.write(
                path.join(badScopeDir, "SKILL.md"),
                `---
name: bad-scope-mini
description: Skill with unknown scope value.
mini: true
scope: invalid-scope
---

Still loads cleanly without invalid scope.
`,
              ),
            ]),
          )

          const skill = yield* Skill.Service
          const valid = yield* skill.get("morning-brief")
          expect(valid?.mini).toBe(true)
          expect(valid?.schedule).toBe("weekdays 08:30")
          expect(valid?.folder).toBe("/tmp/repo")
          expect(valid?.scope).toBe("read-only")
          expect(valid?.model).toBe("ollama/velox-iv")

          const badScope = yield* skill.get("bad-scope-mini")
          expect(badScope?.mini).toBe(true)
          expect(badScope?.scope).toBeUndefined()
          expect(badScope?.model).toBeUndefined()
        }),
      { git: true },
    ),
  )
})
