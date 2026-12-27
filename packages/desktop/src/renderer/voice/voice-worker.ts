// Turns audio into text. Runs outside the page, so the window stays responsive, and ending it gives all its memory back.
import { best, createAlphabet, parseVocab, readTokens, transduce, writeUntilEnd } from "./decode"
import { download, floats, json, open, ort } from "./engine"
import { RATE } from "./segments"
import type { WorkerReply, WorkerRequest } from "./voice"

const scope = self as unknown as {
  postMessage: (reply: WorkerReply) => void
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null
}

const int64 = (value: number, dims: number[]) => new ort.Tensor("int64", BigInt64Array.of(BigInt(value)), dims)
const int32 = (value: number, dims: number[]) => new ort.Tensor("int32", Int32Array.of(value), dims)

type Reader = (audio: Float32Array) => Promise<string>

async function moonshine(files: Record<string, Uint8Array>): Promise<Reader> {
  const encoder = await open(files.encoder!)
  const decoder = await open(files.decoder!)
  const vocab = (json(files.words!) as { model: { vocab: Record<string, number> } }).model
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
  const alphabet = createAlphabet(words)
  return async (audio) => {
    const heard = await features.run({ waveforms: floats(audio, [1, audio.length]), waveforms_lens: int64(audio.length, [1]) })
    const encoded = await encoder.run({ audio_signal: heard.features!, length: heard.features_lens! })
    const sound = encoded.outputs!
    const [, size, stride] = sound.dims as [number, number, number]
    const data = sound.data as Float32Array
    const silent = floats(new Float32Array(1280), [2, 1, 640])
    const write = async (without: number[] = []) => {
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
          const scores = out.outputs!.data as Float32Array
          for (const token of without) scores[token] = -Infinity
          return { scores, keep: () => (state = [out.output_states_1!, out.output_states_2!]) }
        },
      )
      return readTokens(tokens, words)
    }
    const text = await write()
    const unlikely = alphabet.unlikely(text, audio.length / RATE)
    return unlikely ? write(unlikely) : text
  }
}

let reader: Promise<Reader> | undefined
let queue = Promise.resolve()

scope.onmessage = ({ data: request }) => {
  queue = queue
    .then(async () => {
      if (request.type === "load") {
        const files = await download(request.model, (progress) =>
          scope.postMessage({ type: "progress", ...progress }),
        )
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
