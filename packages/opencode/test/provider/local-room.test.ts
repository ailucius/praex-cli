import { describe, expect, test } from "bun:test"
import { cutNotice, isLocalUrl, looksCut, mayNotFit, ollamaRoom, promptEstimate } from "../../src/provider/local-room"

const url = "http://localhost:11434/v1"

describe("a local server that drops what does not fit", () => {
  // Measured with Ollama's usual room of 4,096 tokens, 1 Jan 2027: our estimate, its own count.
  test("what fits is never called cut", () => {
    for (const [sent, read] of [
      [1538, 2465],
      [3144, 2792],
      [4429, 3853],
    ])
      for (const room of [4096, 64_000, undefined])
        expect(cutNotice({ model: "qwen3", sent, read, room })).toBeUndefined()
  })

  test("a cut prompt is told from the reply's count: the room in old versions, half of it in new ones", () => {
    for (const read of [4096, 2050])
      for (const sent of [4700, 5600]) {
        expect(looksCut(sent, read)).toBe(true)
        expect(cutNotice({ model: "qwen3", sent, read, room: 4096 })).toContain("only 4,096 tokens")
      }
  })

  test("a prompt far too long for the room needs no count", () => {
    expect(cutNotice({ model: "qwen3", sent: 6300, room: 4096 })).toContain("OLLAMA_CONTEXT_LENGTH=64000 ")
    expect(cutNotice({ model: "qwen3", sent: 50_000, room: 4096 })).toContain("OLLAMA_CONTEXT_LENGTH=128000 ")
    // It may still fit, so the count at the end decides.
    expect(cutNotice({ model: "qwen3", sent: 5600, room: 4096 })).toBeUndefined()
    expect([mayNotFit(5600), mayNotFit(6300)]).toEqual([false, true])
  })

  test("a room with plenty of space is never called too small, whatever the count says", () => {
    for (const read of [undefined, 10, 2000, 4096])
      expect(cutNotice({ model: "qwen3", sent: 6300, read, room: 64_000 })).toBeUndefined()
  })

  test("nothing is said without a room and a count", () => {
    for (const read of [0, undefined]) expect(cutNotice({ model: "m", sent: 15517, read })).toBeUndefined()
  })

  test("another server: only a count far too low says so, without Ollama advice", () => {
    const text = cutNotice({ model: "qwen3", sent: 15517, read: 4096 })!
    expect(text).not.toContain("OLLAMA")
    expect(text).toContain("longer context")
  })

  test("asks Ollama for the room, and takes no answer for an answer", async () => {
    const reply = {
      models: [
        { name: "other:1b", context_length: 1 },
        { name: "qwen3:latest", context_length: 4096 },
      ],
    }
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (r) => (new URL(r.url).pathname === "/api/ps" ? Response.json(reply) : new Response("", { status: 404 })),
    })
    const at = `http://127.0.0.1:${server.port}/v1`
    expect(await ollamaRoom(at, "qwen3")).toBe(4096)
    expect(await ollamaRoom(at, "other:1b")).toBe(1)
    expect(await ollamaRoom(at, "still-loading")).toBe(0)
    using plain = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("<html>", { headers: { "content-type": "text/html" } }),
    })
    expect(await ollamaRoom(`http://127.0.0.1:${plain.port}/v1`, "qwen3")).toBeUndefined()
    expect(await ollamaRoom("http://127.0.0.1:1/v1", "qwen3")).toBe(0)
    expect(await ollamaRoom(undefined, "qwen3")).toBeUndefined()
  })

  test("local addresses", () => {
    for (const x of [
      url,
      "http://127.0.0.1:8080/v1",
      "http://[::1]:8000/v1",
      "http://192.168.1.20:11434/v1",
      "http://10.0.0.4:8000",
      "http://172.20.0.2:1",
      "http://mini.local:11434",
    ])
      expect(isLocalUrl(x)).toBe(true)
    for (const x of ["https://api.openai.com/v1", "http://172.32.0.1", "http://8.8.8.8", "not a url", "", undefined])
      expect(isLocalUrl(x)).toBe(false)
  })

  test("the estimate counts text and tools, and leaves pictures out", () => {
    const text = [{ role: "user" as const, content: "x".repeat(4000) }]
    const plain = promptEstimate(text, {})
    expect(plain).toBeGreaterThanOrEqual(1000)
    expect(plain).toBeLessThan(1030)
    const picture = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "x".repeat(4000) },
          { type: "file" as const, mediaType: "image/png", data: "A".repeat(900_000) },
        ],
      },
    ]
    expect(promptEstimate(picture, {})).toBeLessThan(1060)
    expect(
      promptEstimate([{ role: "user", content: [{ type: "image", image: new Uint8Array(50_000) }] }], {}),
    ).toBeLessThan(40)
    expect(
      promptEstimate(text, {
        read: {
          description: "y".repeat(2000),
          inputSchema: { jsonSchema: { type: "object", description: "z".repeat(2000) } },
        } as any,
      }),
    ).toBeGreaterThan(plain + 950)
  })
})
