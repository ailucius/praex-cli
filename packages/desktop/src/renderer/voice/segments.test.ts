import { expect, test } from "bun:test"
import { createSegmenter, RATE } from "./segments"

const seconds = (n: number, level: number) =>
  Float32Array.from({ length: Math.round(n * RATE) }, (_, i) => level * Math.sin(i / 5))
const speech = (n: number) => seconds(n, 0.2)
const quiet = (n: number) => seconds(n, 0.001)
const long = (audio?: Float32Array) => (audio ? audio.length / RATE : 0)

/** Feeds audio in the 128-sample blocks a microphone worklet delivers. */
function feed(segmenter: ReturnType<typeof createSegmenter>, ...parts: Float32Array[]) {
  const out: Float32Array[] = []
  for (const part of parts)
    for (let i = 0; i < part.length; i += 128) out.push(...segmenter.push(part.subarray(i, i + 128)))
  return out
}

test("a pause ends a sentence, and its first sound is kept", () => {
  const got = feed(createSegmenter(), quiet(0.5), speech(2), quiet(1.5), speech(1), quiet(1.5))
  expect(got).toHaveLength(2)
  // the speech, a little before it and a little after it, not the whole pause
  expect(long(got[0])).toBeGreaterThan(2.2)
  expect(long(got[0])).toBeLessThan(2.8)
})

test("a short breath inside a sentence does not split it", () => {
  expect(feed(createSegmenter(), speech(1), quiet(0.5), speech(1), quiet(1.5))).toHaveLength(1)
})

test("silence and a click give nothing", () => {
  const segmenter = createSegmenter()
  expect(feed(segmenter, quiet(3), speech(0.05), quiet(2))).toEqual([])
  expect(segmenter.flush()).toBeUndefined()
})

test("a steady hum becomes the background, speech above it still counts", () => {
  const got = feed(createSegmenter(), seconds(6, 0.02), speech(1.5), seconds(2, 0.02))
  expect(got.length).toBeGreaterThanOrEqual(1)
  expect(long(got.at(-1))).toBeLessThan(8)
})

test("stopping in the middle of a sentence keeps what was said", () => {
  const segmenter = createSegmenter()
  expect(feed(segmenter, quiet(0.3), speech(1))).toEqual([])
  expect(long(segmenter.flush())).toBeGreaterThan(0.9)
  expect(segmenter.flush()).toBeUndefined()
})

test("someone who does not pause is cut every 25 seconds at the latest, and no audio is lost", () => {
  const segmenter = createSegmenter()
  const got = feed(segmenter, speech(60))
  const rest = segmenter.flush()
  expect(got.length).toBeGreaterThanOrEqual(2)
  for (const part of got) expect(long(part)).toBeLessThanOrEqual(25.1)
  expect(got.reduce((sum, part) => sum + long(part), long(rest))).toBeCloseTo(60, 0)
})
