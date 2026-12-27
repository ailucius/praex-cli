import { expect, test } from "bun:test"
import { voiceModel } from "./models"
import { RATE } from "./segments"
import { createVoice, type VoiceState, type WorkerReply, type WorkerRequest } from "./voice"

const speech = Float32Array.from({ length: RATE }, (_, i) => 0.2 * Math.sin(i / 5))
const pause = new Float32Array(RATE * 1.2)

function setup(input: { mic?: () => Promise<never>; idleMs?: number } = {}) {
  const sent: WorkerRequest[] = []
  const texts: string[] = []
  const states: VoiceState[] = []
  let reply = (_: WorkerReply) => {}
  let hear = (_: Float32Array) => {}
  const count = { workers: 0, stopped: 0, micOpen: 0 }
  const voice = createVoice({
    onText: (text) => texts.push(text),
    onState: (state) => states.push(state),
    idleMs: input.idleMs ?? 60_000,
    openWorker: (onReply) => {
      count.workers++
      reply = onReply
      return { send: (request) => void sent.push(request), stop: () => void count.stopped++ }
    },
    openMicrophone:
      input.mic ??
      (async (onAudio) => {
        count.micOpen++
        hear = onAudio
        return () => void count.micOpen--
      }),
  })
  const audio = () => sent.filter((request) => request.type === "audio")
  return { voice, sent, texts, states, count, audio, reply: (r: WorkerReply) => reply(r), hear: (a: Float32Array) => hear(a) }
}

const english = voiceModel("english")!
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test("the microphone opens only after the model is on this computer", async () => {
  const t = setup()
  t.voice.start(english)
  t.reply({ type: "progress", done: 50, total: 200 })
  expect(t.states.at(-1)).toEqual({ kind: "loading", percent: 25 })
  expect(t.count.micOpen).toBe(0)
  t.reply({ type: "stored" })
  await settle()
  expect(t.count.micOpen).toBe(1)
  expect(t.states.at(-1)).toEqual({ kind: "listening" })
})

test("sentences become text while listening, and the last one is finished before finish() returns", async () => {
  const t = setup()
  t.voice.start(english)
  t.reply({ type: "stored" })
  await settle()
  t.hear(speech)
  t.hear(pause)
  expect(t.audio()).toHaveLength(1)
  t.reply({ type: "text", id: 1, text: "Open the editor." })
  expect(t.texts).toEqual(["Open the editor."])

  t.hear(speech)
  const finished = t.voice.finish()
  expect(t.voice.finish()).toBe(finished) // Enter right after the Mic button must not drop it
  expect(t.count.micOpen).toBe(0)
  expect(t.states.at(-1)).toEqual({ kind: "finishing" })
  expect(t.audio()).toHaveLength(2)
  t.reply({ type: "text", id: 2, text: "Save it." })
  await finished
  expect(t.texts).toEqual(["Open the editor.", "Save it."])
  expect(t.states.at(-1)).toEqual({ kind: "off" })
})

test("cancel closes the microphone at once and drops what was still being read", async () => {
  const t = setup()
  t.voice.start(english)
  t.reply({ type: "stored" })
  await settle()
  t.hear(speech)
  t.hear(pause)
  t.voice.cancel()
  expect(t.count.micOpen).toBe(0)
  t.reply({ type: "text", id: 1, text: "late" })
  expect(t.texts).toEqual([])
  expect(t.states.at(-1)).toEqual({ kind: "off" })
})

test("cancelling a download stops it", () => {
  const t = setup()
  t.voice.start(english)
  t.voice.cancel()
  expect(t.count.stopped).toBe(1)
  t.reply({ type: "stored" })
  expect(t.count.micOpen).toBe(0)
})

test("cancel while the microphone is still opening closes it when it opens", async () => {
  const t = setup()
  t.voice.start(english)
  t.reply({ type: "stored" })
  t.voice.cancel()
  await settle()
  expect(t.count.micOpen).toBe(0)
  expect(t.states.at(-1)).toEqual({ kind: "off" })
})

test("a refused microphone is said in plain words", async () => {
  const t = setup({ mic: () => Promise.reject(new DOMException("denied", "NotAllowedError")) })
  t.voice.start(english)
  t.reply({ type: "stored" })
  await settle()
  expect(t.states.at(-1)).toEqual({
    kind: "off",
    problem: "Praex may not use the microphone. Allow it in the system settings.",
  })
})

test("a failed model ends finish() instead of leaving it waiting", async () => {
  const t = setup()
  t.voice.start(english)
  t.reply({ type: "stored" })
  await settle()
  t.hear(speech)
  const finished = t.voice.finish()
  t.reply({ type: "failed", message: "The download was incomplete." })
  await finished
  expect(t.states.at(-1)).toEqual({ kind: "off", problem: "The download was incomplete." })
  expect(t.count.stopped).toBe(1)
})

test("the loaded model is used again, and leaves memory when voice is not used for a while", async () => {
  const t = setup({ idleMs: 20 })
  for (let i = 0; i < 2; i++) {
    t.voice.start(english)
    t.reply({ type: "stored" })
    await settle()
    await t.voice.finish()
  }
  expect(t.count.workers).toBe(1)
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect(t.count.stopped).toBe(1)
  t.voice.start(voiceModel("languages")!)
  expect(t.count.workers).toBe(2)
})
