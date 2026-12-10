// 10 Dec: an ask inside a subagent used to wait forever in a non-interactive `praex run` (only the top session's asks
// were answered), so a scheduled run sat until its 60 minute kill. Real CLI process against the test LLM: the model
// starts a subagent, the subagent reads a file outside the project (an external_directory ask). The ask must be
// refused like a top-level one, reported as permission.refused, and the run must finish.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { cliIt } from "../../lib/cli-process"

const OUTSIDE = process.platform === "win32" ? "C:\\Windows\\win.ini" : "/etc/hostname"

describe("praex run answers asks inside subagents", () => {
  cliIt.concurrent(
    "a subagent's ask is refused, reported, and the run finishes",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.tool("task", { description: "read a file", prompt: "read the file", subagent_type: "general" })
        yield* llm.tool("read", { filePath: OUTSIDE })
        yield* llm.text("sub done")
        yield* llm.text("all done")
        const result = yield* opencode.run("start a subagent", { format: "json", timeoutMs: 45_000 })
        opencode.expectExit(result, 0)
        const events = opencode.parseJsonEvents(result.stdout)
        const refused = events.filter((e) => e.type === "permission.refused")
        expect(refused).toEqual([
          expect.objectContaining({ permission: "external_directory", kind: "asked" }),
        ])
        expect(events.some((e) => e.type === "text" && (e.part as { text?: string })?.text === "all done")).toBe(true)
      }),
    60_000,
  )

  cliIt.concurrent(
    "in a scheduled run a subagent's ask and its refused outward command are both reported",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.tool("task", { description: "push", prompt: "push the branch", subagent_type: "general" })
        yield* llm.tool("read", { filePath: OUTSIDE })
        yield* llm.tool("bash", { command: "git -C . push origin HEAD", description: "push" })
        yield* llm.text("sub done")
        yield* llm.text("all done")
        const result = yield* opencode.run("start a subagent", {
          format: "json",
          timeoutMs: 45_000,
          env: { PRAEX_SESSION_SOURCE: "schedule:nightly" },
        })
        opencode.expectExit(result, 0)
        const refused = opencode.parseJsonEvents(result.stdout).filter((e) => e.type === "permission.refused")
        expect(refused).toEqual([
          expect.objectContaining({ permission: "external_directory", kind: "asked" }),
          expect.objectContaining({ permission: "bash", patterns: ["git -C . push origin HEAD"], kind: "denied" }),
        ])
      }),
    60_000,
  )

  cliIt.concurrent(
    "a refused command inside a subagent is counted (no ask involved)",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.tool("task", { description: "push", prompt: "push the branch", subagent_type: "general" })
        yield* llm.tool("bash", { command: "env git push", description: "push" })
        yield* llm.text("sub done")
        yield* llm.text("all done")
        const result = yield* opencode.run("start a subagent", {
          format: "json",
          timeoutMs: 45_000,
          env: { PRAEX_SESSION_SOURCE: "schedule:nightly" },
        })
        opencode.expectExit(result, 0)
        const refused = opencode.parseJsonEvents(result.stdout).filter((e) => e.type === "permission.refused")
        expect(refused).toEqual([expect.objectContaining({ permission: "bash", patterns: ["env git push"], kind: "denied" })])
      }),
    60_000,
  )
})
