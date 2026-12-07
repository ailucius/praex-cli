import { describe, expect, test } from "bun:test"
import { HandsError } from "../../src/hands/errors"
import { LineDecoder, MAX_LINE, MAX_NATIVE_FRAME, NativeDecoder, PROTOCOL_VERSION, encodeLine, isFatal, encodeNative } from "../../src/hands/protocol"

describe("hands protocol", () => {
  // 2: every page request names the site it was asked about (`origin`), so an older praex or extension is refused at hello.
  test("version is 2", () => {
    expect(PROTOCOL_VERSION).toBe(2)
  })

  test("encodeNative prefixes a little endian length", () => {
    const out = encodeNative({ a: 1 })
    expect([...out.slice(0, 4)]).toEqual([7, 0, 0, 0])
    expect(new TextDecoder().decode(out.slice(4))).toBe('{"a":1}')
  })

  test("NativeDecoder returns two messages from one buffer", () => {
    const a = encodeNative({ a: 1 })
    const b = encodeNative({ b: 2 })
    const both = new Uint8Array(a.length + b.length)
    both.set(a, 0)
    both.set(b, a.length)
    expect(new NativeDecoder().push(both)).toEqual([{ a: 1 }, { b: 2 }])
  })

  test("NativeDecoder joins a frame split in three chunks", () => {
    const frame = encodeNative({ text: "Zdravo, ćevapi 😀" })
    const dec = new NativeDecoder()
    expect(dec.push(frame.slice(0, 2))).toEqual([])
    expect(dec.push(frame.slice(2, 9))).toEqual([])
    expect(dec.push(frame.slice(9))).toEqual([{ text: "Zdravo, ćevapi 😀" }])
  })

  test("LineDecoder splits lines and keeps the tail", () => {
    const dec = new LineDecoder()
    expect(dec.push("{}\n{}\n{")).toEqual([{}, {}])
    expect(dec.push('"x":1}\n')).toEqual([{ x: 1 }])
  })

  test("encodeLine ends with a newline and round trips", () => {
    const line = encodeLine({ id: 1 })
    expect(line.endsWith("\n")).toBe(true)
    expect(new LineDecoder().push(line)).toEqual([{ id: 1 }])
  })

  const raw = (text: string) => {
    const body = new TextEncoder().encode(text)
    const out = new Uint8Array(4 + body.length)
    new DataView(out.buffer).setUint32(0, body.length, true)
    out.set(body, 4)
    return out
  }
  const cat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]))

  test("caps are 64 MiB", () => {
    expect(MAX_NATIVE_FRAME).toBe(64 * 1024 * 1024)
    expect(MAX_LINE).toBe(64 * 1024 * 1024)
  })

  test("NativeDecoder keeps good frames around a bad one and recovers", () => {
    const errors: HandsError[] = []
    const dec = new NativeDecoder({ onError: (e) => errors.push(e) })
    const out = dec.push(cat(encodeNative({ a: 1 }), raw("{nope"), encodeNative({ b: 2 })))
    expect(out).toEqual([{ a: 1 }, { b: 2 }])
    expect(errors.map((e) => e.code)).toEqual(["protocol_mismatch"])
    expect(dec.push(encodeNative({ c: 3 }))).toEqual([{ c: 3 }])
    expect(errors.length).toBe(1)
  })

  test("NativeDecoder without onError throws on bad JSON but does not wedge", () => {
    const dec = new NativeDecoder()
    expect(() => dec.push(raw("{nope"))).toThrow(HandsError)
    expect(dec.push(encodeNative({ ok: true }))).toEqual([{ ok: true }])
  })

  test("NativeDecoder handles a zero-length frame as bad JSON", () => {
    const errors: HandsError[] = []
    const dec = new NativeDecoder({ onError: (e) => errors.push(e) })
    expect(dec.push(cat(raw(""), encodeNative({ a: 1 })))).toEqual([{ a: 1 }])
    expect(errors.length).toBe(1)
  })

  test("NativeDecoder oversized length is fatal and sticky", () => {
    const errors: HandsError[] = []
    const dec = new NativeDecoder({ max: 100, onError: (e) => errors.push(e) })
    const header = new Uint8Array(4)
    new DataView(header.buffer).setUint32(0, 0xffffffff, true)
    expect(dec.push(cat(encodeNative({ a: 1 }), header))).toEqual([{ a: 1 }])
    expect(errors[0]?.code).toBe("protocol_mismatch")
    expect(isFatal(errors[0])).toBe(true)
    expect(() => dec.push(encodeNative({ b: 2 }))).toThrow(HandsError)
  })

  test("NativeDecoder oversized length without onError throws at once", () => {
    const dec = new NativeDecoder({ max: 10 })
    expect(() => dec.push(raw("x".repeat(11)))).toThrow(HandsError)
    expect(() => dec.push(new Uint8Array(0))).toThrow(HandsError)
  })

  test("LineDecoder keeps good lines around a bad one", () => {
    const errors: HandsError[] = []
    const dec = new LineDecoder({ onError: (e) => errors.push(e) })
    expect(dec.push('{"a":1}\nnot json\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }])
    expect(errors.length).toBe(1)
    expect(isFatal(errors[0])).toBe(false)
    expect(dec.push('{"c":3}\n')).toEqual([{ c: 3 }])
  })

  test("LineDecoder over-long unterminated tail is fatal and sticky", () => {
    const errors: HandsError[] = []
    const dec = new LineDecoder({ max: 8, onError: (e) => errors.push(e) })
    expect(dec.push('{"a":1}\n12345')).toEqual([{ a: 1 }])
    expect(errors.length).toBe(0)
    expect(dec.push("6789")).toEqual([])
    expect(errors[0]?.code).toBe("protocol_mismatch")
    expect(() => dec.push("{}\n")).toThrow(HandsError)
  })
})
