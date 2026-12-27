import { expect, test } from "bun:test"
import { speakerSetup } from "./speaker-setup"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test("load reports progress and is done when the files are here", async () => {
  const t = speakerSetup()
  const seen: number[] = []
  const loaded = t.speaker.load((part) => seen.push(part))
  t.reply({ type: "progress", done: 1, total: 4 })
  t.reply({ type: "stored" })
  await loaded
  expect(seen).toEqual([0.25])
  await t.speaker.load(() => {}) // already here
  expect(t.count.workers).toBe(1)
})

test("speaks sentences in order and knows when it is done", async () => {
  const t = speakerSetup()
  const loaded = t.speaker.load(() => {})
  t.reply({ type: "stored" })
  await loaded
  t.speaker.say("One.", "en")
  t.speaker.say("Two.", "en")
  expect(t.says()).toEqual(["One.", "Two."])
  t.speech(1)
  t.speech(2)
  expect(t.played).toHaveLength(2)
  t.played[0]!.ended()
  await settle()
  expect(t.speaker.speaking()).toBe(true)
  t.played[1]!.ended()
  await settle()
  expect(t.speaker.speaking()).toBe(false)
})

test("stop is silent at once: nothing already made or still being made is played", async () => {
  const t = speakerSetup()
  const loaded = t.speaker.load(() => {})
  t.reply({ type: "stored" })
  await loaded
  t.speaker.say("One.", "en")
  t.speaker.say("Two.", "en")
  t.speech(1)
  t.speaker.stop()
  expect(t.log).toEqual(["stop"])
  expect(t.sent.at(-1)).toEqual({ type: "skip", id: 2 })
  expect(t.speaker.speaking()).toBe(false)
  t.speech(2)
  expect(t.played).toHaveLength(1)
  t.speaker.say("Three.", "en")
  t.speech(3)
  expect(t.played).toHaveLength(2)
})

test("a broken model is said once, and loading fails with the reason", async () => {
  const t = speakerSetup()
  const loaded = t.speaker.load(() => {})
  t.reply({ type: "failed", message: "The download was incomplete." })
  expect(await loaded.catch((error: Error) => error.message)).toBe("The download was incomplete.")
  expect(t.log).toEqual([])
  const again = t.speaker.load(() => {})
  t.reply({ type: "stored" })
  await again
  t.speaker.say("One.", "en")
  t.speech(1)
  t.reply({ type: "failed", message: "Out of memory." })
  expect(t.log).toEqual(["stop", "Out of memory."])
  expect(t.speaker.speaking()).toBe(false)
})

test("after a call the voice leaves memory, unless the next call comes soon", async () => {
  const t = speakerSetup({ idleMs: 20 })
  for (let i = 0; i < 2; i++) {
    const loaded = t.speaker.load(() => {})
    t.reply({ type: "stored" })
    await loaded
    t.speaker.say("One.", "en")
    t.speech(i + 1)
    t.speaker.release()
  }
  expect(t.count).toEqual({ workers: 1, stopped: 0, closed: 2 })
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect(t.count.stopped).toBe(1)
})

test("release during the download stops it", async () => {
  const t = speakerSetup()
  const loaded = t.speaker.load(() => {}).catch(() => "gone")
  t.speaker.release()
  expect(t.count.stopped).toBe(1)
  expect(await loaded).toBe("gone")
})
