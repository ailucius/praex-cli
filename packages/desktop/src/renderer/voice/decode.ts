// The model-independent half of speech to text: from scores to tokens, from tokens to text.

/** Index of the highest score in `scores[from..to)`, counted from `from`. */
export function best(scores: ArrayLike<number>, from = 0, to = scores.length) {
  let top = from
  for (let i = from + 1; i < to; i++) if (scores[i]! > scores[top]!) top = i
  return top - from
}

/** One token and its number per line. */
export function parseVocab(text: string) {
  return text
    .trimEnd()
    .split("\n")
    .map((line) => line.slice(0, line.lastIndexOf(" ")))
}

const encoder = new TextEncoder()

export function readTokens(tokens: number[], words: string[]) {
  const bytes: number[] = []
  for (const token of tokens) {
    const word = words[token] ?? ""
    if (/^<\|.*\|>$/.test(word)) continue
    const byte = /^<0x([0-9A-F]{2})>$/.exec(word)
    if (byte) bytes.push(parseInt(byte[1]!, 16))
    else bytes.push(...encoder.encode(word.replaceAll("▁", " ")))
  }
  return new TextDecoder().decode(Uint8Array.from(bytes)).trim()
}

const TOKENS_PER_FRAME = 10

/**
 * Greedy decoding for a transducer with durations (Parakeet TDT). `step` scores one frame of sound after the last token:
 * first every word, the last of them "nothing here", then how many frames to move on.
 */
export async function transduce(
  frames: number,
  words: number,
  step: (frame: number, last: number) => Promise<{ scores: ArrayLike<number>; keep: () => void }>,
) {
  const blank = words - 1
  const out: number[] = []
  let last = blank
  let here = 0
  for (let frame = 0; frame < frames; ) {
    const { scores, keep } = await step(frame, last)
    const token = best(scores, 0, words)
    const skip = best(scores, words)
    if (token !== blank) {
      keep()
      last = token
      out.push(token)
      here++
    }
    if (skip === 0 && token !== blank && here < TOKENS_PER_FRAME) continue
    frame += skip || 1
    here = 0
  }
  return out
}

/** Greedy decoding for a model that writes one token after another until its end token (Moonshine). */
export async function writeUntilEnd(
  input: { start: number; end: number; limit: number },
  next: (last: number, index: number) => Promise<number>,
) {
  const out: number[] = []
  while (out.length < input.limit) {
    const token = await next(out.at(-1) ?? input.start, out.length)
    if (token === input.end) break
    out.push(token)
  }
  return out
}
