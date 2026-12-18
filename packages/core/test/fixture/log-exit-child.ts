// Child process for log-flush.test.ts. It logs through a runtime that is never disposed and then exits at
// once, which is how the CLI ends a run.
import { Effect, ManagedRuntime } from "effect"
import { Observability } from "../../src/observability"

const runtime = ManagedRuntime.make(Observability.layer)
await runtime.runPromise(Effect.logInfo("first line"))
await runtime.runPromise(Effect.logInfo("last words before exit"))
process.exit(0)
