// Subprocess integration tests for `opencode run` (non-interactive mode).
// These exercise the real CLI binary against a TestLLMServer running in the
// same process. See `test/lib/cli-process.ts` for the harness — each test uses
// `opencode.run(message, opts?)` to spawn `bun src/index.ts run ...` with
// `OPENCODE_CONFIG_CONTENT` providing the test provider config inline.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { Fence } from "../../../src/tool/fence"
import { cliIt } from "../../lib/cli-process"
import { testProviderConfig } from "../../lib/test-provider"

describe("opencode run (non-interactive subprocess)", () => {
  // Happy path: prompt completes, output reaches stdout, process exits 0.
  // If this fails, all the others likely will too — debug here first.
  cliIt.concurrent(
    "exits 0 and writes the response to stdout on a successful prompt",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("hello from the test llm")
        const result = yield* opencode.run("say hi")
        opencode.expectExit(result, 0)
        expect(result.stdout).toContain("hello from the test llm")
      }),
    60_000,
  )

  // Regression for #27371: an unknown model used to hang the process forever
  // waiting on a session.status === idle event that never arrived. The fix
  // makes the SDK call surface an error promptly so the process exits nonzero.
  // We assert nonzero exit AND wall-clock under the harness timeout — a hang
  // would expire the timeout and produce a different (signal-killed) failure.
  cliIt.concurrent(
    "exits nonzero promptly when the model is unknown (regression for #27371)",
    ({ opencode }) =>
      Effect.gen(function* () {
        const result = yield* opencode.run("say hi", {
          model: "test/nonexistent-model",
          timeoutMs: 15_000,
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.durationMs).toBeLessThan(15_000)
      }),
    30_000,
  )

  // The loop guard refuses the third identical call with advice. That refusal used to end the run
  // before the model could read it; nobody is watching a headless run, so it has to carry on.
  cliIt.concurrent(
    "a repeated call gets the loop guard's advice and the run goes on",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        for (let i = 0; i < 3; i++) yield* llm.tool("glob", { pattern: "*.nothing-here" })
        yield* llm.text("found another way")
        const result = yield* opencode.run("look for the file", { timeoutMs: 40_000 })
        opencode.expectExit(result, 0)
        expect(result.stdout).toContain("found another way")
        const sent = JSON.stringify((yield* llm.inputs).at(-1))
        expect(sent).toContain("Stopped a repeating tool-call loop")
      }),
    60_000,
  )

  cliIt.concurrent(
    "with PRAEX_LOOP_FACTS=1 the advice says what repeated",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        for (let i = 0; i < 3; i++) yield* llm.tool("glob", { pattern: "*.nothing-here" })
        yield* llm.text("found another way")
        const result = yield* opencode.run("look for the file", { timeoutMs: 40_000, env: { PRAEX_LOOP_FACTS: "1" } })
        opencode.expectExit(result, 0)
        expect(result.stdout).toContain("found another way")
        const sent = JSON.stringify((yield* llm.inputs).at(-1))
        expect(sent).toContain("This call ran 3 times in your last 3 calls, with the same output each time")
        expect(sent).toContain("no edit in this turn yet")
        expect(sent).not.toContain("edit the root cause directly")
      }),
    60_000,
  )

  // "advisor": the working model asks a second model, which gets the conversation as text and no tools.
  cliIt.concurrent(
    "the working model can ask the advisor, three times at most",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        const config = testProviderConfig(llm.url)
        const models = config.provider.test.models as Record<string, object>
        models["strong-model"] = { ...models["test-model"], id: "strong-model", name: "Strong Model" }
        const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, advisor: "test/strong-model" }) }
        const from = (model: string) => (hit: { body: Record<string, unknown> }) => hit.body.model === model
        const names = (input: Record<string, unknown>) =>
          ((input.tools ?? []) as { function: { name: string } }[]).map((item) => item.function.name)

        for (let i = 1; i <= 4; i++) yield* llm.toolMatch(from("test-model"), "advisor", { question: `question ${i}` })
        for (let i = 1; i <= 3; i++) yield* llm.textMatch(from("strong-model"), `<think>hm</think>advice ${i}`)
        yield* llm.textMatch(from("test-model"), "all done")
        const result = yield* opencode.run("fix the parser", { timeoutMs: 40_000, env })
        opencode.expectExit(result, 0)
        expect(result.stdout).toContain("all done")

        const inputs = yield* llm.inputs
        const asked = inputs.filter((input) => input.model === "strong-model")
        expect(asked).toHaveLength(3)
        const second = JSON.stringify(asked[1]!.messages)
        expect(second).toContain("## User\\nfix the parser")
        expect(second).toContain("The model asks you: question 2")
        expect(second).toContain("advice 1")
        for (const input of asked) expect(names(input)).toEqual([])

        const worker = inputs.filter((input) => input.model === "test-model" && names(input).includes("bash"))
        expect(names(worker[0]!)).toContain("advisor")
        const last = JSON.stringify(worker.at(-1)!.messages)
        for (const answer of ["advice 1", "advice 2", "advice 3", "You already asked 3 times"]) expect(last).toContain(answer)
        expect(last).not.toContain("<think>")
      }),
    60_000,
  )

  cliIt.concurrent(
    "an advisor that fails does not stop the work, and without one the tool is not there",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...testProviderConfig(llm.url), advisor: "test/missing" }) }
        yield* llm.tool("advisor", {})
        yield* llm.text("done anyway")
        const failed = yield* opencode.run("fix the parser", { timeoutMs: 40_000, env })
        opencode.expectExit(failed, 0)
        expect(failed.stdout).toContain("done anyway")
        expect(JSON.stringify((yield* llm.inputs).at(-1))).toContain("No advice this time")

        yield* llm.text("plain")
        const before = (yield* llm.inputs).length
        opencode.expectExit(yield* opencode.run("fix the parser", { timeoutMs: 40_000 }), 0)
        expect(JSON.stringify((yield* llm.inputs).slice(before))).not.toContain("advisor")
      }),
    90_000,
  )

  // "sandbox": "auto": a headless run works inside the fence and cannot leave it, unless the user said it may.
  if (Fence.ready())
    cliIt.concurrent(
      "with PRAEX_SANDBOX=auto commands run fenced and a way out is refused",
      ({ llm, opencode }) =>
        Effect.gen(function* () {
          const devices = "echo devices=$(grep -c : /proc/net/dev)"
          const ask = (extra: object) => llm.tool("bash", { command: devices, description: "Count network devices", ...extra })
          const results = (input: unknown) =>
            JSON.stringify(input).match(/devices=\d+|prevents you from using this specific tool call/g) ?? []

          yield* ask({})
          yield* ask({ outside: true })
          yield* ask({ background: true })
          yield* llm.text("done")
          const kept = yield* opencode.run("count the devices", { timeoutMs: 40_000, env: { PRAEX_SANDBOX: "auto" } })
          opencode.expectExit(kept, 0)
          expect(kept.stdout).toContain("done")
          expect(results((yield* llm.inputs).at(-1))).toEqual([
            "devices=1",
            "prevents you from using this specific tool call",
            "prevents you from using this specific tool call",
          ])

          yield* ask({ outside: true })
          yield* llm.text("done")
          const free = yield* opencode.run("count the devices", {
            timeoutMs: 40_000,
            env: { PRAEX_SANDBOX: "auto" },
            extraArgs: ["--dangerously-skip-permissions"],
          })
          opencode.expectExit(free, 0)
          const devicesHere = readFileSync("/proc/net/dev", "utf8").split("\n").filter((line) => line.includes(":")).length
          expect(results((yield* llm.inputs).at(-1))).toEqual([`devices=${devicesHere}`])
        }),
      90_000,
    )

  // Locks in the current behavior: when the LLM stream errors mid-response
  // (the prompt was accepted, then the upstream provider failed), opencode
  // emits a session.error event and the process exits 0 today.
  //
  // This is debatable — a future cleanup might flip it to exit 1. If you're
  // changing this expectation, do it deliberately and say so in the PR.
  cliIt.concurrent(
    "mid-stream LLM error still exits 0 today (contract lock-in)",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.fail("upstream provider exploded mid-stream")
        const result = yield* opencode.run("trigger midstream error", { timeoutMs: 30_000 })
        expect(result.exitCode).toBe(0)
      }),
    60_000,
  )

  // --format json puts one JSON object per line on stdout for each emitted
  // event. Consumers (CI scripts, tooling) parse this stream. Asserts the
  // shape so a future event-emit change has to update this expectation.
  cliIt.concurrent(
    "--format json emits parseable line-delimited JSON to stdout",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("structured output")
        const result = yield* opencode.run("say hi", { format: "json" })
        opencode.expectExit(result, 0)

        const events = opencode.parseJsonEvents(result.stdout)
        expect(events.length).toBeGreaterThan(0)
        for (const evt of events) {
          expect(typeof evt.type).toBe("string")
          expect(typeof evt.sessionID).toBe("string")
        }
        // At least one `text` event should appear with the LLM's response.
        const text = events.find((e) => e.type === "text")
        expect(text).toBeDefined()
      }),
    60_000,
  )
})
