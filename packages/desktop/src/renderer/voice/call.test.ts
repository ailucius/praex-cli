import { expect, test } from "bun:test"
import { createCall, type CallState } from "./call"
import { voiceModel } from "./models"
import { RATE } from "./segments"
import { speakerSetup } from "./speaker-setup"
import { createVoice, type WorkerReply, type WorkerRequest } from "./voice"

const speech = (seconds: number) => Float32Array.from({ length: RATE * seconds }, (_, i) => 0.2 * Math.sin(i / 5))
const pause = new Float32Array(RATE * 0.9)
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** The real microphone, reading and speaking controllers; only the models and the sound card are played by the test. */
async function setup(input: { mic?: () => Promise<never>; connect?: boolean } = {}) {
  const out = speakerSetup({ onProblem: (problem) => call.end(problem) })
  const states: CallState[] = []
  const sent: string[] = []
  const asked: WorkerRequest[] = []
  const count = { stops: 0, mic: 0 }
  let read = (_: WorkerReply) => {}
  let hear = (_: Float32Array) => {}
  const voice = createVoice({
    onText: (text) => call.heard(text),
    onTalking: () => call.talking(),
    onState: (state) => call.voiceState(state),
    idleMs: 60_000,
    openWorker: (onReply) => {
      read = onReply
      return { send: (request) => void asked.push(request), stop: () => {} }
    },
    openMicrophone:
      input.mic ??
      (async (onAudio) => {
        count.mic++
        hear = onAudio
        return () => void count.mic--
      }),
  })
  const call = createCall({
    voice,
    speaker: out.speaker,
    onState: (state) => states.push(state),
    send: (text) => void sent.push(text),
    stop: () => void count.stops++,
  })
  const connect = async () => {
    call.start(voiceModel("english")!)
    out.reply({ type: "stored" })
    await settle()
    read({ type: "stored" })
    await settle()
  }
  if (input.connect !== false) await connect()
  const reads = () => asked.filter((request) => request.type === "audio").length
  return {
    call, out, states, sent, count, reads, connect,
    hear: (audio: Float32Array) => hear(audio),
    read: (reply: WorkerReply) => read(reply),
    /** Someone says something and stops. */
    say(text: string) {
      hear(speech(1))
      hear(pause)
      read({ type: "text", id: reads(), text })
    },
  }
}

test("the microphone opens when both models are here, with one progress for both downloads", async () => {
  const t = await setup({ connect: false })
  t.call.start(voiceModel("english")!)
  t.out.reply({ type: "progress", done: 1, total: 2 })
  const half = t.states.at(-1)
  expect(half).toEqual({ kind: "loading", percent: 42 }) // half of 398 MB, out of 465 MB
  t.out.reply({ type: "stored" })
  await settle()
  t.read({ type: "progress", done: 1, total: 2 })
  expect(t.states.at(-1)).toEqual({ kind: "loading", percent: 92 })
  expect(t.count.mic).toBe(0)
  t.read({ type: "stored" })
  await settle()
  expect(t.count.mic).toBe(1)
  expect(t.states.at(-1)).toEqual({ kind: "on" })
})

test("what was said is sent after a pause, and the answer is read aloud sentence by sentence", async () => {
  const t = await setup()
  t.say("Run the tests.")
  expect(t.sent).toEqual(["Run the tests."])
  t.call.answer("All tests", false)
  t.call.answer("All tests pass. Do you", false)
  expect(t.out.says()).toEqual(["All tests pass."])
  t.call.answer("All tests pass. Do you want more?", true)
  t.call.answer("All tests pass. Do you want more?", true)
  expect(t.out.says()).toEqual(["All tests pass.", "Do you want more?"])
})

test("talking over the answer holds it, stops it, and sends what was said", async () => {
  const t = await setup()
  t.say("Run the tests.")
  t.call.answer("All tests pass. The build is green. ", false)
  t.out.speech(1)
  t.hear(speech(0.4))
  expect(t.out.log).toEqual(["hold"])
  t.hear(speech(0.6))
  t.hear(pause)
  t.read({ type: "text", id: 2, text: "Only the desktop ones." })
  expect(t.out.log).toEqual(["hold", "stop"])
  expect(t.sent).toEqual(["Run the tests.", "Only the desktop ones."])
  t.call.answer("Right. ", true)
  expect(t.out.says().at(-1)).toBe("Right.")
})

