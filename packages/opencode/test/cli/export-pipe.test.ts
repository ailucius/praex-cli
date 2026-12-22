import { expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { tmpdir } from "../fixture/fixture"

const pkgDir = path.resolve(import.meta.dir, "../..")
const entry = path.join(pkgDir, "src/index.ts")
const id = "ses_exportpipe00000000000000"
const text = "a long answer ".repeat(80_000)

function session(directory: string) {
  const time = { created: 1_760_000_000_000, updated: 1_760_000_000_000 }
  const message = "msg_exportpipe00000000000000"
  return {
    info: { id, slug: "export-pipe", projectID: "global", directory, title: "Export pipe", version: "0.0.0", time },
    messages: [
      {
        info: {
          id: message,
          sessionID: id,
          role: "user",
          time: { created: time.created },
          agent: "build",
          model: { providerID: "test", modelID: "test-model" },
        },
        parts: [{ id: "prt_exportpipe00000000000000", sessionID: id, messageID: message, type: "text", text }],
      },
    ],
  }
}

// A pipe holds far less than a long session. The CLI used to exit while most of the output was still waiting
// for the reader, so `praex export <id> | jq` got the first 64 to 200 KB, with exit code 0.
test("praex export writes the whole session to a pipe whose reader starts late", async () => {
  await using tmp = await tmpdir()
  const home = tmp.path
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    OPENCODE_TEST_HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local/share"),
    XDG_STATE_HOME: path.join(home, ".local/state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    OPENCODE_DB: "", // the test setup keeps its database in memory; two processes need a file
  }
  const file = path.join(home, "session.json")
  await fs.writeFile(file, JSON.stringify(session(home)))

  const imported = Bun.spawn([process.execPath, entry, "import", file], { cwd: pkgDir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const problem = await new Response(imported.stderr).text()
  expect(await imported.exited, problem).toBe(0)

  // node's child_process keeps the pipe unread until asked, like a slow program at the other end
  const { spawn } = await import("child_process")
  const child = spawn(process.execPath, [entry, "export", id], { cwd: pkgDir, env, stdio: ["ignore", "pipe", "ignore"] })
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve))
  child.stdout.pause()
  await Promise.race([exited, Bun.sleep(6_000)])
  const chunks: Buffer[] = []
  for await (const chunk of child.stdout) chunks.push(chunk as Buffer)
  const out = Buffer.concat(chunks).toString("utf8")

  expect(await exited).toBe(0)
  expect(out.length).toBeGreaterThan(text.length)
  expect(JSON.parse(out).messages[0].parts[0].text).toBe(text)
}, 60_000)
