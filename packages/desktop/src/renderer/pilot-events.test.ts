import { afterEach, expect, test } from "bun:test"
import { followEvents } from "./pilot-events"

const encoder = new TextEncoder()
const servers: { stop: (now: boolean) => unknown }[] = []
afterEach(() => servers.splice(0).forEach((server) => server.stop(true)))

function serve(status = 200) {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response(new ReadableStream<Uint8Array>({ start: (controller) => void (stream = controller) }), { status }),
  })
  servers.push(server)
  return {
    url: `http://127.0.0.1:${server.port}/event`,
    write: (text: string) => stream.enqueue(encoder.encode(text)),
  }
}

test("is ready only when the first event is here", async () => {
  const server = serve()
  const seen: string[] = []
  let ready = false
  const following = followEvents({
    url: server.url,
    headers: {},
    signal: new AbortController().signal,
    onEvent: (event) => seen.push(event.type ?? ""),
  }).then(() => (ready = true))
  await Bun.sleep(30)
  expect(ready).toBe(false)
  server.write('data: {"type":"server.connected","properties":{}}\n\n')
  await following
  expect(seen).toEqual(["server.connected"])
})

test("keeps following afterwards, also when an event arrives in pieces or cannot be read", async () => {
  const server = serve()
  const seen: string[] = []
  const following = followEvents({
    url: server.url,
    headers: {},
    signal: new AbortController().signal,
    onEvent: (event) => seen.push(event.type ?? ""),
  })
  await Bun.sleep(20)
  server.write('data: {"type":"server.connected"}\n\n')
  await following
  server.write('data: nonsense\n\ndata: {"type":"session')
  await Bun.sleep(20)
  server.write('.status"}\n\n')
  await Bun.sleep(20)
  expect(seen).toEqual(["server.connected", "session.status"])
})

test("does not hold up the message when there are no events", async () => {
  const input = { headers: {}, signal: new AbortController().signal, onEvent: () => {} }
  await followEvents({ ...input, url: serve(500).url })
  await followEvents({ ...input, url: "http://127.0.0.1:1/event" })
  await followEvents({ ...input, url: serve().url, patience: 20 })
})

test("ends when it is stopped", async () => {
  const server = serve()
  const stop = new AbortController()
  const following = followEvents({ url: server.url, headers: {}, signal: stop.signal, onEvent: () => {} })
  await Bun.sleep(20)
  stop.abort()
  await following
})
