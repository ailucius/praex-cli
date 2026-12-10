// A real scheduled run through the operating system's scheduler, with a built praex binary:
// add a schedule, check the OS entry, start it through the OS (not `praex schedule run`), wait for the run record,
// check the result branch, then remove it and check that the OS entry is gone.
//
//   bun test/schedule/os-smoke.ts --bin <path to a built praex>
//
// The model is a stand-in served from this process: its first answer asks the write tool for NOTES.md in the run's
// working folder, its second answer is "done". No network model and no sign-in are used.
//
// Linux and macOS run with temporary XDG folders, which the schedule keeps for its runs, so your own Praex folders are
// not touched. Windows does not keep XDG values (see the README), so there the run uses the default Praex folders:
// it runs only on CI (CI=true), and never over an existing config.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const NAME = "ci-smoke"
const WAIT_MS = 240_000
const started = Date.now()

function fail(msg: string): never {
  console.error(`OS SMOKE FAIL: ${msg}`)
  process.exit(1)
}

const argv = process.argv.slice(2)
const binArg = argv[argv.indexOf("--bin") + 1]
if (!argv.includes("--bin") || !binArg) fail("usage: bun test/schedule/os-smoke.ts --bin <praex binary>")
const bin = path.resolve(binArg)
if (!fs.existsSync(bin)) fail(`no binary at ${bin}`)

const platform = process.platform
if (platform !== "linux" && platform !== "darwin" && platform !== "win32") fail(`not supported on ${platform}`)

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "praex-os-smoke-")))
const env: Record<string, string> = {}
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
if (platform === "win32") {
  if (process.env.CI !== "true") fail("on Windows this uses your own Praex folders, so it runs only on CI (CI=true)")
} else {
  for (const [key, dir] of [
    ["XDG_CONFIG_HOME", "config"],
    ["XDG_DATA_HOME", "data"],
    ["XDG_STATE_HOME", "state"],
    ["XDG_CACHE_HOME", "cache"],
  ]) {
    env[key] = path.join(root, "xdg", dir)
    fs.mkdirSync(env[key], { recursive: true })
  }
}

async function run(cmd: string[], cwd = root) {
  const p = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  return { code: await p.exited, out: (out + err).trim() }
}

// ---- stand-in model ------------------------------------------------------------------------------------------------
let calls = 0
const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
      : ""
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (!new URL(req.url).pathname.endsWith("/chat/completions"))
      return Response.json({}, { headers: { "content-type": "application/json" } })
    const body = (await req.json()) as {
      stream?: boolean
      messages?: { role: string; content: unknown }[]
      tools?: { function?: { name?: string } }[]
    }
    calls++
    const msgs = body.messages ?? []
    const dir = msgs
      .map((m) =>
        textOf(m.content)
          .match(/Working directory: (.+)/)?.[1]
          ?.trim(),
      )
      .find(Boolean)
    const hasWrite = (body.tools ?? []).some((t) => t.function?.name === "write")
    const toolCall = !msgs.some((m) => m.role === "tool") && hasWrite && !!dir
    console.log(`  model call ${calls}: ${toolCall ? `write ${path.join(dir!, "NOTES.md")}` : "done"}`)
    const args = JSON.stringify({ filePath: path.join(dir ?? ".", "NOTES.md"), content: "scheduled ok\n" })
    const base = {
      id: `smoke-${calls}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "edit",
    }
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    const call = { id: "call_1", type: "function", function: { name: "write", arguments: args } }
    if (!body.stream) {
      const message = toolCall
        ? { role: "assistant", content: null, tool_calls: [call] }
        : { role: "assistant", content: "done" }
      return Response.json({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message, finish_reason: toolCall ? "tool_calls" : "stop" }],
        usage,
      })
    }
    const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`
    const chunks = toolCall
      ? [
          sse({
            ...base,
            choices: [
              { index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, ...call }] }, finish_reason: null },
            ],
          }),
          sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage }),
        ]
      : [
          sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] }),
          sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }),
        ]
    return new Response(chunks.join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  },
})

// ---- the OS side ---------------------------------------------------------------------------------------------------
const uid = process.getuid?.() ?? 0
const os_ = {
  linux: {
    entry: () => run(["systemctl", "--user", "is-enabled", `praex-schedule-${NAME}.timer`]),
    start: () => run(["systemctl", "--user", "start", "--no-block", `praex-schedule-${NAME}.service`]),
    detail: () => run(["systemctl", "--user", "status", "--no-pager", `praex-schedule-${NAME}.service`]),
  },
  darwin: {
    entry: () => run(["launchctl", "print", `gui/${uid}/ai.praex.schedule.${NAME}`]),
    start: () => run(["launchctl", "kickstart", `gui/${uid}/ai.praex.schedule.${NAME}`]),
    detail: () => run(["launchctl", "print", `gui/${uid}/ai.praex.schedule.${NAME}`]),
  },
  win32: {
    entry: () => run(["schtasks", "/Query", "/TN", `\\Praex\\${NAME}`]),
    start: () => run(["schtasks", "/Run", "/TN", `\\Praex\\${NAME}`]),
    detail: () => run(["schtasks", "/Query", "/TN", `\\Praex\\${NAME}`, "/V", "/FO", "LIST"]),
  },
}[platform]

const repo = path.join(root, "repo")
const praex = (...a: string[]) => run([bin, ...a], repo)
let added = false
let wroteConfig: string | undefined

