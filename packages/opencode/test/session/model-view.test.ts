// What the model sees, pinned: the system text, the tool list, the message layout and the request options, for one
// scripted session per prompt family, plus three properties that keep the model server's cached prompt prefix
// growing turn after turn.
//
// WHEN A SNAPSHOT IN __snapshots__/model-view.test.ts.snap CHANGES: read the diff as a prompt change. Every changed
// line is something the model now reads differently (its instructions, a tool's wording or schema, where a message
// sits, a sampling or token setting). Accept it with `bun test test/session/model-view.test.ts -u` only when the
// change is intended, and say in the commit message what the model sees differently.
//
// The session: production layers (SessionPrompt.defaultLayer) on a temp git project, provider `test` pointed at the
// fake LLM server (test/lib/llm-server.ts) on loopback.
//   turn 1  user message; the model calls `read` on note.txt and gets the file back
//   turn 2  the model replies with text
//   turn 3  a second user message; the model replies
// The three requests compared are (1) the first one after the first user message, (2) the one that carries the tool
// result, (3) the first one after the second user message. Session title requests are left out.
//
// Prompt families: the system prompt file is picked by model id (src/session/system.ts provider()). `faber-test`
// matches isPraexModel and gets prompt/praex.txt, as Velox, Faber and Lucia do; `test-model` gets prompt/default.txt.
// The praex-cloud provider itself is not used (its config hook fetches the gateway's model list), so this test does
// not pin what it adds: the websearch tool (on for provider ids that start with "praex"), the "praex-cloud/<id>"
// model line, and its models' own settings (output limit, thinking variants, image input).
//
// Fixed inputs, so the snapshots do not depend on the machine: the project holds a one-line AGENTS.md and note.txt,
// and the config pins `shell: "bash"` (the bash tool description names the shell, which otherwise follows $SHELL).
// The tool list also follows runtime flags (OPENCODE_CLIENT, OPENCODE_ENABLE_*, OPENCODE_EXPERIMENTAL_*): run with
// none of them set, as CI does.
//
// Normalized in the snapshots only, each an exact known value replaced everywhere it occurs, nothing else masked:
//   <project>   the temp project folder (realpath), e.g. in the env block and the read tool's path
//   <home>      the test home folder (OPENCODE_TEST_HOME from test/preload.ts); not in the requests today
//   <date>      "Today's date: <date>", new Date().toDateString() at the start and at the end of the session
//   <platform>  "Platform: <platform>" in the env block and "OS: <platform>, Shell:" in the bash tool description
//   <version>   the CLI version in its "praex/<version>" form (InstallationVersion is "local" under bun test); today it
//               is sent only in the User-Agent header, never in a request body
//   <id>        the session id and every message and part id of the session; none is in the requests today
// The three properties compare the request bodies as received, with no normalization: each body part is compared as
// JSON.stringify of the parsed body, which keeps every string and the key order exactly (only the wire's JSON
// spelling, such as whitespace and escapes, is not compared; the server decodes it before the model reads anything).
import { beforeAll, describe, expect, test } from "bun:test"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Effect, Layer } from "effect"
import * as TestConsole from "effect/testing/TestConsole"
import fs from "fs/promises"
import path from "path"
import { Session } from "@/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import PROMPT_DEFAULT from "../../src/session/prompt/default.txt"
import PROMPT_PRAEX from "../../src/session/prompt/praex.txt"
import { TestInstance, withTmpdirInstance } from "../fixture/fixture"
import { isTitleRequest, TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

type Body = Record<string, unknown>
type Message = { role?: unknown; content?: unknown }

type View = {
  bodies: Body[]
  replies: string[]
  pending: number
  replace: [string, string][]
}

// The layers of test/session/structured-output-integration.test.ts plus the fake server; TestConsole as testEffect's
// live tests use it (beforeAll runs the session once per family, so this file builds the runtime itself).
const env = Layer.mergeAll(TestLLMServer.layer, SessionPrompt.defaultLayer, Session.defaultLayer).pipe(
  Layer.provide(Ripgrep.defaultLayer),
  Layer.provideMerge(TestConsole.layer),
)

const scripted = (modelID: string) =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const llm = yield* TestLLMServer
    yield* Effect.promise(() =>
      Promise.all([
        fs.writeFile(
          path.join(directory, "opencode.json"),
          JSON.stringify({ ...testProviderConfig(llm.url, modelID), shell: "bash" }),
        ),
        fs.writeFile(path.join(directory, "AGENTS.md"), "Keep answers short.\n"),
        fs.writeFile(path.join(directory, "note.txt"), "hello from the note\n"),
      ]),
    )
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make(modelID) }
    const dates = [new Date().toDateString()]

    const chat = yield* sessions.create({})
    yield* llm.tool("read", { filePath: path.join(directory, "note.txt") })
    yield* llm.text("The note says hello.")
    const first = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model,
      parts: [{ type: "text", text: "What does note.txt say?" }],
    })
    yield* llm.text("You are welcome.")
    const second = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model,
      parts: [{ type: "text", text: "Thanks." }],
    })
    dates.push(new Date().toDateString())

    const messages = yield* sessions.messages({ sessionID: chat.id })
    const ids = [chat.id, ...messages.flatMap((message) => [message.info.id, ...message.parts.map((part) => part.id)])]
    const home = process.env.OPENCODE_TEST_HOME
    const replace: [string, string][] = [
      ...(home ? [[home, "<home>"] as [string, string]] : []),
      [directory, "<project>"],
      ...[...new Set(dates)].map((date): [string, string] => [`Today's date: ${date}`, "Today's date: <date>"]),
      [`Platform: ${process.platform}`, "Platform: <platform>"],
      [`OS: ${process.platform}, Shell:`, "OS: <platform>, Shell:"],
      [`praex/${InstallationVersion}`, "praex/<version>"],
      ...ids.map((id): [string, string] => [id, "<id>"]),
    ]
    return {
      bodies: (yield* llm.inputs).filter((body) => !isTitleRequest(body)),
      replies: [first, second].map((reply) =>
        reply.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
      ),
      pending: yield* llm.pending,
      replace,
    } satisfies View
  })

