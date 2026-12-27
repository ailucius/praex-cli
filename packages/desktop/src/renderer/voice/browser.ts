// The two things the voice controller needs from the browser: the worker with the speech model, and the microphone.
import worklet from "./mic-worklet.js?url&no-inline"
import { RATE } from "./segments"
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
