import { describe, expect, test } from "bun:test"
import { CheckpointLists } from "../../src/session/checkpoint-lists"

const child = (id: string, status: "running" | "idle", extra: Partial<CheckpointLists.Subagent> = {}) => ({
  id,
  status,
  ...extra,
})

describe("checkpoint lists (subagent ids kept across compaction)", () => {
  test("running children come first, then the newest idle ones, capped", () => {
    // newest first, as SessionCompaction passes them
    const idle = Array.from({ length: 15 }, (_, i) => child(`ses_idle${i}`, "idle"))
    const running = [child("ses_run1", "running"), child("ses_run2", "running")]
    const picked = CheckpointLists.pick([idle[0], running[0], ...idle.slice(1), running[1]])
    expect(picked.slice(0, 2).map((x) => x.id)).toEqual(["ses_run1", "ses_run2"])
    expect(picked.filter((x) => x.status === "idle").map((x) => x.id)).toEqual(
      idle.slice(0, CheckpointLists.MAX_IDLE).map((x) => x.id),
    )
    const many = Array.from({ length: 30 }, (_, i) => child(`ses_r${i}`, "running"))
    expect(CheckpointLists.pick(many)).toHaveLength(CheckpointLists.MAX)
  })

  test("titles and commands become one clean line, without tags", () => {
    const [entry] = CheckpointLists.pick([
      child("ses_a", "idle", { agent: "explore", title: "Find <b>the</b>\n  config   loader" + "x".repeat(200) }),
    ])
    expect(entry.title?.startsWith("Find bthe/b config loader")).toBe(true)
    expect(entry.title!.length).toBeLessThanOrEqual(120)
    // an emoji on the cut is kept whole or dropped, never split into half a surrogate pair
    const [emoji] = CheckpointLists.pick([child("ses_e", "idle", { title: "x".repeat(118) + "😀😀😀" })])
    expect(emoji.title!.isWellFormed()).toBe(true)
    const [cmd] = CheckpointLists.commands([{ pid: 7, command: "bun run dev\n  --port 3000", log: "/tmp/x" }])
    expect(cmd.command).toBe("bun run dev --port 3000")
  })

  test("format lists ids with agent and status, and commands with pid and output file", () => {
    const text = CheckpointLists.format({
      subagents: [
        { id: "ses_run", agent: "explore", title: "Find the config loader", status: "running" },
        { id: "ses_idle", status: "idle" },
      ],
      commands: [{ pid: 4242, command: "bun run dev", log: "/tmp/tool-output/abc" }],
    })
    expect(text).toContain(CheckpointLists.NOTE)
    expect(text).toContain("<subagents>\n- ses_run (explore, running): Find the config loader\n- ses_idle (idle)\n</subagents>")
    expect(text).toContain("<background-commands>\n- pid 4242: bun run dev (output: /tmp/tool-output/abc)\n</background-commands>")
    expect(CheckpointLists.format({ subagents: [], commands: [] })).toBe("")
  })

  test("read takes only well formed entries, strip removes only our key", () => {
    const key = CheckpointLists.METADATA_KEY
    expect(CheckpointLists.read(undefined)).toBeUndefined()
    expect(CheckpointLists.read({ [key]: "damaged" })).toBeUndefined()
    expect(CheckpointLists.read({ [key]: { subagents: [{ id: 1 }], commands: [{ pid: "x" }] } })).toBeUndefined()
    expect(
      CheckpointLists.read({ [key]: { subagents: [{ id: "ses_a", status: "idle" }, { id: "bad" }], commands: [] } }),
    ).toEqual({ subagents: [{ id: "ses_a", status: "idle" }], commands: [] })
    const stripped: Record<string, unknown> | undefined = CheckpointLists.strip({ [key]: {}, anthropic: { signature: "s" } })
    expect(stripped).toEqual({ anthropic: { signature: "s" } })
    expect(CheckpointLists.strip({ [key]: {} })).toBeUndefined()
    const other = { anthropic: { signature: "s" } }
    expect(CheckpointLists.strip(other)).toBe(other)
    expect(CheckpointLists.strip(undefined)).toBeUndefined()
  })
})