function capture(modelID: string) {
  return Effect.runPromise(
    scripted(modelID).pipe(withTmpdirInstance({ git: true }), Effect.scoped, Effect.provide(env)),
  )
}

function messagesOf(body: Body) {
  return (Array.isArray(body.messages) ? body.messages : []) as Message[]
}

function systemOf(body: Body) {
  return messagesOf(body).filter((message) => message.role === "system")
}

// Exact replacements in every string of a value, keeping arrays, objects and key order as they are.
function normalize(value: unknown, replace: [string, string][]): unknown {
  if (typeof value === "string") return replace.reduce((text, [from, to]) => text.replaceAll(from, to), value)
  if (Array.isArray(value)) return value.map((item) => normalize(item, replace))
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item, replace)]))
  return value
}

// The message with its wording taken out: every string becomes "<text>" ("" stays ""), except roles, part types and
// tool names, which are the kinds the snapshot is about.
function skeleton(value: unknown, key?: string): unknown {
  if (typeof value === "string") return key && ["role", "type", "name"].includes(key) ? value : value && "<text>"
  if (Array.isArray(value)) return value.map((item) => skeleton(item))
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, skeleton(item, name)]))
  return value
}

// The snapshots are text, not objects: Bun's snapshot printer sorts object keys, and the order is part of what the
// model reads. Long descriptions are printed raw so a wording change diffs line by line.
function renderSystem(view: View) {
  const system = systemOf(view.bodies[0])
  return system
    .map((message, index) => {
      const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content, null, 2)
      return [`=== system message ${index + 1} of ${system.length} ===`, normalize(text, view.replace)].join("\n")
    })
    .join("\n")
}

