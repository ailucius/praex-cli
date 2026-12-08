// node --test packaging/npm/build.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { publishStep, tarballUrl, waitForTarballs } from "./build.mjs"

function clock() {
  let t = 0
  return { now: () => t, sleep: async (ms) => void (t += ms) }
}

test("tarball URLs for plain and scoped names", () => {
  assert.equal(
    tarballUrl("praex-linux-x64", "0.1.63"),
    "https://registry.npmjs.org/praex-linux-x64/-/praex-linux-x64-0.1.63.tgz",
  )
  assert.equal(tarballUrl("@praex/cli", "0.1.63"), "https://registry.npmjs.org/@praex/cli/-/cli-0.1.63.tgz")
})

test("waits until every tarball downloads", async () => {
  const c = clock()
  const seen = []
  // linux appears after three checks, the Macs at once
  let linuxChecks = 0
  const fetchImpl = async (url, init) => {
    seen.push(init.method)
    if (url.includes("praex-linux-x64")) return { ok: ++linuxChecks >= 3 }
    return { ok: true }
  }
  await waitForTarballs(["praex-linux-x64", "praex-darwin-x64"], "0.1.63", { fetchImpl, ...c, everyMs: 20_000 })
  assert.equal(linuxChecks, 3)
  assert.equal(c.now(), 40_000)
  assert.ok(seen.every((m) => m === "HEAD"))
})

test("fails after the timeout and names what is missing", async () => {
  const c = clock()
  const fetchImpl = async (url) => ({ ok: !url.includes("praex-linux-x64") })
  await assert.rejects(
    waitForTarballs(["praex-linux-x64", "praex-darwin-arm64"], "0.1.63", {
      fetchImpl,
      ...c,
      timeoutMs: 60_000,
      everyMs: 20_000,
    }),
    /praex-linux-x64; @praex\/cli was NOT published/,
  )
})

test("a network error counts as not there yet", async () => {
  const c = clock()
  let calls = 0
  const fetchImpl = async () => {
    if (++calls === 1) throw new Error("ECONNRESET")
    return { ok: true }
  }
  await waitForTarballs(["praex-darwin-arm64"], "0.1.63", { fetchImpl, ...c })
  assert.equal(calls, 2)
})

test("a version already on npm is skipped in the dry run and the real run", () => {
  assert.equal(publishStep(false, true), "skip")
  assert.equal(publishStep(true, true), "skip")
  assert.equal(publishStep(false, false), "dry-run")
  assert.equal(publishStep(true, false), "publish")
})
