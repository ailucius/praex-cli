// A call with Praex: you talk, it answers out loud, and it goes quiet when you talk over it.
import { downloadBytes, SPEECH_MODEL, type VoiceModel } from "./models"
import { sentences } from "./speakable"
import type { createSpeaker } from "./speaker"
import type { createVoice, VoiceState } from "./voice"

const PAUSE = 0.7 // seconds of quiet after which it is Praex's turn
// said alone, these end the work; in a longer sentence they are part of a request
const STOP = new Set(["stop", "stop it", "stopp", "halt", "stani", "prekini", "arrête", "para", "basta"])

export type CallState = { kind: "off"; problem?: string } | { kind: "loading"; percent: number } | { kind: "on" }

export function createCall(input: {
  voice: Pick<ReturnType<typeof createVoice>, "start" | "cancel" | "hearing">
  speaker: ReturnType<typeof createSpeaker>
  onState: (state: CallState) => void
  send: (text: string) => void
  stop: () => void
}) {
  const { voice, speaker } = input
  let call: { model: VoiceModel; listening: boolean } | undefined
  let words: string[] = []
  let said = 0 // sentences of the current answer that went to the voice
  let quiet = false // the rest of the current answer is not read

  const progress = (model: VoiceModel, speech: number, reading: number) => {
    const [a, b] = [downloadBytes(SPEECH_MODEL), downloadBytes(model)]
    input.onState({ kind: "loading", percent: Math.floor(((a * speech + b * reading) / (a + b)) * 100) })
  }

  const end = (problem?: string) => {
    if (!call) return
    call = undefined
    words = []
    voice.cancel()
    speaker.release()
    input.onState(problem ? { kind: "off", problem } : { kind: "off" })
  }

  const hush = () => {
    speaker.stop()
    quiet = true
  }

  return {
    active: () => call !== undefined,
    speaking: speaker.speaking,
    end,
    hush,
    start(model: VoiceModel) {
      if (call) return
      const current = { model, listening: false }
      call = current
      said = 0
      quiet = false
      progress(model, 0, 0)
      speaker
        .load((part) => call === current && progress(model, part, 0))
        .then(() => {
          if (call !== current) return
          current.listening = true
          voice.start(model, PAUSE)
        })
        .catch((error: Error) => call === current && end(error.message))
    },
    /** Someone started to talk. */
    talking: () => speaker.hold(),
    /** A sentence was read; empty when it was a cough or a door. */
    heard(text: string) {
      if (!call) return
      if (text) {
        hush()
        words.push(text)
      }
      if (voice.hearing()) return
      if (words.length === 0) return speaker.resume()
      const message = words.join(" ")
      words = []
      if (STOP.has(message.toLowerCase().replace(/[^\p{L}\s]/gu, "").trim())) return input.stop()
      said = 0
      quiet = false
      input.send(message)
    },
    voiceState(state: VoiceState) {
      if (!call?.listening) return
      if (state.kind === "loading") return progress(call.model, 1, state.percent / 100)
      if (state.kind === "listening") return input.onState({ kind: "on" })
      if (state.kind === "off") end(state.problem)
    },
    /** The answer so far, and whether it is complete. */
    answer(text: string, done: boolean) {
      if (!call || quiet) return
      const ready = sentences(text, done)
      for (; said < ready.length; said++) speaker.say(ready[said]!, call.model.id === "english" ? "en" : "na")
    },
    /** Praex needs a click, for example an approval. */
    chime: () => call && speaker.chime(),
  }
}