function renderTools(view: View) {
  const tools = Array.isArray(view.bodies[0].tools) ? (view.bodies[0].tools as unknown[]) : []
  return tools
    .map((raw, index) => {
      const tool = normalize(raw, view.replace) as { function?: { name?: unknown; description?: unknown } }
      const description = tool.function?.description
      const head = `=== tool ${index + 1} of ${tools.length}: ${String(tool.function?.name)} ===`
      if (typeof description !== "string") return [head, JSON.stringify(tool, null, 2)].join("\n")
      const rest = { ...tool, function: { ...tool.function, description: "<printed below>" } }
      return [head, JSON.stringify(rest, null, 2), "--- description ---", description].join("\n")
    })
    .join("\n")
}

function renderShape(view: View) {
  return view.bodies
    .map((body, index) =>
      [`=== request ${index + 1} ===`, ...messagesOf(body).map((message) => JSON.stringify(skeleton(message)))].join(
        "\n",
      ),
    )
    .join("\n")
}

function renderOptions(view: View) {
  return view.bodies
    .map((body, index) => {
      const { messages: _messages, tools: _tools, ...options } = body
      return [`=== request ${index + 1} ===`, JSON.stringify(normalize(options, view.replace), null, 2)].join("\n")
    })
    .join("\n")
}

// The first differing character and 60 characters either side, so a failure names the bytes that changed (Bun cuts
// long strings out of its own failure diff).
function difference(where: string, expected: string, received: string) {
  if (expected === received) return []
  let at = 0
  while (at < expected.length && expected[at] === received[at]) at++
  const window = (text: string) => text.slice(Math.max(0, at - 60), at + 60)
  return [{ where, at, expected: window(expected), received: window(received) }]
}

const families = [
  { modelID: "faber-test", prompt: "praex", file: PROMPT_PRAEX },
  { modelID: "test-model", prompt: "default", file: PROMPT_DEFAULT },
]

for (const family of families) {
  describe(`model view: ${family.modelID} (${family.prompt} prompt)`, () => {
    let view: View

    beforeAll(async () => {
      view = await capture(family.modelID)
    }, 60_000)

    test("the scripted session made three requests and the read result reached the model", () => {
      expect(view.bodies).toHaveLength(3)
      expect(view.pending).toBe(0)
      expect(view.replies).toEqual(["The note says hello.", "You are welcome."])
      const last = messagesOf(view.bodies[1]).at(-1)
      expect(last?.role).toBe("tool")
      expect(String(last?.content)).toContain("hello from the note")
    })

    test(`the system text starts with prompt/${family.prompt}.txt`, () => {
      expect(String(systemOf(view.bodies[0])[0]?.content).startsWith(family.file.trim())).toBe(true)
    })

    test("snapshot: system text", () => {
      expect(renderSystem(view)).toMatchSnapshot()
    })

    test("snapshot: tool list, in the order sent", () => {
      expect(renderTools(view)).toMatchSnapshot()
    })

    test("snapshot: message list shape of each request", () => {
      expect(renderShape(view)).toMatchSnapshot()
    })

    test("snapshot: request options of each request", () => {
      expect(renderOptions(view)).toMatchSnapshot()
    })

    test("the system text is byte-identical in all three requests", () => {
      const [first, ...rest] = view.bodies.map((body) => JSON.stringify(systemOf(body)))
      expect(rest.flatMap((other, index) => difference(`request ${index + 2}`, first, other))).toEqual([])
    })

    test("each request's message list starts with the previous request's list, byte for byte (append only)", () => {
      const lists = view.bodies.map((body) => messagesOf(body).map((message) => JSON.stringify(message)))
      for (let index = 1; index < lists.length; index++) {
        expect(lists[index].length).toBeGreaterThan(lists[index - 1].length)
        const changed = lists[index - 1].flatMap((message, at) =>
          difference(`request ${index + 1}, message ${at + 1}`, message, lists[index][at] ?? ""),
        )
        expect(changed).toEqual([])
      }
    })

    test("the tool list is identical in all three requests", () => {
      const [first, ...rest] = view.bodies.map((body) => JSON.stringify(body.tools))
      expect(rest.flatMap((other, index) => difference(`request ${index + 2}`, first, other))).toEqual([])
    })
  })
}
