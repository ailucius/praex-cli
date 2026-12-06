// 6 Dec: the drop-and-reconnect path (port of upstream opencode #62756) against a REAL stdio MCP server and the real SDK
// transport. The server exits after every call; the tools must stay and the next call must start it again.
// Other MCP test files replace the SDK with mock.module, which lasts for the whole bun process, so inside a full
// `bun test` run this file starts itself again in a fresh process (PRAEX_MCP_REAL_INNER=1) and checks that run.
import path from "node:path"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import type { MCP as MCPNS } from "../../src/mcp/index"
import { MCP } from "../../src/mcp/index"
import { testEffect } from "../lib/effect"

const it = testEffect(MCP.defaultLayer)
const FIXTURE = path.join(import.meta.dir, "../fixture/mcp-exit-after-call.ts")

const call = (tool: any) =>
  Effect.promise(() => tool.execute({}, { toolCallId: "t1", messages: [] }) as Promise<{ content: { text: string }[] }>)

const NAME = "a real stdio server that exits after a call keeps its tools, and the next call starts it again"

if (process.env.PRAEX_MCP_REAL_INNER !== "1") {
  test(`${NAME} (own process, real SDK)`, async () => {
    const child = Bun.spawn([process.execPath, "test", "--timeout", "30000", import.meta.path], {
      cwd: path.join(import.meta.dir, "../.."),
      env: { ...process.env, PRAEX_MCP_REAL_INNER: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      Bun.readableStreamToText(child.stdout),
      Bun.readableStreamToText(child.stderr),
    ])
    const output = stdout + stderr
    expect(code, output).toBe(0)
    expect(output).toContain(" 1 pass")
    expect(output).toContain(" 0 fail")
  }, 60_000)
}

if (process.env.PRAEX_MCP_REAL_INNER === "1")
  it.instance(
    NAME,
    () =>
      MCP.Service.use((mcp: MCPNS.Interface) =>
        Effect.gen(function* () {
          const dir = mkdtempSync(path.join(tmpdir(), "praex-mcp-real-"))
          const starts = path.join(dir, "starts")
          try {
            const added = yield* mcp.add("real", { type: "local", command: [process.execPath, FIXTURE, starts] })
            expect((added.status as Record<string, MCPNS.Status>)["real"].status).toBe("connected")
            const tool = (yield* mcp.tools())["real_whoami"]
            expect(tool).toBeDefined()

            const first = (yield* call(tool)).content[0].text
            expect(first).toMatch(/^pid \d+$/)

            // the process exits 50 ms after answering; wait for the transport to report the close
            let status = (yield* mcp.status())["real"]
            for (let i = 0; i < 60 && status.status === "connected"; i++) {
              yield* Effect.promise(() => new Promise((r) => setTimeout(r, 50)))
              status = (yield* mcp.status())["real"]
            }
            expect(status.status).toBe("failed")
            expect(Object.keys(yield* mcp.tools())).toEqual(["real_whoami"])

            const second = (yield* call((yield* mcp.tools())["real_whoami"])).content[0].text
            expect(second).toMatch(/^pid \d+$/)
            expect(second).not.toBe(first)
            expect(readFileSync(starts, "utf8").trim().split("\n").length).toBe(2)
            expect((yield* mcp.status())["real"].status).toBe("connected")
          } finally {
            yield* mcp.disconnect("real").pipe(Effect.ignore)
            rmSync(dir, { recursive: true, force: true })
          }
        }),
      ),
    { config: { mcp: {} } },
  )
