import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { Session } from "../../src/session/session"
import { SessionID } from "../../src/session/schema"
import { askAct, askLook, FINAL_CONTROL, hostOf, markUsed, requireInteractive, setOriginSink, used } from "../../src/hands/access"
import { HandsError } from "../../src/hands/errors"

let counter = 0
const fresh = () => SessionID.make(`session_access_${++counter}`)

type Asked = { permission: string; patterns: readonly string[]; always: readonly string[]; metadata: Record<string, unknown> }
const fakeCtx = (sessionID: SessionID) => {
  const asked: Asked[] = []
  return {
    asked,
    ctx: {
      sessionID,
      ask: (input: Asked) =>
        Effect.sync(() => {
          asked.push(input)
        }),
    },
  }
}

const sessionsWith = (rules: { permission: string; pattern: string; action: string }[]) =>
  Layer.succeed(
    Session.Service,
    Session.Service.of({ get: () => Effect.succeed({ permission: rules }) } as unknown as Session.Interface),
  )

describe("hands access: ask helpers", () => {
  test("first askLook on a site carries the first-use risk, the second does not", async () => {
    const { ctx, asked } = fakeCtx(fresh())
    await Effect.runPromise(askLook(ctx as never, "https://a.test", "Reads the page"))
    await Effect.runPromise(askLook(ctx as never, "https://a.test", "Reads the page"))
    expect(asked[0].permission).toBe("browser")
    expect(asked[0].patterns).toEqual(["https://a.test"])
    expect(String(asked[0].metadata.risk)).toStartWith("First time Praex uses a.test")
    expect(asked[1].metadata.risk).toBeUndefined()
  })

  test("a resolved ask marks the origin used for that session only", async () => {
    const a = fakeCtx(fresh())
    const b = fakeCtx(fresh())
    expect(used(a.ctx.sessionID, "https://a.test")).toBe(false)
    await Effect.runPromise(askLook(a.ctx as never, "https://a.test", "x"))
    expect(used(a.ctx.sessionID, "https://a.test")).toBe(true)
    expect(used(b.ctx.sessionID, "https://a.test")).toBe(false)
    expect(used(a.ctx.sessionID, "https://other.test")).toBe(false)
  })

  test("a resolved ask tells the extension, after the ask and before the ask returns; a rejected one does not", async () => {
    const order: string[] = []
    const previous = setOriginSink(async (sessionID, origin) => {
      await Promise.resolve()
      order.push(`allow ${sessionID} ${origin}`)
    })
    try {
      const id = fresh()
      const ctx = { sessionID: id, ask: () => Effect.sync(() => void order.push("ask")) }
      await Effect.runPromise(askLook(ctx as never, "https://a.test", "x"))
      await Effect.runPromise(askAct(ctx as never, "https://b.test", { role: "button", name: "Go" }, "x"))
      expect(order).toEqual(["ask", `allow ${id} https://a.test`, "ask", `allow ${id} https://b.test`])
      order.length = 0
      await Effect.runPromiseExit(askLook({ sessionID: id, ask: () => Effect.die(new Error("rejected")) } as never, "https://c.test", "x"))
      expect(order).toEqual([])
      // an extension that cannot be reached does not fail the ask: the call that follows reports it
      setOriginSink(async () => {
        throw new Error("not running")
      })
      await Effect.runPromise(askLook(ctx as never, "https://d.test", "x"))
      expect(used(id, "https://d.test")).toBe(true)
    } finally {
      setOriginSink(previous)
    }
  })

  test("a rejected ask does not mark the origin used", async () => {
    const id = fresh()
    const ctx = { sessionID: id, ask: () => Effect.die(new Error("rejected")) }
    await Effect.runPromiseExit(askLook(ctx as never, "https://a.test", "x"))
    expect(used(id, "https://a.test")).toBe(false)
  })

  test("askAct on a used origin: final control names carry the click risk, others do not", async () => {
    const id = fresh()
    markUsed(id, "https://a.test")
    const { ctx, asked } = fakeCtx(id)
    await Effect.runPromise(askAct(ctx as never, "https://a.test", { role: "button", name: "Place order" }, "Click"))
    await Effect.runPromise(askAct(ctx as never, "https://a.test", { role: "button", name: "Next" }, "Click"))
    expect(asked[0].permission).toBe("browser_act")
    expect(asked[0].metadata.risk).toBe('Clicks "Place order" on a.test')
    expect(asked[0].always).toEqual(["https://a.test", "https://a.test/*"])
    expect(asked[1].metadata.risk).toBeUndefined()
  })

  test("askAct: Enter in a form uses the submit button name, a confirm dialog always counts", async () => {
    const id = fresh()
    markUsed(id, "https://shop.test")
    const { ctx, asked } = fakeCtx(id)
    await Effect.runPromise(
      askAct(ctx as never, "https://shop.test", { role: "textbox", name: "Note", submitName: "Pay now" }, "Key"),
    )
    await Effect.runPromise(
      askAct(ctx as never, "https://shop.test", { role: "textbox", name: "Note", submitName: "Next" }, "Key"),
    )
    await Effect.runPromise(askAct(ctx as never, "https://shop.test", { role: "button", name: "OK", dialog: true }, "Dialog"))
    expect(asked[0].metadata.risk).toBe('Clicks "Pay now" on shop.test')
    expect(asked[1].metadata.risk).toBeUndefined()
    expect(asked[2].metadata.risk).toBe('Clicks "OK" on shop.test')
  })

  test("first use wins over the final control text", async () => {
    const { ctx, asked } = fakeCtx(fresh())
    await Effect.runPromise(askAct(ctx as never, "https://shop.test", { role: "button", name: "Delete" }, "Click"))
    expect(String(asked[0].metadata.risk)).toStartWith("First time Praex uses shop.test")
    await Effect.runPromise(askAct(ctx as never, "https://shop.test", { role: "button", name: "Delete" }, "Click"))
    expect(asked[1].metadata.risk).toBe('Clicks "Delete" on shop.test')
  })

  test("a non-default port stays in the host text, a default one goes", () => {
    expect(hostOf("https://a.test")).toBe("a.test")
    expect(hostOf("https://a.test:443")).toBe("a.test")
    expect(hostOf("http://a.test:8080")).toBe("a.test:8080")
  })

  test("FINAL_CONTROL reads whole words only", () => {
    for (const name of ["Send", "Buy now", "Place order", "Confirm and pay", "Delete account", "Post"])
      expect(FINAL_CONTROL.test(name)).toBe(true)
    for (const name of ["Next", "Sender settings", "Reorder list", "Compost", "Search"]) expect(FINAL_CONTROL.test(name)).toBe(false)
  })
})

describe("hands access: interactive sessions", () => {
  const run = (rules: { permission: string; pattern: string; action: string }[]) =>
    Effect.runPromiseExit(requireInteractive({ sessionID: fresh() }).pipe(Effect.provide(sessionsWith(rules))))

  test("passes with a destructive rule", async () => {
    const exit = await run([{ permission: "destructive", pattern: "*", action: "ask" }])
    expect(Exit.isSuccess(exit)).toBe(true)
  })

  test("fails with a typed not_interactive HandsError without one", async () => {
    const error = await Effect.runPromise(
      requireInteractive({ sessionID: fresh() }).pipe(
        Effect.flip,
        Effect.provide(sessionsWith([{ permission: "bash", pattern: "*", action: "ask" }])),
      ),
    )
    expect(error).toBeInstanceOf(HandsError)
    expect(error.code).toBe("not_interactive")
  })
})
