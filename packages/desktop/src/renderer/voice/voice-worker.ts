// Downloads a speech model once, keeps it on this computer, and turns audio into text. Runs outside the page, so the
// window stays responsive, and ending it gives all its memory back.
import * as ort from "onnxruntime-web/wasm"
import engine from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url&no-inline"
import engineWasm from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url"
import { best, parseVocab, readTokens, transduce, writeUntilEnd } from "./decode"
import { downloadBytes, type VoiceFile, type VoiceModel } from "./models"
import { RATE } from "./segments"
import type { WorkerReply, WorkerRequest } from "./voice"

const scope = self as unknown as {
  postMessage: (reply: WorkerReply) => void
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null
}

ort.env.wasm.wasmPaths = { mjs: engine, wasm: engineWasm }
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, Math.ceil(navigator.hardwareConcurrency / 2)) : 1
ort.env.logLevel = "error"

const STORE = "praex-voice"

async function read(file: VoiceFile, onBytes: (count: number) => void) {
  const store = await caches.open(STORE)
  const saved = await store.match(file.url)
  if (saved) {
    const data = new Uint8Array(await saved.arrayBuffer())
    if (data.length === file.bytes) {
      onBytes(data.length)
      return data
    }
  }
  const response = await fetch(file.url).catch(() => undefined)
  if (!response?.ok || !response.body) throw new Error("The speech model could not be downloaded. Check the connection.")
  const data = new Uint8Array(file.bytes)
  let at = 0
  for (const reader = response.body.getReader(); ; ) {
    const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }))
    if (done || !value || at + value.length > data.length) break
    data.set(value, at)
    at += value.length
    onBytes(value.length)
  }
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", data))
  if (at !== file.bytes || Array.from(sum, (byte) => byte.toString(16).padStart(2, "0")).join("") !== file.sha256)
    throw new Error("The download of the speech model was incomplete. Try again.")
  // a full disk only means that the next start downloads it again
  await store.put(file.url, new Response(data)).catch(() => undefined)
  return data
}

async function download(model: VoiceModel) {
  const total = downloadBytes(model)
  let done = 0
  let told = 0
  const files: Record<string, Uint8Array> = {}
  for (const [name, file] of Object.entries(model.files))
    files[name] = await read(file, (count) => {
      done += count
      if (done - told < total / 200) return
      told = done
      scope.postMessage({ type: "progress", done, total })
    })
  return files
}

const open = (data: Uint8Array) => ort.InferenceSession.create(data, { executionProviders: ["wasm"] })
const floats = (data: Float32Array, dims: number[]) => new ort.Tensor("float32", data, dims)
const int64 = (value: number, dims: number[]) => new ort.Tensor("int64", BigInt64Array.of(BigInt(value)), dims)
const int32 = (value: number, dims: number[]) => new ort.Tensor("int32", Int32Array.of(value), dims)

type Reader = (audio: Float32Array) => Promise<string>

async function moonshine(files: Record<string, Uint8Array>): Promise<Reader> {
  const encoder = await open(files.encoder!)
  const decoder = await open(files.decoder!)
  const vocab = (JSON.parse(new TextDecoder().decode(files.words)) as { model: { vocab: Record<string, number> } }).model
  const words: string[] = []
  for (const [word, id] of Object.entries(vocab.vocab)) words[id] = word
  const HEADS = 8
  const HEAD_SIZE = 52
  return async (audio) => {
    const encoded = await encoder.run({ [encoder.inputNames[0]!]: floats(audio, [1, audio.length]) })
    const sound = encoded[encoder.outputNames[0]!]!
    const memory: Record<string, ort.Tensor> = {}
    for (const name of decoder.inputNames)
      if (name.startsWith("past")) memory[name] = floats(new Float32Array(0), [0, HEADS, 1, HEAD_SIZE])
    // the model's makers advise at most 6.5 tokens a second, so that noise cannot make it write forever
    const limit = Math.ceil((audio.length / RATE) * 6.5) + 8
    const tokens = await writeUntilEnd({ start: 1, end: 2, limit }, async (last, index) => {
      const out = await decoder.run({
        input_ids: int64(last, [1, 1]),
        encoder_hidden_states: sound,
        use_cache_branch: new ort.Tensor("bool", Uint8Array.of(index ? 1 : 0), [1]),
        ...memory,
      })
      for (const name of decoder.outputNames)
        if (name.startsWith("present") && (index === 0 || name.includes("decoder")))
          memory[name.replace("present", "past_key_values")] = out[name]!
      return best(out.logits!.data as Float32Array)
    })
    return readTokens(tokens, words)
  }
}

async function parakeet(files: Record<string, Uint8Array>): Promise<Reader> {
  const features = await open(files.sound!)
  const encoder = await open(files.encoder!)
  const decoder = await open(files.decoder!)
  const words = parseVocab(new TextDecoder().decode(files.words))
  return async (audio) => {
    const heard = await features.run({ waveforms: floats(audio, [1, audio.length]), waveforms_lens: int64(audio.length, [1]) })
    const encoded = await encoder.run({ audio_signal: heard.features!, length: heard.features_lens! })
    const sound = encoded.outputs!
    const [, size, stride] = sound.dims as [number, number, number]
    const data = sound.data as Float32Array
    const silent = floats(new Float32Array(1280), [2, 1, 640])
    let state: [ort.Tensor, ort.Tensor] = [silent, silent]
    const tokens = await transduce(
      Number((encoded.encoded_lengths!.data as BigInt64Array)[0]),
      words.length,
      async (frame, last) => {
        const out = await decoder.run({
          encoder_outputs: floats(
            Float32Array.from({ length: size }, (_, i) => data[i * stride + frame]!),
            [1, size, 1],
          ),
          targets: int32(last, [1, 1]),
          target_length: int32(1, [1]),
          input_states_1: state[0],
          input_states_2: state[1],
        })
        return {
          scores: out.outputs!.data as Float32Array,
          keep: () => (state = [out.output_states_1!, out.output_states_2!]),
        }
      },
    )
    return readTokens(tokens, words)
  }
}

let reader: Promise<Reader> | undefined
let queue = Promise.resolve()

scope.onmessage = ({ data: request }) => {
  queue = queue
    .then(async () => {
      if (request.type === "load") {
        const files = await download(request.model)
        // audio may come now; it waits in the queue until the model is open
        scope.postMessage({ type: "stored" })
        reader = request.model.kind === "moonshine" ? moonshine(files) : parakeet(files)
        await reader
        return
      }
      if (reader) scope.postMessage({ type: "text", id: request.id, text: await (await reader)(request.audio) })
    })
    .catch((error: unknown) =>
      scope.postMessage({ type: "failed", message: error instanceof Error ? error.message : String(error) }),
    )
}
