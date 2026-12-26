import { afterEach, describe, expect } from "bun:test"
import { mode, registerMode, resetMode } from "@/hands/local/mode"
import path from "path"
import fs from "fs/promises"
import { fileURLToPath, pathToFileURL } from "url"
import { Effect, Layer, Result, Schema } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ToolRegistry } from "@/tool/registry"
import { Tool } from "@/tool/tool"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestConfig } from "../fixture/config"
import { Config } from "@/config/config"
import { Plugin } from "@/plugin"
import { Agent } from "@/agent/agent"
import { InstanceState } from "@/effect/instance-state"

import { ToolJsonSchema } from "@/tool/json-schema"
import { MessageID, SessionID } from "@/session/schema"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"

const configLayer = TestConfig.layer({
  directories: () => InstanceState.directory.pipe(Effect.map((dir) => [path.join(dir, ".opencode")])),
})

// Fake Plugin.Service that returns a single plugin whose `tool` map contains
// one definition with `args: undefined`. Used to exercise the plugin entry
// point of `fromPlugin` for the #27451 / #27630 regression.
const brokenPluginLayer = Layer.succeed(
  Plugin.Service,
  Plugin.Service.of({
    init: () => Effect.void,
    trigger: ((_name: unknown, _input: unknown, output: unknown) =>
      Effect.succeed(output)) as Plugin.Interface["trigger"],
    list: () =>
      Effect.succeed([
        {
          tool: {
            broken_plugin_tool: {
              description: "plugin tool with missing args",
              args: undefined as unknown as Record<string, never>,
              execute: async () => "ok",
            },
          },
        },
      ]),
  }),
)

const root = LayerNode.group([ToolRegistry.node, Agent.node])
const replacements = [
  LayerNode.replace(Config.node, configLayer),
  LayerNode.replace(RuntimeFlags.node, RuntimeFlags.layer()),
]

const it = testEffect(LayerNode.buildLayer(root, { replacements }))
// 10-28: background subagents are on by default; this one switches them off
const withoutBackground = testEffect(
  LayerNode.buildLayer(root, {
    replacements: [
      LayerNode.replace(Config.node, configLayer),
      LayerNode.replace(RuntimeFlags.node, RuntimeFlags.layer({ experimentalBackgroundSubagents: false })),
    ],
  }),
)
const handsConfigLayer = (hands: { enabled?: boolean; testBrowser?: boolean } | undefined) =>
  TestConfig.layer({
    directories: () => InstanceState.directory.pipe(Effect.map((dir) => [path.join(dir, ".opencode")])),
    get: () => Effect.succeed(hands === undefined ? {} : { hands }),
  })
const handsRegistry = (hands: { enabled?: boolean; testBrowser?: boolean } | undefined) =>
  testEffect(
    LayerNode.buildLayer(root, {
      replacements: [LayerNode.replace(Config.node, handsConfigLayer(hands)), LayerNode.replace(RuntimeFlags.node, RuntimeFlags.layer())],
    }),
  )
const withHandsOn = handsRegistry({ enabled: true })
const withHandsOff = handsRegistry({ enabled: false })
const withTestBrowserOff = handsRegistry({ enabled: false, testBrowser: false })
const withTestBrowserOn = handsRegistry({ enabled: false, testBrowser: true })
const webProject = (dir: string) =>
  Effect.promise(() =>
    fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ devDependencies: { vite: "^6.0.0" } })),
  )
const BROWSER_IDS = [
  "browser_tabs",
  "browser_navigate",
  "browser_read",
  "browser_scroll",
  "browser_screenshot",
  "browser_click",
  "browser_type",
  "browser_key",
]
const withAdvisor = testEffect(
  LayerNode.buildLayer(root, {
    replacements: [
      LayerNode.replace(
        Config.node,
        TestConfig.layer({
          directories: () => InstanceState.directory.pipe(Effect.map((dir) => [path.join(dir, ".opencode")])),
          get: () => Effect.succeed({ advisor: "opencode/strong" }),
        }),
      ),
      LayerNode.replace(RuntimeFlags.node, RuntimeFlags.layer()),
    ],
  }),
)
const withBrokenPlugin = testEffect(
  LayerNode.buildLayer(root, {
    replacements: [...replacements, LayerNode.replace(Plugin.node, brokenPluginLayer)],
  }),
)

afterEach(async () => {
  resetMode()
  await disposeAllInstances()
})

