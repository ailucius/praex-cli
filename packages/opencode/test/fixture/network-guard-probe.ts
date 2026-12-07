// Spawned by test/lib/network-guard.test.ts through NetworkGuard.bunArgs: prints whether the guard is installed.
// It makes no request.
import { NetworkGuard } from "../lib/network-guard"

console.log(Reflect.get(globalThis, NetworkGuard.marker) ? "guarded" : "unguarded")
