// What the controllers need from the browser: the workers with the speech models, the microphone and the speakers.
import worklet from "./mic-worklet.js?url&no-inline"
import { RATE } from "./segments"
import type { SpeechOutput, SpeechReply, SpeechRequest } from "./speaker"
import type { WorkerReply, WorkerRequest } from "./voice"

export function openWorker(onReply: (reply: WorkerReply) => void) {
  const worker = new Worker(new URL("./voice-worker.ts", import.meta.url), { type: "module" })
  worker.onmessage = (event: MessageEvent<WorkerReply>) => onReply(event.data)
  worker.onerror = () => onReply({ type: "failed", message: "Speech recognition could not start." })
  return {
    send: (request: WorkerRequest) =>
      worker.postMessage(request, request.type === "audio" ? [request.audio.buffer as ArrayBuffer] : []),
    stop: () => worker.terminate(),
  }
}

export function openSpeechWorker(onReply: (reply: SpeechReply) => void) {
  const worker = new Worker(new URL("./speech-worker.ts", import.meta.url), { type: "module" })
  worker.onmessage = (event: MessageEvent<SpeechReply>) => onReply(event.data)
  worker.onerror = () => onReply({ type: "failed", message: "The voice for answers could not start." })
  return {
    send: (request: SpeechRequest) => worker.postMessage(request),
    stop: () => worker.terminate(),
  }
}

export async function openMicrophone(onAudio: (audio: Float32Array) => void) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  })
  const context = new AudioContext({ sampleRate: RATE })
  const close = () => {
    stream.getTracks().forEach((track) => track.stop())
    void context.close()
  }
  try {
    await context.audioWorklet.addModule(worklet)
    const node = new AudioWorkletNode(context, "praex-mic", { numberOfInputs: 1, numberOfOutputs: 0 })
    node.port.onmessage = (event: MessageEvent<Float32Array>) => onAudio(event.data)
    context.createMediaStreamSource(stream).connect(node)
    return close
  } catch (error) {
    close()
    throw error
  }
}

export function openOutput(): SpeechOutput {
  const context = new AudioContext()
  const playing = new Set<AudioBufferSourceNode>()
  let end = 0
  return {
    play(audio, rate) {
      const buffer = context.createBuffer(1, audio.length, rate)
      buffer.copyToChannel(audio as Float32Array<ArrayBuffer>, 0)
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(context.destination)
      end = Math.max(end, context.currentTime)
      source.start(end)
      end += buffer.duration
      playing.add(source)
      return new Promise((heard) => {
        source.onended = () => {
          playing.delete(source)
          heard()
        }
      })
    },
    hold: () => void context.suspend(),
    resume: () => void context.resume(),
    stop() {
      for (const source of playing) source.stop()
      end = 0
      void context.resume()
    },
    chime() {
      const volume = context.createGain()
      volume.gain.value = 0.08
      volume.connect(context.destination)
      ;[660, 880].forEach((pitch, i) => {
        const tone = context.createOscillator()
        tone.frequency.value = pitch
        tone.connect(volume)
        tone.start(context.currentTime + i * 0.14)
        tone.stop(context.currentTime + i * 0.14 + 0.12)
      })
    },
    close: () => void context.close(),
  }
}