async function cleanup() {
  if (added) await praex("schedule", "remove", NAME)
  if (wroteConfig) fs.rmSync(wroteConfig, { force: true })
  server.stop(true)
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {}
}

async function check(ok: boolean, msg: string, diag?: () => Promise<string>) {
  if (ok) return console.log(`ok   ${msg}`)
  console.error(`FAIL ${msg}`)
  if (diag) console.error(await diag())
  await cleanup()
  fail(msg)
}

async function diagnostics() {
  const lines = [`model calls: ${calls}`, `--- praex schedule runs\n${(await praex("schedule", "runs")).out}`]
  lines.push(`--- OS entry\n${(await os_.detail()).out}`)
  const log = path.join(paths.data ?? "", "schedule", "logs", `${NAME}.log`)
  if (fs.existsSync(log)) lines.push(`--- ${log}\n${fs.readFileSync(log, "utf8").slice(-4000)}`)
  return lines.join("\n")
}

console.log(`praex OS smoke on ${platform}: ${bin}`)
console.log(`version ${(await run([bin, "--version"])).out}`)

// a git repository with one commit
fs.mkdirSync(repo, { recursive: true })
fs.writeFileSync(path.join(repo, "README.md"), "# smoke\n")
for (const args of [
  ["init", "-q"],
  ["add", "README.md"],
  ["-c", "user.name=smoke", "-c", "user.email=smoke@example.com", "commit", "-q", "-m", "init"],
]) {
  const r = await run(["git", ...args], repo)
  await check(r.code === 0, `git ${args.join(" ")}`, async () => r.out)
}
const startBranch = (await run(["git", "branch", "--show-current"], repo)).out

// the stand-in model goes in the config praex reads in the scheduled run
const paths: Record<string, string> = {}
for (const line of (await praex("debug", "paths")).out.split(/\r?\n/)) {
  const m = line.match(/^(\w+)\s+(.+)$/)
  if (m) paths[m[1]] = m[2].trim()
}
await check(!!paths.config && !!paths.data, `praex debug paths gives config and data (${paths.config})`)
const existing = ["praex.json", "praex.jsonc", "opencode.json", "opencode.jsonc", "config.json"].filter((f) =>
  fs.existsSync(path.join(paths.config, f)),
)
await check(existing.length === 0, `no config in ${paths.config} yet (never overwritten)`, async () =>
  existing.join(", "),
)
fs.mkdirSync(paths.config, { recursive: true })
wroteConfig = path.join(paths.config, "praex.json")
fs.writeFileSync(
  wroteConfig,
  JSON.stringify(
    {
      $schema: "https://praex.ai/config.json",
      provider: {
        smoke: {
          npm: "@ai-sdk/openai-compatible",
          name: "Smoke stand-in",
          options: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "smoke" },
          models: { edit: { name: "Smoke edit", tool_call: true } },
        },
      },
      model: "smoke/edit",
    },
    null,
    2,
  ),
)

const add = await praex(
  "schedule",
  "add",
  "Add the line 'scheduled ok' to NOTES.md",
  "--at",
  "daily 03:00",
  "--name",
  NAME,
  "--model",
  "smoke/edit",
  "--quiet",
)
added = add.code === 0
console.log(add.out.replace(/^/gm, "  "))
await check(add.code === 0, "praex schedule add")
const entry = await os_.entry()
await check(entry.code === 0, "the OS scheduler has the entry", async () => entry.out)

const start = await os_.start()
await check(start.code === 0, "the OS scheduler starts the run", async () => start.out)

let line = ""
while (Date.now() - started < WAIT_MS) {
  await Bun.sleep(3000)
  line = (await praex("schedule", "runs")).out.split(/\r?\n/).find((l) => l.includes(` ${NAME} `)) ?? ""
  if (line) break
}
await check(!!line, `a run record appears within ${WAIT_MS / 1000} s`, diagnostics)
console.log(`  ${line}`)
await check(
  /\bok\b/.test(line) && line.includes(`praex/schedule/${NAME}/`),
  "the run ended ok on a result branch",
  diagnostics,
)

const branch = line.match(/praex\/schedule\/\S+/)?.[0] ?? ""
const notes = await run(["git", "show", `${branch}:NOTES.md`], repo)
await check(notes.code === 0 && notes.out.includes("scheduled ok"), `NOTES.md on ${branch}`, async () => notes.out)
const here = (await run(["git", "branch", "--show-current"], repo)).out
await check(here === startBranch && !fs.existsSync(path.join(repo, "NOTES.md")), "your own checkout is untouched")

const remove = await praex("schedule", "remove", NAME)
added = remove.code !== 0
await check(remove.code === 0, "praex schedule remove", async () => remove.out)
const gone = await os_.entry()
await check(gone.code !== 0, "the OS entry is gone", async () => gone.out)
const list = await praex("schedule", "list")
await check(
  !list.out.includes(` ${NAME} `) && !list.out.includes(`${NAME}:`),
  "praex schedule list no longer shows it",
  async () => list.out,
)
const kept = await run(["git", "branch", "--list", `praex/schedule/${NAME}/*`], repo)
await check(kept.out.includes(branch), "the result branch is kept", async () => kept.out)

await cleanup()
console.log(`OS SMOKE PASS ${platform} in ${Math.round((Date.now() - started) / 1000)} s (${calls} model calls)`)
process.exit(0)
