import fs from "node:fs"
import net from "node:net"
import { message } from "./errors"
import { ensureSocketDir, socketPath } from "./path"
import { LineDecoder, NativeDecoder, PROTOCOL_VERSION, isFatal, encodeLine, encodeNative, type Event, type Request } from "./protocol"

// stdout belongs to Chrome. Only native frames may be written to it: no console output, no logging.

export type HostIO = {
  stdin: NodeJS.ReadableStream
  stdout: NodeJS.WritableStream
  socket?: string
}

type Client = { id: string; socket: net.Socket; sessions: Set<string>; counted: boolean }

/** "live" when a host answers; "stale" only on ECONNREFUSED or ENOENT; any other error is "unknown" and is never unlinked. */
function probe(file: string): Promise<"live" | "stale" | "unknown"> {
  return new Promise((resolve) => {
    const s = net.connect(file)
    s.once("connect", () => {
      s.destroy()
      resolve("live")
    })
    s.once("error", (e: NodeJS.ErrnoException) =>
      resolve(e.code === "ECONNREFUSED" || e.code === "ENOENT" ? "stale" : "unknown"),
    )
  })
}

const identity = (file: string) => {
  try {
    const st = fs.statSync(file)
    return { ino: st.ino, dev: st.dev }
  } catch {
    return undefined
  }
}
const same = (a?: { ino: number; dev: number }, b?: { ino: number; dev: number }) =>
  !!a && !!b && a.ino === b.ino && a.dev === b.dev

/**
 * Relay between Chrome (native messaging on stdin/stdout) and praex processes (line JSON on a local socket).
 * Resolves when Chrome closes stdin, or at once when another live host owns the socket.
 */
export async function runHost(io: HostIO): Promise<void> {
  const file = io.socket ?? socketPath()
  const send = (msg: object) => {
    try {
      io.stdout.write(encodeNative(msg))
    } catch {}
  }
  io.stdout.on("error", () => {})

  ensureSocketDir(file)
  const busy = () => send({ event: "busy_profile", params: {} } satisfies Event)

  const clients = new Map<string, Client>()
  /** Tells the extension how many praex processes are connected, so its popup can say whether praex is running. */
  let extensionKnown = false
  const announce = () => {
    if (!extensionKnown) return
    send({ event: "clients", params: { count: [...clients.values()].filter((c) => c.counted).length } } satisfies Event)
  }
  let next = 0
  let extensionVersion: number | undefined

  const server = net.createServer((socket) => {
    socket.setEncoding("utf8")
    const client: Client = { id: `c${++next}`, socket, sessions: new Set(), counted: false }
    clients.set(client.id, client)
    const lines = new LineDecoder({
      onError: (error) => {
        if (isFatal(error)) socket.destroy()
      },
    })
    socket.on("data", (chunk: string) => {
      let msgs: object[]
      try {
        msgs = lines.push(chunk)
      } catch {
        socket.destroy()
        return
      }
      for (const raw of msgs) {
        const req = raw as Request
        if (typeof req?.id !== "number" || typeof req.method !== "string") continue
        if (typeof req.session === "string") client.sessions.add(req.session)
        // A praex process counts from its first request, so a bare connection (a probe) does not.
        if (!client.counted) {
          client.counted = true
          announce()
        }
        if (req.method === "hello" && extensionVersion !== undefined && extensionVersion !== PROTOCOL_VERSION) {
          socket.write(
            encodeLine({ id: req.id, error: { code: "protocol_mismatch", message: message("protocol_mismatch") } }),
          )
          continue
        }
        send({ ...req, client: client.id })
      }
    })
    const drop = () => {
      if (!clients.delete(client.id)) return
      if (client.counted) announce()
      for (const session of client.sessions) send({ id: 0, session, method: "session.release", params: {} })
    }
    socket.on("close", drop)
    socket.on("error", () => socket.destroy())
  })

  // Bind first. Only when the path is taken, probe it: a live host means busy; a dead socket file is
  // removed only if it is still the same file after the probe, then we bind once more.
  const bind = () =>
    new Promise<boolean>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => (error.code === "EADDRINUSE" ? resolve(true) : reject(error))
      server.once("error", onError)
      server.listen(file, () => {
        server.off("error", onError)
        resolve(false)
      })
    })
  let taken = await bind()
  if (taken && process.platform !== "win32") {
    const before = identity(file)
    const state = await probe(file)
    if (state === "stale" && same(before, identity(file))) {
      fs.rmSync(file, { force: true })
      taken = await bind()
    }
  }
  if (taken) return busy()
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(file, 0o600)
    } catch {} // the path can vanish under a racing start; identity below is then undefined and nothing is unlinked
  }
  const mine = process.platform === "win32" ? undefined : identity(file)

  const toClients = (msg: any) => {
    const { client, ...rest } = msg
    const line = encodeLine(rest)
    if (typeof client === "string") {
      clients.get(client)?.socket.write(line)
      return
    }
    for (const c of clients.values()) {
      if (rest.session === undefined || c.sessions.has(rest.session)) c.socket.write(line)
    }
  }

  return new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      toClients({ event: "extension.disconnected", params: {} } satisfies Event)
      for (const c of clients.values()) c.socket.destroy()
      if (process.platform === "win32" || same(mine, identity(file))) {
        server.close(() => {
          fs.rmSync(file, { force: true })
          resolve()
        })
      } else {
        // The path now belongs to another host. server.close() would unlink it by name (libuv does this
        // unconditionally), so leave the orphan listener open but unreferenced; the process is exiting anyway.
        server.unref()
        resolve()
      }
    }
    const decoder = new NativeDecoder({
      onError: (error) => {
        if (isFatal(error)) finish()
      },
    })
    io.stdin.on("data", (chunk) => {
      if (done) return
      let msgs: object[]
      try {
        msgs = decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
      } catch {
        return finish()
      }
      for (const raw of msgs as any[]) {
        if (raw?.method === "hello" && typeof raw.params?.version === "number") {
          extensionVersion = raw.params.version
          extensionKnown = true
          announce()
          continue
        }
        if (raw && typeof raw === "object") toClients(raw)
      }
    })
    io.stdin.on("end", finish)
    io.stdin.on("close", finish)
    io.stdin.on("error", finish)
  })
}
