// What the model sees, pinned: the system text, the tool list, the message layout, the full text of the last
// request's conversation and the request options, for one scripted session per prompt family, plus three properties
// that keep the model server's cached prompt prefix growing turn after turn.
//
// WHEN A SNAPSHOT IN __snapshots__/model-view.test.ts.snap CHANGES: read the diff as a prompt change. Every changed
// line is something the model now reads differently (its instructions, a tool's wording or schema, where a message
// sits, the words of a user turn, tool call or tool result, a sampling or token setting). Text added to every user
// turn, or a new wrapper around tool output, shows in the conversation-text snapshot. Accept it with
// `bun test test/session/model-view.test.ts -u` only when the change is intended, and say in the commit message what
// the model sees differently.
//
// The session: production layers (SessionPrompt.defaultLayer) on a temp git project, the model served by the fake
// LLM server (test/lib/llm-server.ts) on loopback.
//   turn 1  user message; the model calls `read` on note.txt and gets the file back
//   turn 2  the model replies with text
//   turn 3  a second user message; the model replies
// The three requests compared are (1) the first one after the first user message, (2) the one that carries the tool
// result, (3) the first one after the second user message. Session title requests are left out.
//
// Three setups. The system prompt file is picked by model id (src/session/system.ts provider()).
//   test/faber-test          provider `test` (test/lib/test-provider.ts); the id matches isPraexModel, so it gets
//                            prompt/praex.txt, as Velox, Faber and Lucia do
//   test/test-model          provider `test`; prompt/default.txt
//   praex-cloud/velox-ii-baked  our hosted models' own view: the real praex-cloud provider (src/plugin/praex-cloud.ts),
//                            signed in with a test token through OPENCODE_AUTH_CONTENT and aimed at the fake server
//                            through PRAEX_GATEWAY_URL (loopback http is accepted only from that variable; a project
//                            config's baseURL is replaced by the trusted gateway). This adds the websearch tool, the
//                            "praex-cloud/velox-ii-baked" model line and the model's own output limit. The fake server
//                            has no /v1/models, so the lineup is the built-in BAKED_LINEUP, which lists no thinking
//                            levels: no thinking variant or reasoning setting is in these requests.
//
// Fixed inputs, so the snapshots do not depend on the machine: the project holds a one-line AGENTS.md and note.txt,
// and the config pins `shell: "bash"` (the bash tool description names the shell, which otherwise follows $SHELL).
// The runtime flags that change the tool list, the system text, the request options or the request path are set to
// their defaults for this file (FLAGS below) and restored after it, so the runner's environment does not leak in.
// Flags read once at import (OPENCODE_CONFIG and OPENCODE_CONFIG_CONTENT in packages/core/src/flag/flag.ts) can not
// be set here; CI leaves them unset.
//
// WHEN __fixtures__/praex-cloud-requests.json CHANGES: the praex-cloud family also keeps the raw JSON bodies of
// requests 1 to 3, as the fake gateway received them (every field, every key in the order sent), in that committed
// file, with the placeholders below and nothing else changed. It is what the CLI sends our hosted gateway, so a diff in
// it is a change on the wire: review it like a snapshot diff. The test fails on any difference; rewrite the file with
// `PRAEX_UPDATE_FIXTURES=1 bun test test/session/model-view.test.ts` only when the change is intended. A missing file
// is written and the test passes; an existing file is never rewritten without that variable.
//
// Normalized in the snapshots and that fixture only, each an exact known value replaced everywhere it occurs, nothing
// else masked:
//   <home>      the test home folder (OPENCODE_TEST_HOME from test/preload.ts); not in the requests today
//   <project>   the temp project folder (realpath), e.g. in the env block and the read tool's path
//   <tmp>       os.tmpdir() where the CLI's own temp folder (Global.Path.tmp, "<tmp>/praex") is named, in the bash
//               tool description; applied after <home> and <project>. Only that exact path: a bare os.tmpdir() is
//               "/tmp" on Linux, and the Praex prompt's own example "/tmp/app.log" must stay as written
//   <date>      "Today's date: <date>", new Date().toDateString() at the start and at the end of the session
//   <year>      "The current year is <year>." in the websearch tool description, at the start and at the end
//   <platform>  "Platform: <platform>" in the env block and "OS: <platform>, Shell:" in the bash tool description
//   <version>   the CLI version in its "praex/<version>" form (InstallationVersion is "local" under bun test); today it
//               is sent only in the User-Agent header, never in a request body
//   <id>        the session id and every message and part id of the session; none is in the requests today
// The three properties compare the request bodies as received, with no normalization: each body part is compared as
// JSON.stringify of the parsed body, which keeps every string and the key order exactly (only the wire's JSON
// spelling, such as whitespace and escapes, is not compared; the server decodes it before the model reads anything).
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Global } from "@opencode-ai/core/global"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Effect, Layer } from "effect"
import * as TestConsole from "effect/testing/TestConsole"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Session } from "@/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import PROMPT_DEFAULT from "../../src/session/prompt/default.txt"
import PROMPT_PRAEX from "../../src/session/prompt/praex.txt"
import { TestInstance, withTmpdirInstance } from "../fixture/fixture"
import { isTitleRequest, TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

type Body = Record<string, unknown>
type Message = { role?: unknown; content?: unknown; tool_calls?: unknown }

type View = {
  bodies: Body[]
  replies: string[]
  pending: number
  replace: [string, string][]
}

type Family = {
  title: string
  providerID: "test" | "praex-cloud"
  modelID: string
  prompt: "praex" | "default"
  file: string
}

// Runtime flags that change what this file pins, at their defaults (undefined = unset), for the whole file. Read
// when the layers are built (src/effect/runtime-flags.ts), or on use (Flag getters in packages/core/src/flag/flag.ts).
const FLAGS: Record<string, string | undefined> = {
  // the tool list (src/tool/registry.ts, task.ts, shell.ts, skill.ts)
  OPENCODE_CLIENT: "cli", // question and plan tools
  OPENCODE_ENABLE_QUESTION_TOOL: "false",
  OPENCODE_EXPERIMENTAL: "false", // turns on the EXA, LSP tool and references flags
  OPENCODE_ENABLE_EXA: "false", // websearch for every provider
  OPENCODE_EXPERIMENTAL_EXA: "false",
  OPENCODE_ENABLE_PARALLEL: "false",
  OPENCODE_EXPERIMENTAL_PARALLEL: "false",
  OPENCODE_EXPERIMENTAL_LSP_TOOL: "false",
  OPENCODE_EXPERIMENTAL_PLAN_MODE: "true", // plan tool
  OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS: "true", // task tool description and schema
  OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS: undefined, // bash tool description (2 minutes when unset)
  OPENCODE_DISABLE_EXTERNAL_SKILLS: "false", // skills the skill tool lists
  OPENCODE_DISABLE_CLAUDE_CODE: "false",
  OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "false",
  OPENCODE_PERMISSION: undefined, // a deny rule takes a tool out
  OPENCODE_CONFIG_DIR: undefined, // extra config: tools, permissions, instructions
  OPENCODE_DISABLE_PROJECT_CONFIG: undefined, // would drop this file's opencode.json
  // the system text, the request options and the request path
  OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "false",
  OPENCODE_EXPERIMENTAL_REFERENCES: "false",
  OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: undefined, // max_tokens
  OPENCODE_EXPERIMENTAL_NATIVE_LLM: "false",
  OPENCODE_EXPERIMENTAL_WEBSOCKETS: "false",
  OPENCODE_PURE: "false", // praex-cloud is a built-in plugin
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "false",
  OPENCODE_CONFIG: undefined, // praex-cloud's trustedGateway() reads it on each call
}

// Sets each variable (undefined deletes it) and returns a function that puts the previous values back.
function setEnv(values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  const apply = (next: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(values)
  return () => apply(previous)
}

let restoreFlags = () => {}
beforeAll(() => {
  restoreFlags = setEnv(FLAGS)
})
afterAll(() => restoreFlags())

// The layers of test/session/structured-output-integration.test.ts plus the fake server; TestConsole as testEffect's
// live tests use it (beforeAll runs the session once per family, so this file builds the runtime itself).
const env = Layer.mergeAll(TestLLMServer.layer, SessionPrompt.defaultLayer, Session.defaultLayer).pipe(
  Layer.provide(Ripgrep.defaultLayer),
  Layer.provideMerge(TestConsole.layer),
)

// praex-cloud signed in with a test token (Auth reads OPENCODE_AUTH_CONTENT on every lookup) and its gateway on the
// fake server, from before the project exists until the session is over.
const hostedGateway = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      setEnv({
        PRAEX_GATEWAY_URL: url,
        OPENCODE_AUTH_CONTENT: JSON.stringify({
          "praex-cloud": {
            type: "oauth",
            refresh: "test-refresh",
            access: "test-access",
            expires: Date.now() + 86_400_000,
          },
        }),
      }),
    ),
    (restore) => Effect.sync(restore),
  )

