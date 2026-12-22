import { $ } from "bun"
import { expect, test } from "bun:test"
import path from "path"
import { Watcher } from "@opencode-ai/core/filesystem/watcher"
import { tmpdir } from "../fixture/tmpdir"

// Linux allows each user a fixed number of inotify instances, and editors use many of them. A private user
// namespace has its own count, so the limit can be reached here without touching the machine.
const inNamespace = (limit: number, command: string[]) =>
  Bun.spawn(
    ["unshare", "-Ur", "sh", "-c", `echo ${limit} > /proc/sys/user/max_inotify_instances && exec "$@"`, "sh", ...command],
    { stdout: "pipe", stderr: "pipe", timeout: 8_000, killSignal: "SIGKILL" },
  )

const possible =
  process.platform === "linux" &&
  Watcher.hasNativeBinding() &&
  (await inNamespace(0, ["true"]).exited.catch(() => 1)) === 0

for (const limit of [0, 64]) {
  test.skipIf(!possible)(`the program carries on with ${limit} file watchers left`, async () => {
    await using tmp = await tmpdir()
    await $`git init -q`.cwd(tmp.path).quiet()
    const run = inNamespace(limit, [
      process.execPath,
      path.join(import.meta.dir, "../fixture/watcher-limit.ts"),
      tmp.path,
    ])
    const [out, code] = await Promise.all([new Response(run.stdout).text(), run.exited])
    expect({ out: out.trim().split("\n").at(-1), code }).toEqual({ out: "carried on", code: 0 })
    expect(out.includes("file watcher limit")).toBe(limit === 0)
  }, 15_000)
}
