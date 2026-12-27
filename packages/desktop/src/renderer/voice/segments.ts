// Cuts microphone audio into sentences at the pauses, so text appears while someone is still talking.

/** Samples per second; both speech models expect this rate. */
export const RATE = 16_000

const FRAME = RATE / 50 // 20 ms
const BEFORE = 15 // frames kept from before the first sound
const AFTER = 10 // frames kept from the pause
const MIN_VOICED = 10 // less sound than this is a click, not speech
const TALKING = 15 // this much sound, 0.3 s, and someone is talking
const MAX = 1250 // 25 s
const CUT_WINDOW = 150 // a sentence at MAX is cut at the quietest point of its last 3 s

type Frame = { audio: Float32Array; level: number; voiced: boolean }

/** `pause` is how many seconds of quiet end a sentence. */
export function createSegmenter(pause = 1) {
  const PAUSE = Math.round((pause * RATE) / FRAME)
  const block = new Float32Array(FRAME)
  let filled = 0
  let background = Infinity
  let frames: Frame[] = []
  let quiet = 0
  let speaking = false

  const voiced = (list: Frame[]) => list.filter((frame) => frame.voiced).length

  const join = (list: Frame[]) => {
    const out = new Float32Array(list.length * FRAME)
    list.forEach((frame, i) => out.set(frame.audio, i * FRAME))
    return voiced(list) < MIN_VOICED ? undefined : out
  }

  const add = (frame: Frame) => {
    frames.push(frame)
    if (!speaking) {
      if (frame.voiced) speaking = true
      else if (frames.length > BEFORE) frames.shift()
      quiet = 0
      return
    }
    quiet = frame.voiced ? 0 : quiet + 1
    if (quiet >= PAUSE) {
      const done = join(frames.slice(0, frames.length - PAUSE + AFTER))
      frames = frames.slice(-BEFORE)
      speaking = false
      return done
    }
    if (frames.length < MAX) return
    let cut = frames.length - 1
    for (let i = frames.length - CUT_WINDOW; i < frames.length; i++) if (frames[i]!.level < frames[cut]!.level) cut = i
    const done = join(frames.slice(0, cut + 1))
    frames = frames.slice(cut + 1)
    return done
  }

  return {
    /** Takes audio of any length and returns the sentences that ended in it. */
    push(audio: Float32Array) {
      const out: Float32Array[] = []
      for (let i = 0; i < audio.length; ) {
        const take = Math.min(FRAME - filled, audio.length - i)
        block.set(audio.subarray(i, i + take), filled)
        filled += take
        i += take
        if (filled < FRAME) break
        filled = 0
        const level = Math.sqrt(block.reduce((sum, x) => sum + x * x, 0) / FRAME)
        // falls to a quieter level at once, rises slowly, and stays below normal speech
        background = Math.min(level, background * 1.003, 0.02)
        const done = add({ audio: block.slice(), level, voiced: level > Math.max(0.008, background * 3) })
        if (done) out.push(done)
      }
      return out
    },
    /** Whether someone is in the middle of a sentence. */
    talking: () => speaking && voiced(frames) >= TALKING,
    /** What was said since the last pause, when the microphone is switched off. */
    flush() {
      const done = speaking ? join(frames) : undefined
      frames = []
      filled = 0
      quiet = 0
      speaking = false
      return done
    },
  }
}