test("every answer is heard, also when nothing was playing while someone talked", async () => {
  const t = await setup()
  t.say("Run the tests.")
  t.call.answer("They pass.", true)
  t.out.speech(1)
  t.out.played[0]!.ended()
  await settle()
  t.say("And the linter?")
  t.call.answer("It passes too.", true)
  t.out.speech(2)
  expect(t.out.played).toHaveLength(2)
  expect(t.out.paused()).toBe(false)
})

test("an answer that arrives while someone is talking waits", async () => {
  const t = await setup()
  t.hear(speech(0.5))
  t.call.answer("They pass. ", true)
  t.out.speech(1)
  expect(t.out.paused()).toBe(true)
  t.hear(pause)
  t.read({ type: "text", id: 1, text: "" })
  expect(t.out.paused()).toBe(false)
})

test("a cough only holds the answer for a moment", async () => {
  const t = await setup()
  t.call.answer("All tests pass.", true)
  t.out.speech(1)
  t.say("")
  expect(t.out.log).toEqual(["hold", "resume"])
  expect(t.sent).toEqual([])
  expect(t.out.speaker.speaking()).toBe(true)
})

test("someone who goes on talking after a pause is not cut in two", async () => {
  const t = await setup()
  t.hear(speech(1))
  t.hear(pause)
  t.hear(speech(0.5)) // goes on while the first part is still being read
  t.read({ type: "text", id: 1, text: "Open the settings" })
  expect(t.sent).toEqual([])
  t.hear(pause)
  t.read({ type: "text", id: 2, text: "and turn it off." })
  expect(t.sent).toEqual(["Open the settings and turn it off."])
})

test("the word stop ends the work and is not sent as a message", async () => {
  const t = await setup()
  t.say("Run the tests.")
  t.call.answer("I start with the first one. Then", false)
  t.say("Stop.")
  expect(t.count.stops).toBe(1)
  expect(t.sent).toEqual(["Run the tests."])
  t.call.answer("I start with the first one. Then the second.", true)
  expect(t.out.says()).toEqual(["I start with the first one."])
  t.say("Stop the server on port 3000.")
  expect(t.sent.at(-1)).toBe("Stop the server on port 3000.")
})

test("hush keeps the call but not the rest of this answer", async () => {
  const t = await setup()
  t.call.answer("One. Two. Three", false)
  expect(t.call.speaking()).toBe(true)
  t.call.hush()
  t.call.answer("One. Two. Three. Four.", true)
  expect(t.out.says()).toEqual(["One.", "Two."])
  expect(t.call.active()).toBe(true)
})

test("ending the call closes the microphone and the sound", async () => {
  const t = await setup()
  t.call.answer("All tests pass.", true)
  t.out.speech(1)
  t.call.end()
  expect(t.count.mic).toBe(0)
  expect(t.out.count.closed).toBe(1)
  expect(t.states.at(-1)).toEqual({ kind: "off" })
  t.call.answer("More. ", true)
  expect(t.out.says()).toEqual(["All tests pass."])
})

test("a problem on either side ends the call and says why", async () => {
  const mic = await setup({ mic: () => Promise.reject(new DOMException("denied", "NotAllowedError")) })
  expect(mic.states.at(-1)).toEqual({
    kind: "off",
    problem: "Praex may not use the microphone. Allow it in the system settings.",
  })
  const load = await setup({ connect: false })
  load.call.start(voiceModel("english")!)
  load.out.reply({ type: "failed", message: "The download was incomplete." })
  await settle()
  expect(load.states.at(-1)).toEqual({ kind: "off", problem: "The download was incomplete." })
  const later = await setup()
  later.out.reply({ type: "failed", message: "Out of memory." })
  expect(later.states.at(-1)).toEqual({ kind: "off", problem: "Out of memory." })
  expect(later.count.mic).toBe(0)
})

test("a call that ends while it is still loading stays ended", async () => {
  const t = await setup({ connect: false })
  t.call.start(voiceModel("english")!)
  t.call.end()
  t.out.reply({ type: "stored" })
  await settle()
  expect(t.count.mic).toBe(0)
  expect(t.states.at(-1)).toEqual({ kind: "off" })
})
