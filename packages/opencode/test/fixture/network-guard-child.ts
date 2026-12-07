// Spawned by test/lib/network-guard.test.ts with the guard-only preload: fetches argv[2] and prints the body.
// With "abort" as argv[3] the request is cancelled before it starts, so only the guard sees the host.
import { NetworkGuard } from "../lib/network-guard"

// Fail closed: if the preload did not install the guard, never send the request.
if (!Reflect.get(globalThis, NetworkGuard.marker)) {
  console.error("network guard not installed in this process")
  process.exit(3)
}
const response = await fetch(process.argv[2], { signal: process.argv[3] === "abort" ? AbortSignal.abort() : undefined })
console.log(await response.text())
