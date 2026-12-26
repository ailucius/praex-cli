import { describe, expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Advisor } from "../../src/session/advisor"

const message = (role: "user" | "assistant", parts: object[]) => ({ info: { role }, parts }) as unknown as SessionV1.WithParts
const text = (value: string, extra: object = {}) => ({ type: "text", text: value, ...extra })
const tool = (name: string, input: object, output: string) => ({
  type: "tool",
  tool: name,
  state: { status: "completed", input, output },
})

describe("advisor", () => {
  test("reads provider/model and nothing else", () => {
    expect(Advisor.parseModel("praex-cloud/lucia-iv")).toEqual({ providerID: "praex-cloud", modelID: "lucia-iv" })
    expect(Advisor.parseModel("openrouter/a/b:free")).toEqual({ providerID: "openrouter", modelID: "a/b:free" })
    for (const value of [undefined, "", "lucia", "/lucia", "praex-cloud/"]) expect(Advisor.parseModel(value)).toBeUndefined()
  })

  test("counts the calls of this request only", () => {
    const call = tool("advisor", {}, "do x")
    expect(
      Advisor.used([
        message("user", [text("first")]),
        message("assistant", [call, call]),
        message("user", [text("second")]),
        message("assistant", [call, tool("read", {}, "x")]),
        // a harness note is not a new request
        message("user", [text("check failed", { synthetic: true })]),
        message("assistant", [call]),
      ]),
    ).toBe(2)
    expect(Advisor.used([])).toBe(0)
  })

  test("the transcript says who said what, with tool calls, results and errors", () => {
    const out = Advisor.transcript(
      [
        message("user", [text("Fix the login"), { type: "file", filename: "shot.png", mime: "image/png" }]),
        message("assistant", [
          { type: "reasoning", text: "private thoughts" },
          text("Looking."),
          tool("read", { filePath: "/a/login.ts" }, "export const login = 1"),
          { type: "tool", tool: "bash", state: { status: "error", input: { command: "npm test" }, error: "exit 1" } },
        ]),
        message("user", [text("a check failed", { synthetic: true })]),
      ],
      100_000,
    )
    expect(out).toBe(
      [
        "## User\nFix the login",
        "## User attached shot.png",
        "## Model\nLooking.",
        '## Tool read\n{"filePath":"/a/login.ts"}\n### Result\nexport const login = 1',
        '## Tool bash\n{"command":"npm test"}\n### Result\nError: exit 1',
        "## Note from the harness\na check failed",
      ].join("\n\n"),
    )
  })

  test("a long conversation fits: old results shrink first, then old entries go, the request and the newest stay", () => {
    const history = [message("user", [text("THE REQUEST")])]
    for (let i = 0; i < 40; i++) history.push(message("assistant", [text(`step ${i}`), tool("read", { i }, `r${i} `.repeat(1000))]))

    const roomy = Advisor.transcript(history, 100_000)
    expect(roomy.length).toBeLessThanOrEqual(100_000)
    expect(roomy).toContain("step 0\n")
    expect(roomy).not.toContain("earlier entries left out")
    // the newest result keeps more than an old one
    expect(roomy.split("r39 ").length).toBeGreaterThan(500)
    expect(roomy.split("r0 ").length).toBeLessThan(80)

    const tight = Advisor.transcript(history, 5_000)
    expect(tight.length).toBeLessThanOrEqual(5_100)
    expect(tight.startsWith("## User\nTHE REQUEST")).toBe(true)
    expect(tight).toMatch(/\[\.\.\. \d+ earlier entries left out \.\.\.\]/)
    expect(tight).toContain("step 39")
  })

  test("the request fits the advisor's own context and carries the question", () => {
    const history = [message("user", [text("x".repeat(500_000))])]
    const small = Advisor.request({ messages: history, question: " Which file? ", contextTokens: 32_000 })
    expect(small.length).toBeLessThan(32_000 * 2.5)
    expect(small.endsWith("The model asks you: Which file?")).toBe(true)
    expect(Advisor.request({ messages: [], contextTokens: 0 })).toEndWith("What should the model do next, or change?")
  })
})
