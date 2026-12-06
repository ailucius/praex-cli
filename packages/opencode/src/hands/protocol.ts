import type { HandsErrorCode } from "./errors"

export const PROTOCOL_VERSION = 1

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
  session?: string
  params: Record<string, unknown>
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Chrome native messaging frame: 4-byte little endian length, then UTF-8 JSON. */
export function encodeNative(msg: object): Uint8Array {
  const body = encoder.encode(JSON.stringify(msg))
  const out = new Uint8Array(4 + body.length)
  new DataView(out.buffer).setUint32(0, body.length, true)
  out.set(body, 4)
  return out
}

export class NativeDecoder {
  private buf = new Uint8Array(0)

  push(chunk: Uint8Array): object[] {
    const joined = new Uint8Array(this.buf.length + chunk.length)
    joined.set(this.buf, 0)
    joined.set(chunk, this.buf.length)
    this.buf = joined
    const out: object[] = []
    let offset = 0
    while (this.buf.length - offset >= 4) {
      const len = new DataView(this.buf.buffer, this.buf.byteOffset + offset, 4).getUint32(0, true)
      if (this.buf.length - offset - 4 < len) break
      const body = this.buf.subarray(offset + 4, offset + 4 + len)
      out.push(JSON.parse(decoder.decode(body)))
      offset += 4 + len
    }
    this.buf = this.buf.slice(offset)
    return out
  }
}

/** Newline delimited JSON used on the local socket. */
export function encodeLine(msg: object): string {
  return JSON.stringify(msg) + "\n"
}

export class LineDecoder {
  private tail = ""

  push(chunk: string): object[] {
    const parts = (this.tail + chunk).split("\n")
    this.tail = parts.pop() ?? ""
    return parts.filter((line) => line.trim().length > 0).map((line) => JSON.parse(line))
  }
}
