// Praex's voice for answers, on this computer: makes sentences ahead of time and plays them in order.
import type { SpeechModel } from "./models"

export type SpeechRequest =
  | { type: "load"; model: SpeechModel }
  | { type: "say"; id: number; text: string; language: string }
  | { type: "skip"; id: number } // everything up to this sentence is no longer wanted
export type SpeechReply =
  | { type: "progress"; done: number; total: number }
  | { type: "stored" }
  | { type: "speech"; id: number; audio: Float32Array; rate: number }
  | { type: "failed"; message: string }

export type SpeechOutput = {
  /** Plays after what is already playing; resolves when it was heard or stopped. */
  play: (audio: Float32Array, rate: number) => Promise<void>
  hold: () => void
  resume: () => void
  stop: () => void
  chime: () => void
  close: () => void
}

type Worker = { send: (request: SpeechRequest) => void; stop: () => void }

export function createSpeaker(input: {
  model: SpeechModel
  openWorker: (onReply: (reply: SpeechReply) => void) => Worker
  openOutput: () => SpeechOutput
  onProblem: (problem: string) => void
  idleMs: number
}) {
  let worker: Worker | undefined
  let loaded = false
  let loading: { onProgress: (part: number) => void; done: () => void; fail: (error: Error) => void } | undefined
  let output: SpeechOutput | undefined
  let held = false
  let idle: ReturnType<typeof setTimeout> | undefined
  let lastId = 0
  const waiting = new Set<number>() // sentences that were not heard yet

  const unload = () => {
    worker?.stop()
    worker = undefined
    loaded = false
  }

  const open = () => {
    if (output) return output
    output = input.openOutput()
    if (held) output.hold()
    return output
  }

  const resume = () => {
    if (held) output?.resume()
    held = false
  }

  const stop = () => {
    if (waiting.size === 0) return resume()
    held = false
    waiting.clear()
    worker?.send({ type: "skip", id: lastId })
    output?.stop()
  }

  const onReply = (reply: SpeechReply) => {
    if (reply.type === "progress") return loading?.onProgress(reply.done / reply.total)
    if (reply.type === "stored") {
      loaded = true
      loading?.done()
      loading = undefined
      return
    }
    if (reply.type === "speech") {
      if (!waiting.has(reply.id)) return
      void open().play(reply.audio, reply.rate).then(() => waiting.delete(reply.id))
      return
    }
    unload()
    if (loading) {
      loading.fail(new Error(reply.message))
      loading = undefined
      return
    }
    stop()
    input.onProblem(reply.message)
  }

  return {
    /** Gets the voice ready. Resolves when its files are here; sentences wait until it is open. */
    load(onProgress: (part: number) => void) {
      clearTimeout(idle)
      if (loaded) return Promise.resolve()
      return new Promise<void>((done, fail) => {
        loading = { onProgress, done, fail }
        let current: Worker | undefined
        current = worker = input.openWorker((reply) => {
          if (!current || worker === current) onReply(reply)
        })
        worker.send({ type: "load", model: input.model })
      })
    },
    say(text: string, language: string) {
      waiting.add(++lastId)
      worker?.send({ type: "say", id: lastId, text, language })
    },
    speaking: () => waiting.size > 0,
    /** Nothing is heard until `resume` or `stop`. */
    hold() {
      held = true
      output?.hold()
    },
    resume,
    stop,
    chime: () => open().chime(),
    /** The call is over: silence now, and the memory (about 1 GB) back after a while. */
    release() {
      stop()
      output?.close()
      output = undefined
      if (loading) {
        unload()
        loading.fail(new Error("The call ended."))
        loading = undefined
        return
      }
      clearTimeout(idle)
      idle = setTimeout(unload, input.idleMs)
    },
  }
}
