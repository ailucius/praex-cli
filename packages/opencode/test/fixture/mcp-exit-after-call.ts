// A real stdio MCP server for test/mcp/reconnect-real.test.ts: one tool, and the process exits right after it answers
// a call, the way a crashing or idle-timed-out server drops its connection. Each start appends a line to argv[2].
import { appendFileSync } from "node:fs"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"

const starts = process.argv[2]
if (starts) appendFileSync(starts, `${process.pid}\n`)

const server = new McpServer({ name: "exit-after-call", version: "1" })
server.registerTool("whoami", { description: "Says which process answered" }, async () => {
  setTimeout(() => process.exit(0), 50)
  return { content: [{ type: "text", text: `pid ${process.pid}` }] }
})
await server.connect(new StdioServerTransport())
