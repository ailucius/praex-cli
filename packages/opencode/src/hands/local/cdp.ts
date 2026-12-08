export type CdpEvent = { method: string; params: Record<string, any>; sessionId?: string }

export interface Cdp {
  send<T = any>(method: string, params?: object, sessionId?: string): Promise<T>
  on(fn: (e: CdpEvent) => void): () => void
  close(): void
  readonly closed: Promise<void>
}

type Pending = { resolve(v: any): void; reject(e: Error): void }

/** Chrome DevTools Protocol over the --remote-debugging-pipe pair: JSON messages, each ended by a NUL byte. */
export function connectPipe(toBrowser: NodeJS.WritableStream, fromBrowser: NodeJS.ReadableStream): Cdp {
  const pending = new Map<number, Pending>()
  const listeners = new Set<(e: CdpEvent) => void>()
  let nextId = 1
  let buffer = ""
  let done = false
  let finish!: () => void
  const closed = new Promise<void>((r) => (finish = r))

  const shutdown = (reason: string) => {
    if (done) return
    done = true
    const err = new Error(reason)
    for (const p of pending.values()) p.reject(err)
    pending.clear()
    listeners.clear()
    finish()
  }

  const handle = (text: string) => {
    let msg: any
    try {
      msg = JSON.parse(text)
    } catch {
      return
    }
    if (typeof msg.id === "number") {
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      if (msg.error) p.reject(new Error(msg.error.message ?? "Browser error"))
      else p.resolve(msg.result ?? {})
      return
    }
    if (typeof msg.method === "string") {
      const event: CdpEvent = { method: msg.method, params: msg.params ?? {} }
      if (msg.sessionId) event.sessionId = msg.sessionId
      for (const fn of [...listeners]) {
        try {
          fn(event)
        } catch {}
      }
    }
  }

  fromBrowser.setEncoding?.("utf8")
  fromBrowser.on("data", (chunk: string | Buffer) => {
    buffer += chunk.toString()
    let i: number
    while ((i = buffer.indexOf("\0")) >= 0) {
      const frame = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      if (frame) handle(frame)
    }
  })
  fromBrowser.on("end", () => shutdown("The browser connection closed"))
  fromBrowser.on("close", () => shutdown("The browser connection closed"))
  fromBrowser.on("error", () => shutdown("The browser connection failed"))
  toBrowser.on("error", () => shutdown("The browser connection failed"))

  return {
    send(method, params, sessionId) {
      if (done) return Promise.reject(new Error("The browser connection is closed"))
      const id = nextId++
      const frame: Record<string, unknown> = { id, method, params: params ?? {} }
      if (sessionId) frame.sessionId = sessionId
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        try {
          toBrowser.write(JSON.stringify(frame) + "\0")
        } catch (e) {
          pending.delete(id)
          reject(e instanceof Error ? e : new Error(String(e)))
        }
      })
    },
    on(fn) {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
    close() {
      shutdown("The browser connection is closed")
      try {
        toBrowser.end?.()
      } catch {}
    },
    closed,
  }
}
