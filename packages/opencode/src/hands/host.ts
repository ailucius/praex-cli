import fs from "node:fs"
import net from "node:net"
import { HandsError, message } from "./errors"
import { ensureSocketDir, socketPath } from "./path"
import { LineDecoder, NativeDecoder, PROTOCOL_VERSION, encodeLine, encodeNative, type Event, type Request } from "./protocol"

// stdout belongs to Chrome. Only native frames may be written to it: no console output, no logging.

export type HostIO = {
  stdin: NodeJS.ReadableStream
  stdout: NodeJS.WritableStream
  socket?: string
}

type Client = { id: string; socket: net.Socket; sessions: Set<string> }

const isFatal = (error: HandsError) => error.message.includes("byte limit")

/** True when a live host answers on the path. A refused connect or a missing path means stale. */
function probe(file: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(file)
    s.once("connect", () => {
      s.destroy()
      resolve(true)
    })
    s.once("error", () => resolve(false))
  })
}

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
  if (await probe(file)) return busy()
  if (process.platform !== "win32") fs.rmSync(file, { force: true })

  const clients = new Map<string, Client>()
  let next = 0
  let extensionVersion: number | undefined

  const server = net.createServer((socket) => {
    socket.setEncoding("utf8")
    const client: Client = { id: `c${++next}`, socket, sessions: new Set() }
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
      for (const session of client.sessions) send({ id: 0, session, method: "session.release", params: {} })
    }
    socket.on("close", drop)
    socket.on("error", () => socket.destroy())
  })

  const taken = await new Promise<boolean>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => (error.code === "EADDRINUSE" ? resolve(true) : reject(error)))
    server.listen(file, () => resolve(false))
  })
  if (taken) return busy()
  if (process.platform !== "win32") fs.chmodSync(file, 0o600)

  // A reply carries the client id and goes to that client only; an event goes to the clients that used its session, or all.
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
      server.close(() => {
        if (process.platform !== "win32") fs.rmSync(file, { force: true })
        resolve()
      })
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
