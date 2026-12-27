// Test helper: the real speaking controller with a model and a sound card played by the test.
import { SPEECH_MODEL } from "./models"
import { createSpeaker, type SpeechReply, type SpeechRequest } from "./speaker"

export function speakerSetup(input: { idleMs?: number; onProblem?: (problem: string) => void } = {}) {
  const sent: SpeechRequest[] = []
  const played: { ended: () => void; audio: Float32Array }[] = []
  const log: string[] = []
  const count = { workers: 0, stopped: 0, closed: 0 }
  let paused = false
  let reply = (_: SpeechReply) => {}
  const speaker = createSpeaker({
    model: SPEECH_MODEL,
    idleMs: input.idleMs ?? 60_000,
    onProblem: input.onProblem ?? ((problem) => log.push(problem)),
    openWorker: (onReply) => {
      count.workers++
      reply = onReply
      return { send: (request) => void sent.push(request), stop: () => void count.stopped++ }
    },
    openOutput: () => ({
      play: (audio) => new Promise<void>((ended) => played.push({ audio, ended })),
      hold() {
        paused = true
        log.push("hold")
      },
      resume() {
        paused = false
        log.push("resume")
      },
      stop() {
        paused = false
        log.push("stop")
      },
      chime: () => void log.push("chime"),
      close: () => void count.closed++,
    }),
  })
  const says = () => sent.flatMap((request) => (request.type === "say" ? [request.text] : []))
  const speech = (id: number) => reply({ type: "speech", id, audio: new Float32Array(4), rate: 44_100 })
  return { paused: () => paused, speaker, sent, played, log, count, says, speech, reply: (r: SpeechReply) => reply(r) }
}