const scripted = (family: Family) =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const llm = yield* TestLLMServer
    // praex-cloud comes from its built-in plugin, so its project config names no provider.
    const config =
      family.providerID === "test" ? testProviderConfig(llm.url, family.modelID) : { formatter: false, lsp: false }
    yield* Effect.promise(() =>
      Promise.all([
        fs.writeFile(path.join(directory, "opencode.json"), JSON.stringify({ ...config, shell: "bash" })),
        fs.writeFile(path.join(directory, "AGENTS.md"), "Keep answers short.\n"),
        fs.writeFile(path.join(directory, "note.txt"), "hello from the note\n"),
      ]),
    )
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const model = { providerID: ProviderV2.ID.make(family.providerID), modelID: ModelV2.ID.make(family.modelID) }
    const dates = [new Date().toDateString()]
    const years = [new Date().getFullYear()]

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
    years.push(new Date().getFullYear())

    const messages = yield* sessions.messages({ sessionID: chat.id })
    const ids = [chat.id, ...messages.flatMap((message) => [message.info.id, ...message.parts.map((part) => part.id)])]
    const home = process.env.OPENCODE_TEST_HOME
    const replace: [string, string][] = [
      ...(home ? [[home, "<home>"] as [string, string]] : []),
      [directory, "<project>"],
      [Global.Path.tmp, Global.Path.tmp.replace(os.tmpdir(), "<tmp>")],
      ...[...new Set(dates)].map((date): [string, string] => [`Today's date: ${date}`, "Today's date: <date>"]),
      ...[...new Set(years)].map((year): [string, string] => [
        `The current year is ${year}.`,
        "The current year is <year>.",
      ]),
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

function capture(family: Family) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      if (family.providerID === "praex-cloud") yield* hostedGateway(llm.url)
      return yield* scripted(family).pipe(withTmpdirInstance({ git: true }))
    }).pipe(Effect.scoped, Effect.provide(env)),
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

