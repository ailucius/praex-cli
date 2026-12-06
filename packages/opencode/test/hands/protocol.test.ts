import { describe, expect, test } from "bun:test"
import { LineDecoder, NativeDecoder, PROTOCOL_VERSION, encodeLine, encodeNative } from "../../src/hands/protocol"

describe("hands protocol", () => {
  test("version is 1", () => {
    expect(PROTOCOL_VERSION).toBe(1)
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
})
