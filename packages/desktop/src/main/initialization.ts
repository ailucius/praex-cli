import { Deferred, Effect } from "effect"

/**
 * A start-up step the app can run without (a diagnostics log, for example): when it rejects,
 * throws or is not done within `limit` milliseconds, `failed` is told and start-up goes on.
 * Effect.promise must not be used for such a step: it turns a rejection into a defect, which goes
 * past Effect.catch and ends start-up.
 */
export function optionalStartupStep(run: () => Promise<unknown>, failed: (error: unknown) => void, limit = 5_000) {
  return Effect.tryPromise({ try: run, catch: (error) => error }).pipe(
    Effect.timeout(limit),
    Effect.catch((error) => Effect.sync(() => failed(error))),
  )
}

export function forwardInitializationFailure<A>(initialization: Deferred.Deferred<A, unknown>) {
  return <B, E, R>(effect: Effect.Effect<B, E, R>) =>
    effect.pipe(Effect.tapCause((cause) => Deferred.failCause(initialization, cause)))
}