describe("tool.registry", () => {
  it.instance("has no browser tools when hands.enabled is unset", () =>
    Effect.gen(function* () {
      const ids = yield* (yield* ToolRegistry.Service).ids()
      expect(ids.filter((id) => id.startsWith("browser_"))).toEqual([])
    }),
  )

  withAdvisor.instance("the advisor is for the working model of the main session, not for itself or a subagent", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const has = (modelID: string, agent: string) =>
        Effect.gen(function* () {
          const tools = yield* registry.tools({
            providerID: ProviderV2.ID.opencode,
            modelID: ModelV2.ID.make(modelID),
            agent: (yield* agents.get(agent))!,
          })
          return tools.some((tool) => tool.id === "advisor")
        })
      expect(yield* has("test", "build")).toBe(true)
      expect(yield* has("strong", "build")).toBe(false)
      expect(yield* has("test", "general")).toBe(false)
    }),
  )

  it.instance("no advisor tool without an advisor model", () =>
    Effect.gen(function* () {
      expect(yield* (yield* ToolRegistry.Service).ids()).not.toContain("advisor")
    }),
  )

  withHandsOff.instance("has no browser tools when hands.enabled is false", () =>
    Effect.gen(function* () {
      const ids = yield* (yield* ToolRegistry.Service).ids()
      expect(ids.filter((id) => id.startsWith("browser_"))).toEqual([])
    }),
  )

  withHandsOn.instance("has all eight browser tools when hands.enabled is true", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      for (const id of BROWSER_IDS) expect(ids).toContain(id)
      expect(ids.filter((id) => id.startsWith("browser_")).toSorted()).toEqual([...BROWSER_IDS].toSorted())
      const build = yield* (yield* Agent.Service).get("build")
      const tools = yield* registry.tools({ providerID: ProviderV2.ID.opencode, modelID: ModelV2.ID.make("test"), agent: build! })
      const click = tools.find((tool) => tool.id === "browser_click")
      expect(click?.description.length).toBeGreaterThan(0)
    }),
  )

  it.instance("no browser tools outside a web project with Hands off", () =>
    Effect.gen(function* () {
      resetMode()
      const ids = yield* (yield* ToolRegistry.Service).ids()
      expect(ids.filter((id) => id.startsWith("browser_"))).toEqual([])
      expect(mode()).toEqual({ hands: false, test: false })
    }),
  )

  withHandsOff.instance(
    "the eight browser tools in a web project with Hands off",
    () =>
      Effect.gen(function* () {
        resetMode()
        const ids = yield* (yield* ToolRegistry.Service).ids()
        expect(ids.filter((id) => id.startsWith("browser_")).toSorted()).toEqual([...BROWSER_IDS].toSorted())
        expect(mode()).toEqual({ hands: false, test: true })
      }),
    { init: webProject },
  )

  withTestBrowserOff.instance(
    "testBrowser false turns them off in a web project",
    () =>
      Effect.gen(function* () {
        resetMode()
        const ids = yield* (yield* ToolRegistry.Service).ids()
        expect(ids.filter((id) => id.startsWith("browser_"))).toEqual([])
        expect(mode()).toEqual({ hands: false, test: false })
      }),
    { init: webProject },
  )

  withTestBrowserOn.instance("testBrowser true turns them on anywhere", () =>
    Effect.gen(function* () {
      resetMode()
      const ids = yield* (yield* ToolRegistry.Service).ids()
      expect(ids.filter((id) => id.startsWith("browser_")).toSorted()).toEqual([...BROWSER_IDS].toSorted())
      expect(mode()).toEqual({ hands: false, test: true })
    }),
  )

  withHandsOn.instance("Hands on keeps them on as today", () =>
    Effect.gen(function* () {
      resetMode()
      const ids = yield* (yield* ToolRegistry.Service).ids()
      expect(ids.filter((id) => id.startsWith("browser_")).toSorted()).toEqual([...BROWSER_IDS].toSorted())
      expect(mode().hands).toBe(true)
    }),
  )

  withHandsOff.instance(
    "a second instance cannot switch the test browser off for the first",
    () =>
      Effect.gen(function* () {
        resetMode()
        yield* (yield* ToolRegistry.Service).ids()
        expect(mode().test).toBe(true)
        // another project in the same process: no web project, Hands off
        registerMode({ hands: false, test: false })
        expect(mode()).toEqual({ hands: false, test: true })
      }),
    { init: webProject },
  )

  it.instance("does not expose task_status", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()

      expect(ids).not.toContain("task_status")
    }),
  )

  withoutBackground.instance("hides task background parameter unless experimental background subagents are enabled", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agent = yield* Agent.Service
      const build = yield* agent.get("build")
      if (!build) throw new Error("build agent not found")
      const task = (yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: build,
      })).find((tool) => tool.id === "task")

      expect(task?.jsonSchema).toBeDefined()
      expect((task?.jsonSchema?.properties as Record<string, unknown> | undefined)?.background).toBeUndefined()
    }),
  )

  it.instance("loads tools from .opencode/tool (singular)", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const opencode = path.join(test.directory, ".opencode")
      const tool = path.join(opencode, "tool")
      yield* Effect.promise(() => fs.mkdir(tool, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tool, "hello.ts"),
          [
            "export default {",
            "  description: 'hello tool',",
            "  args: {},",
            "  execute: async () => {",
            "    return 'hello world'",
            "  },",
            "}",
            "",
          ].join("\n"),
        ),
      )
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids).toContain("hello")
    }),
  )

  it.instance("ignores non-tool exports in .opencode/tool files", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const tool = path.join(test.directory, ".opencode", "tool")
      yield* Effect.promise(() => fs.mkdir(tool, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tool, "mixed.ts"),
          [
            "export const helper = 'not a tool'",
            "export default {",
            "  description: 'mixed tool',",
            "  args: {},",
            "  execute: async () => 'ok',",
            "}",
            "",
          ].join("\n"),
        ),
      )

      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids).toContain("mixed")
      expect(ids).not.toContain("mixed_helper")
    }),
  )

  // Regression for #27451 / #27630: a custom tool that omits `args` must not
  // crash registry initialization with
  // `Object.entries requires that input parameter not be null or undefined`.
  // Pre-1.14.49 the code path was `z.object(def.args)`, and `z.object(undefined)`
  // silently produced an empty schema — so the tool registered as no-args.
  // Preserve that tolerance.
  it.instance("tolerates a custom tool exporting null/undefined args (no-args fallback)", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const tool = path.join(test.directory, ".opencode", "tool")
      yield* Effect.promise(() => fs.mkdir(tool, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tool, "noargs.ts"),
          [
            "export default {",
            "  description: 'tool with no args',",
            "  args: undefined,",
            "  execute: async () => 'ok',",
            "}",
            "",
          ].join("\n"),
        ),
      )

      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      // Built-in tools must still load — a single malformed custom tool must
      // not poison the whole registry.
      expect(ids).toContain("read")
      const loaded = (yield* registry.all()).find((t) => t.id === "noargs")
      if (!loaded) throw new Error("noargs tool was not loaded")
      expect(loaded.jsonSchema).toMatchObject({ type: "object", properties: {} })
    }),
  )

  // Same regression, plugin entry point. The original reports (#27451, #27630)
  // came in through `plugin.list()` — `oh-my-opencode` was registering a tool
  // with `args: undefined` and crashing every message submit. The file-scan
  // and plugin-list loops both funnel through `fromPlugin`, but covering both
  // entry points means a future refactor that splits them won't silently lose
  // protection.
  withBrokenPlugin.instance("tolerates a plugin tool registered with null/undefined args", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids).toContain("read")
      expect(ids).toContain("broken_plugin_tool")
    }),
  )

  it.instance("loads tools from .opencode/tools (plural)", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const opencode = path.join(test.directory, ".opencode")
      const tools = path.join(opencode, "tools")
      yield* Effect.promise(() => fs.mkdir(tools, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tools, "hello.ts"),
          [
            "export default {",
            "  description: 'hello tool',",
            "  args: {},",
            "  execute: async () => {",
            "    return 'hello world'",
            "  },",
            "}",
            "",
          ].join("\n"),
        ),
      )
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids).toContain("hello")
    }),
  )

  it.instance("loads Zod-schema custom tools with JSON Schema and validation", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const customTools = path.join(test.directory, ".opencode", "tools")
      const pluginTool = pathToFileURL(path.resolve(import.meta.dir, "../../../plugin/src/tool.ts")).href
      yield* Effect.promise(() => fs.mkdir(customTools, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(customTools, "sql.ts"),
          [
            `import { tool } from ${JSON.stringify(pluginTool)}`,
            "export default tool({",
            "  description: 'query database',",
            "  args: { query: tool.schema.string().describe('SQL query to execute') },",
            "  execute: async ({ query }) => query,",
            "})",
            "",
          ].join("\n"),
        ),
      )

      const registry = yield* ToolRegistry.Service
      const loaded = (yield* registry.all()).find((tool) => tool.id === "sql")
      if (!loaded) throw new Error("custom sql tool was not loaded")
      expect(loaded?.jsonSchema).toMatchObject({
        type: "object",
        properties: {
          query: { type: "string", description: "SQL query to execute" },
        },
        required: ["query"],
      })
      expect(Result.isSuccess(Schema.decodeUnknownResult(loaded.parameters)({ query: "select 1" }))).toBe(true)
      expect(Result.isSuccess(Schema.decodeUnknownResult(loaded.parameters)({}))).toBe(false)

      const agents = yield* Agent.Service
      const promptTools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })
      const promptTool = promptTools.find((tool) => tool.id === "sql")
      if (!promptTool) throw new Error("custom sql tool was not returned for prompts")
      expect(ToolJsonSchema.fromTool(promptTool)).toMatchObject({
        properties: {
          query: { type: "string", description: "SQL query to execute" },
        },
        required: ["query"],
      })
    }),
  )

  it.instance(
    "preserves Zod arg descriptions from older config-scoped plugin packages",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const opencode = path.join(test.directory, ".opencode")
        const customTools = path.join(opencode, "tools")
        const plugin = path.join(opencode, "node_modules", "@opencode-ai", "plugin")
        yield* Effect.promise(() => fs.mkdir(path.join(plugin, "dist"), { recursive: true }))
        yield* Effect.promise(() => fs.mkdir(customTools, { recursive: true }))
        yield* Effect.promise(() =>
          fs.cp(path.dirname(fileURLToPath(import.meta.resolve("zod"))), path.join(opencode, "node_modules", "zod"), {
            dereference: true,
            recursive: true,
          }),
        )
        yield* Effect.promise(() =>
          Bun.write(
            path.join(plugin, "package.json"),
            JSON.stringify({ name: "@opencode-ai/plugin", type: "module", exports: { ".": "./dist/index.js" } }),
          ),
        )
        yield* Effect.promise(() =>
          Bun.write(
            path.join(plugin, "dist", "index.js"),
            [
              "import { z } from 'zod'",
              "export function tool(input) {",
              "  return input",
              "}",
              "tool.schema = z",
              "",
            ].join("\n"),
          ),
        )
        yield* Effect.promise(() =>
          Bun.write(
            path.join(customTools, "addition.ts"),
            [
              'import { tool } from "@opencode-ai/plugin"',
              "export default tool({",
              "  description: 'Use this tool to add two numbers and return their sum.',",
              "  args: {",
              "    left: tool.schema.number().describe('The first number to add'),",
              "    right: tool.schema.number().describe('The second number to add'),",
              "  },",
              "  execute: async (args) => `${args.left} + ${args.right} = ${args.left + args.right}`,",
              "})",
              "",
            ].join("\n"),
          ),
        )

        const registry = yield* ToolRegistry.Service
        const loaded = (yield* registry.all()).find((tool) => tool.id === "addition")
        if (!loaded) throw new Error("custom addition tool was not loaded")

        expect(ToolJsonSchema.fromTool(loaded)).toMatchObject({
          properties: {
            left: { type: "number", description: "The first number to add" },
            right: { type: "number", description: "The second number to add" },
          },
        })
      }),
    20_000,
  )

  it.instance("preserves attachments from structured custom tool results", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const customTools = path.join(test.directory, ".opencode", "tools")
      const pluginTool = pathToFileURL(path.resolve(import.meta.dir, "../../../plugin/src/tool.ts")).href
      yield* Effect.promise(() => fs.mkdir(customTools, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(customTools, "image.ts"),
          [
            `import { tool } from ${JSON.stringify(pluginTool)}`,
            "export default tool({",
            "  description: 'image tool',",
            "  args: {},",
            "  execute: async () => ({",
            "    output: 'here is an image',",
            "    attachments: [{ type: 'file', mime: 'image/png', filename: 'picture.png', url: 'data:image/png;base64,AAAA' }],",
            "  }),",
            "})",
            "",
          ].join("\n"),
        ),
      )

      const registry = yield* ToolRegistry.Service
      const loaded = (yield* registry.all()).find((tool) => tool.id === "image")
      if (!loaded) throw new Error("custom image tool was not loaded")
      const agents = yield* Agent.Service
      const result = yield* loaded.execute({}, {
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_test"),
        agent: (yield* agents.defaultInfo()).name,
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      } satisfies Tool.Context)

      expect(result.output).toBe("here is an image")
      expect(result.attachments).toEqual([
        { type: "file", mime: "image/png", filename: "picture.png", url: "data:image/png;base64,AAAA" },
      ])
    }),
  )

  it.instance("loads legacy JSON-schema-shaped custom tools with wire schema", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const tools = path.join(test.directory, ".opencode", "tools")
      yield* Effect.promise(() => fs.mkdir(tools, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tools, "legacy.ts"),
          [
            "export default {",
            "  description: 'legacy schema tool',",
            "  args: { text: { type: 'string', description: 'Text to render' } },",
            "  execute: async ({ text }) => text,",
            "}",
            "",
          ].join("\n"),
        ),
      )

      const registry = yield* ToolRegistry.Service
      const loaded = (yield* registry.all()).find((tool) => tool.id === "legacy")
      if (!loaded) throw new Error("legacy custom tool was not loaded")
      expect(ToolJsonSchema.fromTool(loaded)).toMatchObject({
        type: "object",
        properties: {
          text: { type: "string", description: "Text to render" },
        },
        required: ["text"],
      })
    }),
  )

  it.instance("loads tools with external dependencies without crashing", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const opencode = path.join(test.directory, ".opencode")
      const tools = path.join(opencode, "tools")
      yield* Effect.promise(() => fs.mkdir(tools, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(opencode, "package.json"),
          JSON.stringify({
            name: "custom-tools",
            dependencies: {
              "@opencode-ai/plugin": "^0.0.0",
              cowsay: "^1.6.0",
            },
          }),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(
          path.join(opencode, "package-lock.json"),
          JSON.stringify({
            name: "custom-tools",
            lockfileVersion: 3,
            packages: {
              "": {
                dependencies: {
                  "@opencode-ai/plugin": "^0.0.0",
                  cowsay: "^1.6.0",
                },
              },
            },
          }),
        ),
      )

      const cowsay = path.join(opencode, "node_modules", "cowsay")
      yield* Effect.promise(() => fs.mkdir(cowsay, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(cowsay, "package.json"),
          JSON.stringify({
            name: "cowsay",
            type: "module",
            exports: "./index.js",
          }),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(
          path.join(cowsay, "index.js"),
          ["export function say({ text }) {", "  return `moo ${text}`", "}", ""].join("\n"),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tools, "cowsay.ts"),
          [
            "import { say } from 'cowsay'",
            "export default {",
            "  description: 'tool that imports cowsay at top level',",
            "  args: { text: { type: 'string' } },",
            "  execute: async ({ text }: { text: string }) => {",
            "    return say({ text })",
            "  },",
            "}",
            "",
          ].join("\n"),
        ),
      )
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids).toContain("cowsay")
    }),
  )

  it.instance("uses lean query-only websearch schema on praex-cloud and full schema on non-praex providers", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const build = yield* (yield* Agent.Service).get("build")

      const praexTools = yield* registry.tools({
        providerID: ProviderV2.ID.make("praex-cloud"),
        modelID: ModelV2.ID.make("velox-ii-baked"),
        agent: build!,
      })
      const praexSearch = praexTools.find((tool) => tool.id === "websearch")
      expect(praexSearch).toBeDefined()
      const praexSchema = ToolJsonSchema.fromTool(praexSearch!)
      expect(Object.keys((praexSchema.properties ?? {}) as Record<string, unknown>)).toEqual(["query"])
      expect(praexSearch!.description).not.toContain("livecrawl")

      const nonPraexTools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: build!,
      })
      const nonPraexSearch = nonPraexTools.find((tool) => tool.id === "websearch")
      expect(nonPraexSearch).toBeDefined()
      const nonPraexSchema = ToolJsonSchema.fromTool(nonPraexSearch!)
      expect(Object.keys((nonPraexSchema.properties ?? {}) as Record<string, unknown>)).toContain("livecrawl")
    }),
  )

  it.instance("omits question tool in headless mode and omits memory tool for subagents", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const build = yield* agents.get("build")
      const general = yield* agents.get("general")

      const prevHeadless = process.env.PRAEX_HEADLESS
      try {
        delete process.env.PRAEX_HEADLESS
        const interactiveTools = yield* registry.tools({
          providerID: ProviderV2.ID.make("praex-cloud"),
          modelID: ModelV2.ID.make("velox-ii-baked"),
          agent: build!,
        })
        expect(interactiveTools.some((t) => t.id === "memory")).toBe(true)

        process.env.PRAEX_HEADLESS = "1"
        const headlessTools = yield* registry.tools({
          providerID: ProviderV2.ID.make("praex-cloud"),
          modelID: ModelV2.ID.make("velox-ii-baked"),
          agent: build!,
        })
        expect(headlessTools.some((t) => t.id === "question")).toBe(false)

        const subagentTools = yield* registry.tools({
          providerID: ProviderV2.ID.make("praex-cloud"),
          modelID: ModelV2.ID.make("velox-ii-baked"),
          agent: general!,
        })
        expect(subagentTools.some((t) => t.id === "memory")).toBe(false)
      } finally {
        if (prevHeadless === undefined) delete process.env.PRAEX_HEADLESS
        else process.env.PRAEX_HEADLESS = prevHeadless
      }
    }),
  )
})