// The words of request 3's conversation, every message except the system text (pinned on its own): each message's
// text parts, tool calls and tool results, in the order sent, with the same exact normalizations and nothing else
// masked. Request 3 holds the whole script: both user turns, the read call, its result and the reply.
function renderConversation(view: View) {
  const messages = messagesOf(view.bodies[2])
  return messages
    .flatMap((message, index) => {
      if (message.role === "system") return []
      const lines = [`=== message ${index + 1} of ${messages.length}: ${String(message.role)} ===`]
      const parts = Array.isArray(message.content) ? message.content : [message.content]
      for (const part of parts) {
        if (typeof part === "string") lines.push(part)
        else if (part && typeof part === "object" && "text" in part) lines.push(String(part.text))
        else if (part !== undefined && part !== null) lines.push(JSON.stringify(part))
      }
      const calls: unknown[] = Array.isArray(message.tool_calls) ? message.tool_calls : []
      for (const call of calls) {
        const fn = field(call, "function")
        lines.push(`[tool call] ${String(field(fn, "name"))} ${String(field(fn, "arguments"))}`)
      }
      return [String(normalize(lines.join("\n"), view.replace))]
    })
    .join("\n")
}

// One property of a parsed body value, or undefined when the value is not an object.
function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? Reflect.get(value, key) : undefined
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

// The praex-cloud family's request bodies, pinned in a committed file (see the top of this file).
const REQUEST_FIXTURE = path.join(import.meta.dir, "__fixtures__", "praex-cloud-requests.json")
const UPDATE_FIXTURES = "PRAEX_UPDATE_FIXTURES"

// Pretty JSON with a trailing newline. normalize() only rewrites strings, so the bodies keep every field and key order.
function renderRequests(view: View) {
  const note =
    "Raw JSON bodies of requests 1 to 3 that the CLI sent the hosted gateway (praex-cloud/velox-ii-baked) in the " +
    "scripted session of test/session/model-view.test.ts, placeholders as documented there; rewrite with " +
    `${UPDATE_FIXTURES}=1 bun test test/session/model-view.test.ts and review the diff.`
  return JSON.stringify({ note, requests: view.bodies.map((body) => normalize(body, view.replace)) }, null, 2) + "\n"
}

// The committed fixture's text, or undefined when there is no file yet.
function readFixture(file: string) {
  return fs.readFile(file, "utf8").catch((error: unknown) => {
    if (field(error, "code") === "ENOENT") return undefined
    throw error
  })
}

const families: Family[] = [
  {
    title: "faber-test (praex prompt)",
    providerID: "test",
    modelID: "faber-test",
    prompt: "praex",
    file: PROMPT_PRAEX,
  },
  {
    title: "test-model (default prompt)",
    providerID: "test",
    modelID: "test-model",
    prompt: "default",
    file: PROMPT_DEFAULT,
  },
  {
    title: "praex-cloud/velox-ii-baked (praex prompt, hosted provider)",
    providerID: "praex-cloud",
    modelID: "velox-ii-baked",
    prompt: "praex",
    file: PROMPT_PRAEX,
  },
]

for (const family of families) {
  describe(`model view: ${family.title}`, () => {
    let view: View

    beforeAll(async () => {
      view = await capture(family)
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

    test("snapshot: full text of request 3's conversation (all but the system text)", () => {
      expect(renderConversation(view)).toMatchSnapshot()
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

    if (family.providerID === "praex-cloud")
      test("fixture: raw request bodies 1 to 3 match __fixtures__/praex-cloud-requests.json", async () => {
        const received = renderRequests(view)
        const committed = await readFixture(REQUEST_FIXTURE)
        if (process.env[UPDATE_FIXTURES] === "1" || committed === undefined) {
          await fs.mkdir(path.dirname(REQUEST_FIXTURE), { recursive: true })
          await fs.writeFile(REQUEST_FIXTURE, received)
          console.log(`model view: wrote ${path.relative(process.cwd(), REQUEST_FIXTURE)}`)
          return
        }
        const where = `the requests sent differ from the committed fixture; if intended, rerun with ${UPDATE_FIXTURES}=1`
        expect(difference(where, committed, received)).toEqual([])
      })
  })
}
