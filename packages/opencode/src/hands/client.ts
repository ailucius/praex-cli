import net from "node:net"
import { HandsError, TOO_LARGE } from "./errors"
import { socketPath, verifySocketDir } from "./path"
import { LineDecoder, PROTOCOL_VERSION, encodeLine, isFatal, type Event, type Method, type Response } from "./protocol"

type Pending = { resolve: (value: any) => void; reject: (error: unknown) => void; done: () => void }
type CallOptions = { signal?: AbortSignal; timeoutMs?: number; title?: string }

/** The largest request this side sends, well under the browser's 1 MB limit for one message. */
const MAX_REQUEST_BYTES = 256 * 1024

const abortError = () => Object.assign(new Error("The operation was aborted."), { name: "AbortError" })

/** Client for the Hands host socket. Uses node:net only, so it runs on Bun and on Node. */
export class HandsClient {
  private nextId = 0
  private readonly pending = new Map<number, Pending>()
  private readonly listeners = new Map<Event["event"], Set<(e: Event) => void>>()
  private closed = false

  private constructor(private readonly socket: net.Socket) {
    socket.setEncoding("utf8")
    const lines = new LineDecoder({ onError: (error) => isFatal(error) && this.shutdown() })
    socket.on("data", (chunk: string) => {
      let msgs: object[]
      try {
        msgs = lines.push(chunk)
      } catch {
        return this.shutdown()
      }
      for (const msg of msgs) this.receive(msg as Response & Partial<Event>)
    })
    socket.on("close", () => this.shutdown())
    socket.on("error", () => this.shutdown())
    // An idle connection must not keep a one-shot process alive: the socket is only ref'd while a call is pending.
    socket.unref()
  }

  private updateRef() {
    if (this.closed) return
    if (this.pending.size > 0) this.socket.ref()
    else this.socket.unref()
  }

  /** Connects and checks the protocol version. `timeoutMs` (default 2000) covers connect plus hello. */
  static async connect(opts: { socket?: string; timeoutMs?: number } = {}): Promise<HandsClient> {
    const file = opts.socket ?? socketPath()
    const timeoutMs = opts.timeoutMs ?? 2000
    verifySocketDir(file)
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect(file)
      const timer = setTimeout(() => fail(new HandsError("timeout")), timeoutMs)
      const fail = (error: HandsError) => {
        clearTimeout(timer)
        s.destroy()
        reject(error)
      }
      s.once("connect", () => {
        clearTimeout(timer)
        s.removeAllListeners("error")
        resolve(s)
      })
      s.once("error", (cause) => fail(Object.assign(new HandsError("not_running"), { cause })))
    })
    const client = new HandsClient(socket)
    try {
      const reply = await client.request<{ version?: number }>("", "hello", { version: PROTOCOL_VERSION }, { timeoutMs })
      if (reply?.version !== PROTOCOL_VERSION) throw new HandsError("protocol_mismatch")
    } catch (error) {
      client.close()
      throw error
    }
    return client
  }

  call<T = unknown>(session: string, method: Method, params: Record<string, unknown>, opts: CallOptions = {}): Promise<T> {
    return this.request<T>(session, method, params, { ...opts, timeoutMs: opts.timeoutMs ?? 30_000 })
  }

  on(event: Event["event"], fn: (e: Event) => void): () => void {
    const set = this.listeners.get(event) ?? new Set()
    set.add(fn)
    this.listeners.set(event, set)
    return () => void set.delete(fn)
  }

  close() {
    this.shutdown()
  }

  private request<T>(session: string, method: Method, params: Record<string, unknown>, opts: CallOptions): Promise<T> {
    if (this.closed) return Promise.reject(new HandsError("not_running"))
    if (opts.signal?.aborted) return Promise.reject(opts.signal.reason ?? abortError())
    const id = ++this.nextId
    const req = { id, session, method, params, ...(opts.title === undefined ? {} : { title: opts.title }) }
    const line = encodeLine(req)
    // The browser takes at most 1 MB per message from the host; refusing here keeps the connection usable.
    if (Buffer.byteLength(line) > MAX_REQUEST_BYTES) return Promise.reject(new HandsError("failed", TOO_LARGE))
    return new Promise<T>((resolve, reject) => {
      const timer = opts.timeoutMs
        ? setTimeout(() => settle(() => reject(new HandsError("timeout"))), opts.timeoutMs)
        : undefined
      const onAbort = () => settle(() => reject(opts.signal?.reason ?? abortError()))
      const done = () => {
        clearTimeout(timer)
        opts.signal?.removeEventListener("abort", onAbort)
      }
      const settle = (fn: () => void) => {
        if (!this.pending.delete(id)) return
        this.updateRef()
        done()
        fn()
      }
      this.pending.set(id, { resolve, reject, done })
      this.updateRef()
      opts.signal?.addEventListener("abort", onAbort, { once: true })
      this.socket.write(line, (error) => error && this.shutdown())
    })
  }

  private receive(msg: Response & Partial<Event>) {
    if (typeof msg.event === "string") {
      try {
        for (const fn of [...(this.listeners.get(msg.event) ?? [])]) {
          try {
            fn(msg as Event)
          } catch {} // a throwing listener must not break the socket handler or its siblings
        }
      } finally {
        if (msg.event === "extension.disconnected") this.shutdown()
      }
      return
    }
    const entry = typeof msg.id === "number" ? this.pending.get(msg.id) : undefined
    if (!entry) return // late reply after abort or timeout
    this.pending.delete(msg.id)
    this.updateRef()
    entry.done()
    if (msg.error) entry.reject(new HandsError(msg.error.code, msg.error.message))
    else entry.resolve(msg.result)
  }

  private shutdown() {
    if (this.closed) return
    this.closed = true
    this.socket.destroy()
    for (const entry of this.pending.values()) {
      entry.done()
      entry.reject(new HandsError("not_running"))
    }
    this.pending.clear()
  }
}

let shared: Promise<HandsClient> | undefined

/** One shared connection per process. A dropped or failed connection is replaced on the next call. */
export function getClient(): Promise<HandsClient> {
  let p: Promise<HandsClient>
  if (shared) {
    p = shared
  } else {
    p = shared = HandsClient.connect().catch((error) => {
      if (shared === p) shared = undefined
      throw error
    })
  }
  return p.then((client) => {
    if (!(client as any).closed) return client
    if (shared === p) shared = undefined
    return getClient()
  })
}
