import { beforeEach, describe, expect } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Agent } from "@/agent/agent"
import { getMemory, listMemories, setMemoryPinned, upsertMemory } from "@/pulse/memory"
import { INDEX_MAX_LINES } from "@/pulse/memory-tidy"
import { Memory } from "@/session/memory"
import { MessageID, SessionID } from "@/session/schema"
import { MemoryTool } from "@/tool/memory"
import * as Tool from "@/tool/tool"
import * as Truncate from "@/tool/truncate"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.buildLayer(LayerNode.group([Agent.node, Truncate.node, FSUtil.node])))

let asks: string[] = []
beforeEach(() => {
  asks = []
  fs.rmSync(Memory.dir, { recursive: true, force: true })
})

const ctx: Tool.Context<any> = {
  sessionID: SessionID.make("ses_memory_test"),
  messageID: MessageID.make("msg_memory_test"),
  agent: "build",
  abort: new AbortController().signal,
  messages: [],
  metadata: () => Effect.void,
  ask: (req) => Effect.sync(() => void asks.push(...req.patterns)),
}
const call = (params: Parameters<Tool.InferDef<typeof MemoryTool>["execute"]>[0]) =>
  Effect.gen(function* () {
    const tool = yield* Tool.init(yield* MemoryTool)
    return yield* tool.execute(params, ctx)
  })
const index = () => fs.readFileSync(Memory.indexPath, "utf8")

describe("memory tool", () => {
  it.instance("saves a fact, lists it, reads it back and forgets it", () =>
    Effect.gen(function* () {
      const saved = yield* call({ action: "remember", title: "Deploy: day", content: "Deploys go out on Tuesday" })
      expect(saved.output).toBe('Saved memory "Deploy: day" → deploy-day.md')
      expect(index()).toBe("# Memory\n- [Deploy: day](deploy-day.md)\n")
      expect((yield* call({ action: "recall" })).output).toContain("deploy-day.md")
      expect((yield* call({ action: "recall", slug: "deploy-day" })).output).toContain("Deploys go out on Tuesday")
      expect(getMemory("deploy-day")).toMatchObject({ title: "Deploy: day", source: "learned" })
      yield* call({ action: "forget", slug: "deploy-day" })
      expect(index()).not.toContain("deploy-day")
      expect(listMemories()).toEqual([])
      expect(asks).toEqual(["remember:deploy-day", "forget:deploy-day"])
    }),
  )

  it.instance("tells the model which saved memories the new one may replace", () =>
    Effect.gen(function* () {
      yield* call({ action: "remember", title: "Deploy day", content: "Deploys go out on Tuesday" })
      yield* call({ action: "remember", title: "Answer style", content: "Prefers short answers" })
      const result = yield* call({ action: "remember", title: "Release weekday", content: "Deploys go out on Friday now" })
      expect(result.output).toContain("- deploy-day: Deploys go out on Tuesday")
      expect(result.output).not.toContain("answer-style")
      expect(result.output).toContain('action "forget"')
      // it only points at them; removing one is the model's call, with the usual approval
      expect(getMemory("deploy-day")?.content).toBe("Deploys go out on Tuesday")
    }),
  )

  it.instance("does not save the same fact twice", () =>
    Effect.gen(function* () {
      yield* call({ action: "remember", title: "Deploy day", content: "Deploys go out on Tuesday" })
      const again = yield* call({ action: "remember", title: "Release day", content: "deploys go out on tuesday." })
      expect(again.output).toBe('Already saved as "Deploy day" (deploy-day.md). Nothing to add.')
      expect(asks).toEqual(["remember:deploy-day"])
      expect(listMemories()).toHaveLength(1)
    }),
  )

  it.instance("refuses to replace without overwrite, and an update keeps the pin", () =>
    Effect.gen(function* () {
      yield* call({ action: "remember", title: "Deploy day", content: "Deploys go out on Tuesday" })
      setMemoryPinned("deploy-day", true)
      const refused = yield* call({ action: "remember", title: "Deploy day", content: "Deploys go out on Friday" })
      expect(refused.output).toContain("without overwrite=true")
      const updated = yield* call({ action: "remember", title: "Deploy day", content: "Deploys go out on Friday", overwrite: true })
      expect(updated.output).toStartWith('Updated memory "Deploy day"')
      expect(getMemory("deploy-day")).toMatchObject({ content: "Deploys go out on Friday", pinned: true })
      expect(asks.at(-1)).toBe("overwrite:deploy-day")
    }),
  )

  it.instance("titles without Latin letters get their own files", () =>
    Effect.gen(function* () {
      yield* call({ action: "remember", title: "会議", content: "会議は火曜日です" })
      yield* call({ action: "remember", title: "言語", content: "返事は日本語で" })
      expect(listMemories().map((item) => item.title).toSorted()).toEqual(["会議", "言語"])
      const slug = listMemories().find((item) => item.title === "会議")!.slug
      expect(slug).toMatch(/^memory-[0-9a-f]{8}$/)
      expect((yield* call({ action: "recall", slug })).output).toContain("火曜日")
    }),
  )

  it.instance("saving tidies the folder: exact copies archived, dead lines dropped", () =>
    Effect.gen(function* () {
      upsertMemory({ title: "Copy one", content: "Uses vim", updatedAt: "2026-01-01T00:00:00.000Z" })
      upsertMemory({ title: "Copy two", content: "uses vim", updatedAt: "2026-02-01T00:00:00.000Z" })
      fs.appendFileSync(Memory.indexPath, "- [Gone](gone.md)\n")
      yield* call({ action: "remember", title: "Deploy day", content: "Deploys go out on Tuesday" })
      expect(index()).toBe("# Memory\n- [Copy two](copy-two.md)\n- [Deploy day](deploy-day.md)\n")
      expect(fs.existsSync(path.join(Memory.dir, "archive", "copy-one.md"))).toBe(true)
    }),
  )

  it.instance("forgetting something that is not there says so", () =>
    Effect.gen(function* () {
      expect((yield* call({ action: "forget", slug: "nothing" })).output).toBe("No memory found: nothing")
      expect(asks).toEqual([])
      expect(fs.existsSync(Memory.fileFor("nothing"))).toBe(false)
    }),
  )

  it.instance("the prompt gets a short index whole and a very long one cut", () =>
    Effect.gen(function* () {
      expect(yield* Memory.system()).toBeUndefined()
      upsertMemory({ title: "Deploy day", content: "Deploys go out on Tuesday" })
      expect(yield* Memory.system()).toContain("<memory-index>\n# Memory\n- [Deploy day](deploy-day.md)\n</memory-index>")
      fs.writeFileSync(Memory.indexPath, Array.from({ length: 500 }, (_, i) => `- [m${i}](m${i}.md)`).join("\n"))
      const long = (yield* Memory.system())!
      expect(long).toContain(`(${INDEX_MAX_LINES - 1}.md)`.replace("(", "(m"))
      expect(long).not.toContain(`(m${INDEX_MAX_LINES}.md)`)
      expect(long).toContain("300 more lines")
    }),
  )
})
