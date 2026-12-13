import { describe, expect, test } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import { forwardInitializationFailure, optionalStartupStep } from "./initialization"
import { createBeforeQuitHandler } from "./quit"

describe("optional start-up steps", () => {
  const refused = new Error("net::ERR_INSUFFICIENT_RESOURCES")

  test("a rejected optional step is reported and start-up goes on", async () => {
    const seen: unknown[] = []
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* optionalStartupStep(
          () => Promise.reject(refused),
          (error) => seen.push(error),
        )
        return "window created"
      }),
    )

    expect(Exit.isSuccess(exit) && exit.value).toBe("window created")
    expect(seen).toEqual([refused])
  })

  test("an optional step that never finishes is given up after its limit", async () => {
    const seen: unknown[] = []
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* optionalStartupStep(
          () => new Promise(() => {}),
          (error) => seen.push(error),
          20,
        )
        return "window created"
      }),
    )

    expect(Exit.isSuccess(exit) && exit.value).toBe("window created")
    expect(seen).toHaveLength(1)
  })

  test("Effect.promise with a catch does not do that: the rejection ends the pipeline", async () => {
    // What start-up did before: on macOS under Electron 45 the net log start rejected, the catch
    // never ran, and the app ended in its "could not start" box.
    const seen: unknown[] = []
    const exit = await Effect.runPromiseExit(
      Effect.promise(() => Promise.reject(refused)).pipe(Effect.catch((error) => Effect.sync(() => seen.push(error)))),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    expect(seen).toEqual([])
  })
})

describe("desktop initialization", () => {
  const failure = new Error("sidecar startup failed")
  const expectFailure = (exit: Exit.Exit<unknown, unknown>) => {
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isSuccess(exit)) return
    expect(Cause.squash(exit.cause)).toBe(failure)
  }

  test("forwards loading task failures before renderer initialization", () => {
    const exit = Effect.runSync(
      Effect.gen(function* () {
        const initialization = yield* Deferred.make<never, unknown>()
        yield* forwardInitializationFailure(initialization)(Effect.die(failure)).pipe(Effect.exit)
        return yield* Deferred.await(initialization).pipe(Effect.exit)
      }),
    )

    expectFailure(exit)
  })

  test("forwards loading task failures while renderer initialization waits", () => {
    const exit = Effect.runSync(
      Effect.gen(function* () {
        const initialization = yield* Deferred.make<never, unknown>()
        const waiting = yield* Deferred.await(initialization).pipe(Effect.exit, Effect.forkChild)
        yield* forwardInitializationFailure(initialization)(Effect.die(failure)).pipe(Effect.exit)
        return yield* Fiber.join(waiting)
      }),
    )

    expectFailure(exit)
  })
})

describe("before-quit lifecycle", () => {
  test("prevents quit until sidecars finish stopping, blocks duplicate quits in flight, then allows re-entered quit", async () => {
    let release!: () => void
    let stopCalls = 0
    let quitCalls = 0
    const handler = createBeforeQuitHandler(
      () => {
        stopCalls++
        return new Promise<void>((resolve) => {
          release = resolve
        })
      },
      () => {
        quitCalls++
        handler({ preventDefault: () => { throw new Error("should not prevent re-entered quit") } })
      },
      1000,
    )

    let firstPrevented = false
    handler({ preventDefault: () => (firstPrevented = true) })
    expect(firstPrevented).toBe(true)
    expect(stopCalls).toBe(1)
    expect(quitCalls).toBe(0)

    // Duplicate Cmd+Q while cleanup is still in progress must also preventDefault without starting a second stop
    let secondPrevented = false
    handler({ preventDefault: () => (secondPrevented = true) })
    expect(secondPrevented).toBe(true)
    expect(stopCalls).toBe(1)

    release()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(quitCalls).toBe(1)
  })

  test("enforces the hard deadline if sidecar cleanup hangs", async () => {
    let quitCalls = 0
    const handler = createBeforeQuitHandler(
      () => new Promise<void>(() => undefined),
      () => {
        quitCalls++
      },
      25,
    )

    let prevented = false
    handler({ preventDefault: () => (prevented = true) })
    expect(prevented).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(quitCalls).toBe(1)
  })
})
