// Turns sentences into sound with Supertonic 3. Runs outside the page, like the worker that listens.
import { download, floats, json, open, ort } from "./engine"
import type { SpeechModel } from "./models"
import type { SpeechReply, SpeechRequest } from "./speaker"

const scope = self as unknown as {
  postMessage: (reply: SpeechReply, transfer?: Transferable[]) => void
  onmessage: ((event: MessageEvent<SpeechRequest>) => void) | null
}

const STEPS = 5 // with 3 it is faster, but other languages than English get hard to understand
const SPEED = 1.05

type Style = Record<"style_ttl" | "style_dp", { dims: number[]; data: unknown[] }>
type Settings = {
  ae: { sample_rate: number; base_chunk_size: number }
  ttl: { latent_dim: number; chunk_compress_factor: number }
}

async function speech(files: Record<keyof SpeechModel["files"], Uint8Array>) {
  const { ae, ttl } = json(files.settings) as Settings
  const letters = json(files.letters) as number[]
  const style = json(files.speaker) as Style
  const styled = (part: keyof Style) => floats(Float32Array.from(style[part].data.flat(9) as number[]), style[part].dims)
  const [voice, pace] = [styled("style_ttl"), styled("style_dp")]
  const length = await open(files.length)
  const text = await open(files.text)
  const sound = await open(files.sound)
  const wave = await open(files.wave)
  const ones = (count: number) => floats(new Float32Array(count).fill(1), [1, 1, count])
  const one = (value: number) => floats(Float32Array.of(value), [1])

  /** Undefined when the sentence is no longer wanted. */
  return async (words: string, language: string, wanted: () => boolean) => {
    const ids = [...`<${language}>${words.normalize("NFKD")}</${language}>`]
      .map((letter) => letters[letter.codePointAt(0)!] ?? -1)
      .filter((id) => id >= 0)
    const text_ids = new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length])
    const text_mask = ones(ids.length)
    const seconds = Number((await length.run({ text_ids, style_dp: pace, text_mask })).duration!.data[0]) / SPEED
    const text_emb = (await text.run({ text_ids, style_ttl: voice, text_mask })).text_emb!
    const samples = Math.floor(seconds * ae.sample_rate)
    const frames = Math.ceil(samples / (ae.base_chunk_size * ttl.chunk_compress_factor))
    const size = ttl.latent_dim * ttl.chunk_compress_factor
    const latent_mask = ones(frames)
    let latent: ort.Tensor = floats(Float32Array.from({ length: size * frames }, noise), [1, size, frames])
    for (let step = 0; step < STEPS; step++) {
      if (!wanted()) return
      const out = await sound.run({
        noisy_latent: latent,
        text_emb,
        style_ttl: voice,
        latent_mask,
        text_mask,
        current_step: one(step),
        total_step: one(STEPS),
      })
      latent = out.denoised_latent!
    }
    const audio = (await wave.run({ latent })).wav_tts!.data as Float32Array
    return { audio: audio.slice(0, samples), rate: ae.sample_rate }
  }
}

const noise = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random())

let speak: ReturnType<typeof speech> | undefined
let skipped = 0
let queue = Promise.resolve()

scope.onmessage = ({ data: request }) => {
  if (request.type === "skip") {
    skipped = request.id
    return
  }
  queue = queue
    .then(async () => {
      if (request.type === "load") {
        const files = await download(request.model, (progress) => scope.postMessage({ type: "progress", ...progress }))
        // sentences may come now; they wait in the queue until the model is open
        scope.postMessage({ type: "stored" })
        speak = speech(files)
        await speak
        return
      }
      const wanted = () => request.id > skipped
      if (!speak || !wanted()) return
      const made = await (await speak)(request.text, request.language, wanted)
      if (made) scope.postMessage({ type: "speech", id: request.id, ...made }, [made.audio.buffer as ArrayBuffer])
    })
    .catch((error: unknown) =>
      scope.postMessage({ type: "failed", message: error instanceof Error ? error.message : String(error) }),
    )
}
