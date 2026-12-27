// Speech to text for Pilot, on this computer. Chromium's own speech recognition needs a Google service that Electron
// apps may not use: it always ends in a "network" error.
import type { VoiceModel } from "./models"
import { createSegmenter } from "./segments"

export type WorkerRequest = { type: "load"; model: VoiceModel } | { type: "audio"; id: number; audio: Float32Array }
export type WorkerReply =
  | { type: "progress"; done: number; total: number }
  | { type: "stored" }
  | { type: "text"; id: number; text: string }
  | { type: "failed"; message: string }

export type VoiceState =
  | { kind: "off"; problem?: string }
  | { kind: "loading"; percent: number }
  | { kind: "listening" }
  | { kind: "finishing" }

type Worker = { send: (request: WorkerRequest) => void; stop: () => void }

export function createVoice(input: {
  /** Called for every sentence, with an empty text when nothing could be understood. */
  onText: (text: string) => void
  /** Called when someone starts to talk; a call of `onText` always follows. */
  onTalking?: () => void
  onState: (state: VoiceState) => void
  openWorker: (onReply: (reply: WorkerReply) => void) => Worker
  openMicrophone: (onAudio: (audio: Float32Array) => void) => Promise<() => void>
  idleMs: number
}) {
  let worker: Worker | undefined
  let loaded: string | undefined // the model in `worker`, once its files are here
  let session:
    | {
        segmenter: ReturnType<typeof createSegmenter>
        talking?: boolean
        close?: () => void
        finished?: Promise<void>
        done?: () => void
      }
    | undefined
  let idle: ReturnType<typeof setTimeout> | undefined
  let lastId = 0
  const waiting = new Set<number>()

  const unload = () => {
    worker?.stop()
    worker = undefined
    loaded = undefined
  }

  const end = (problem?: string) => {
    const ended = session
    session = undefined
    waiting.clear()
    ended?.close?.()
    input.onState(problem ? { kind: "off", problem } : { kind: "off" })
    ended?.done?.()
    clearTimeout(idle)
    // the larger model holds about 2 GB
    idle = setTimeout(unload, input.idleMs)
  }

  const read = (audio: Float32Array) => {
    waiting.add(++lastId)
    worker?.send({ type: "audio", id: lastId, audio })
  }

  const listen = async () => {
    const current = session
    if (!current) return
    const close = await input
      .openMicrophone((audio) => {
        if (session !== current || current.done) return
        current.segmenter.push(audio).forEach(read)
        const talking = current.segmenter.talking()
        if (talking && !current.talking) input.onTalking?.()
        current.talking = talking
      })
      .catch((error: unknown) => {
        if (session === current) end(microphoneProblem(error))
      })
    if (!close) return
    if (session !== current || current.done) return close()
    current.close = close
    input.onState({ kind: "listening" })
  }

  const onReply = (reply: WorkerReply) => {
    if (reply.type === "failed") {
      unload()
      return end(reply.message)
    }
    if (reply.type === "text") {
      if (!waiting.delete(reply.id)) return
      input.onText(reply.text)
      if (session?.done && waiting.size === 0) end()
      return
    }
    if (!session) return
    if (reply.type === "progress")
      return input.onState({ kind: "loading", percent: Math.floor((reply.done / reply.total) * 100) })
    void listen()
  }

  return {
    active: () => session !== undefined,
    /** Whether more words are on their way: someone is talking, or the last sentence is still being read. */
    hearing: () => waiting.size > 0 || session?.segmenter.talking() === true,
    start(model: VoiceModel, pause?: number) {
      if (session) return
      clearTimeout(idle)
      session = { segmenter: createSegmenter(pause) }
      if (loaded === model.id) return void listen()
      unload()
      let current: Worker | undefined
      current = worker = input.openWorker((reply) => {
        if (current && worker !== current) return
        if (reply.type === "stored") loaded = model.id
        onReply(reply)
      })
      input.onState({ kind: "loading", percent: 0 })
      worker.send({ type: "load", model })
    },
    /** Closes the microphone and waits for the text of the last words. */
    finish() {
      const current = session
      if (!current) return Promise.resolve()
      if (current.finished) return current.finished
      if (!current.close) return Promise.resolve(this.cancel())
      const rest = current.segmenter.flush()
      if (rest) read(rest)
      current.close()
      current.close = undefined
      if (waiting.size === 0) return Promise.resolve(end())
      current.finished = new Promise<void>((resolve) => (current.done = resolve))
      input.onState({ kind: "finishing" })
      return current.finished
    },
    /** Closes the microphone and drops what was not read yet. */
    cancel() {
      if (!session) return
      if (!loaded) unload()
      end()
    },
  }
}

function microphoneProblem(error: unknown) {
  const name = error instanceof Error || error instanceof DOMException ? error.name : ""
  if (name === "NotAllowedError") return "Praex may not use the microphone. Allow it in the system settings."
  if (name === "NotFoundError") return "No microphone found."
  return "The microphone could not be opened."
}
