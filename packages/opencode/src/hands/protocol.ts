import { HandsError, type HandsErrorCode } from "./errors"

/** 2: every page request names the site it was asked about. Each side refuses the other's different version at hello. */
export const PROTOCOL_VERSION = 2

/**
 * Requests that read from or act on a page. Each carries `origin`: the origin of the tab's address when the tool layer
 * asked about it. The extension refuses one whose tab shows another site by the time it runs, and returns nothing it
 * collected from another site. Input (click, type, key) aimed into a frame of another site also carries `frameOrigin`,
 * the frame's site the question named; the input is refused when the frame there is on another site by then.
 */
export const PAGE_METHODS = ["read", "scroll", "screenshot", "inspect", "click", "type", "key"] as const
export type PageMethod = (typeof PAGE_METHODS)[number]

export type Method =
  | "hello"
  | "tabs.list"
  | "tabs.open"
  | "tabs.close"
  | "tabs.select"
  | "navigate"
  | "read"
  | "scroll"
  | "screenshot"
  | "inspect"
  | "click"
  | "type"
  | "key"
  | "origins.allow"
  | "navigation.decide"
  | "session.release"
  | "state"

export type Request = {
  id: number
  client?: string
  session: string
  /** The praex session title, sent on a session's first call, shown in the popup. */
  title?: string
  method: Method
  params: Record<string, unknown>
}

export type Response = {
  id: number
  client?: string
  result?: unknown
  error?: { code: HandsErrorCode; message: string }
}

export type Event = {
  event:
    | "tab.closed"
    | "navigation.paused"
    | "navigation.blocked"
    | "stopped"
    | "resumed"
    | "extension.disconnected"
    | "busy_profile"
    /** Sent to the extension: how many praex processes are connected to the host (`params.count`). */
    | "clients"
  session?: string
  params: Record<string, unknown>
}

/** Cap per native frame and per socket line (Chrome limits browser-to-host messages to 64 MiB). */
export const MAX_NATIVE_FRAME = 64 * 1024 * 1024
export const MAX_LINE = 64 * 1024 * 1024

/**
 * Decoder error contract, shared by both decoders:
 * - `push()` always returns every good message it could decode from the chunk.
 * - A frame or line that is not valid JSON is skipped and reported to `onError`; later input still decodes.
 * - A frame or line over the cap cannot be resynced, so it is fatal: the decoder is marked dead,
 *   the fatal error goes to `onError` (the good messages of that push are still returned), and every
 *   later `push()` throws it. Without an `onError`, the fatal push throws immediately. Callers close the connection.
 */
export type DecoderOptions = { onError?: (error: HandsError) => void; max?: number }

/** Errors that kill a decoder carry `fatal: true`; the connection must be closed. */
export const isFatal = (error: unknown): boolean => (error as { fatal?: boolean } | undefined)?.fatal === true

const tooBig = (what: string, size: number, max: number) =>
  Object.assign(new HandsError("protocol_mismatch", `A ${what} of ${size} bytes is over the ${max} byte limit.`), {
    fatal: true as const,
  })

const badJson = (what: string) => new HandsError("protocol_mismatch", `A ${what} was not valid JSON.`)

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.length
  }
  return out
}

/** Chrome native messaging frame: 4-byte little endian length, then UTF-8 JSON. */
export function encodeNative(msg: object): Uint8Array {
  const body = encoder.encode(JSON.stringify(msg))
  const out = new Uint8Array(4 + body.length)
  new DataView(out.buffer).setUint32(0, body.length, true)
  out.set(body, 4)
  return out
}

export class NativeDecoder {
  private chunks: Uint8Array[] = []
  private size = 0
  private need = -1
  private fatal?: HandsError
  private readonly max: number
  private readonly onError?: (error: HandsError) => void

  constructor(opts: DecoderOptions = {}) {
    this.max = opts.max ?? MAX_NATIVE_FRAME
    this.onError = opts.onError
  }

  push(chunk: Uint8Array): object[] {
    if (this.fatal) throw this.fatal
    const out: object[] = []
    if (chunk.length > 0) {
      this.chunks.push(chunk)
      this.size += chunk.length
    }
    while (true) {
      if (this.need < 0) {
        if (this.size < 4) break
        const all = concat(this.chunks, this.size)
        const len = new DataView(all.buffer, all.byteOffset, 4).getUint32(0, true)
        this.chunks = [all]
        if (len > this.max) {
          this.fatal = tooBig("native frame", len, this.max)
          this.chunks = []
          this.size = 0
          if (!this.onError) throw this.fatal
          this.onError(this.fatal)
          break
        }
        this.need = len
      }
      if (this.size < 4 + this.need) break
      const all = concat(this.chunks, this.size)
      const body = all.subarray(4, 4 + this.need)
      // Advance past the frame before parsing so a bad frame never wedges the decoder.
      const rest = all.slice(4 + this.need)
      this.chunks = rest.length > 0 ? [rest] : []
      this.size = rest.length
      this.need = -1
      try {
        out.push(JSON.parse(decoder.decode(body)))
      } catch {
        const err = badJson("native frame")
        if (!this.onError) throw err
        this.onError(err)
      }
    }
    return out
  }
}

/** Newline delimited JSON used on the local socket. */
export function encodeLine(msg: object): string {
  return JSON.stringify(msg) + "\n"
}

export class LineDecoder {
  private tail = ""
  private fatal?: HandsError
  private readonly max: number
  private readonly onError?: (error: HandsError) => void

  constructor(opts: DecoderOptions = {}) {
    this.max = opts.max ?? MAX_LINE
    this.onError = opts.onError
  }

  push(chunk: string): object[] {
    if (this.fatal) throw this.fatal
    const parts = (this.tail + chunk).split("\n")
    this.tail = parts.pop() ?? ""
    const out: object[] = []
    for (const line of parts) {
      if (line.trim().length === 0) continue
      if (line.length > this.max) return this.die(out, line.length)
      try {
        out.push(JSON.parse(line))
      } catch {
        const err = badJson("line")
        if (!this.onError) throw err
        this.onError(err)
      }
    }
    if (this.tail.length > this.max) return this.die(out, this.tail.length)
    return out
  }

  private die(out: object[], size: number): object[] {
    this.fatal = tooBig("line", size, this.max)
    this.tail = ""
    if (!this.onError) throw this.fatal
    this.onError(this.fatal)
    return out
  }
}
