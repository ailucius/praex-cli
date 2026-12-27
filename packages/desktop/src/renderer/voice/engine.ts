// What both speech workers share: ONNX Runtime, and model files that are downloaded once and kept on this computer.
import * as ort from "onnxruntime-web/wasm"
import engine from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url&no-inline"
import engineWasm from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url"
import { downloadBytes, type VoiceFile } from "./models"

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

export async function download<Name extends string>(
  model: { files: Record<Name, VoiceFile> },
  onProgress: (progress: { done: number; total: number }) => void,
) {
  const total = downloadBytes(model)
  let done = 0
  let told = 0
  const files = {} as Record<Name, Uint8Array>
  for (const [name, file] of Object.entries(model.files) as [Name, VoiceFile][])
    files[name] = await read(file, (count) => {
      done += count
      if (done - told < total / 200) return
      told = done
      onProgress({ done, total })
    })
  return files
}

export { ort }
export const open = (data: Uint8Array) => ort.InferenceSession.create(data, { executionProviders: ["wasm"] })
export const floats = (data: Float32Array, dims: number[]) => new ort.Tensor("float32", data, dims)
export const json = (data: Uint8Array) => JSON.parse(new TextDecoder().decode(data)) as unknown
