import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { connectPipe, type CdpEvent } from "../../../src/hands/local/cdp"

const setup = () => {
  const toBrowser = new PassThrough()
  const fromBrowser = new PassThrough()
  return { toBrowser, fromBrowser, cdp: connectPipe(toBrowser, fromBrowser) }
}

test("a reply finds its call by id across split frames", async () => {
  const { toBrowser, fromBrowser, cdp } = setup()
  const sent: string[] = []
  toBrowser.on("data", (d) => sent.push(d.toString()))
  const p = cdp.send("Browser.getVersion", { a: 1 })
  await new Promise((r) => setTimeout(r, 10))
  expect(sent.join("")).toBe('{"id":1,"method":"Browser.getVersion","params":{"a":1}}\0')
  fromBrowser.write('{"id":1,"res')
  await new Promise((r) => setTimeout(r, 10))
  fromBrowser.write('ult":{"a":1}}\0')
  expect(await p).toEqual({ a: 1 })
})

test("an event with a sessionId reaches on() with it", async () => {
  const { fromBrowser, cdp } = setup()
  const got: CdpEvent[] = []
  const off = cdp.on((e) => got.push(e))
  fromBrowser.write('{"method":"Page.loadEventFired","params":{"t":1},"sessionId":"S1"}\0')
  await new Promise((r) => setTimeout(r, 10))
  expect(got).toEqual([{ method: "Page.loadEventFired", params: { t: 1 }, sessionId: "S1" }])
  off()
  fromBrowser.write('{"method":"X","params":{}}\0')
  await new Promise((r) => setTimeout(r, 10))
  expect(got.length).toBe(1)
})

test("an error reply rejects with the browser's message", async () => {
  const { fromBrowser, cdp } = setup()
  const p = cdp.send("Target.attachToTarget", {})
  fromBrowser.write('{"id":1,"error":{"message":"No target"}}\0')
  await expect(p).rejects.toThrow("No target")
})

test("every pending call fails when the pipe closes", async () => {
  const { fromBrowser, cdp } = setup()
  const settle = (p: Promise<unknown>) => p.then(() => "resolved", (e: Error) => e.message)
  const a = settle(cdp.send("A"))
  const b = settle(cdp.send("B"))
  fromBrowser.end()
  expect(await a).toMatch(/closed/)
  expect(await b).toMatch(/closed/)
  await cdp.closed
  await expect(cdp.send("C")).rejects.toThrow()
})
