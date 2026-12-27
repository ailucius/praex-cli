import { describe, expect, test } from "bun:test"
import { createAlphabet, parseVocab, readTokens, transduce, writeUntilEnd } from "./decode"

const words = ["▁Hello", "▁wor", "ld", "<0xC4>", "<0x8D>", "<blk>"]

test("tokens become text: word starts are spaces, byte tokens join into letters", () => {
  expect(readTokens([0, 1, 2], words)).toBe("Hello world")
  expect(readTokens([0, 3, 4], words)).toBe("Helloč")
  expect(readTokens([], words)).toBe("")
})

test("a vocabulary file has one token and its number per line, a token may hold spaces", () => {
  expect(parseVocab("<unk> 0\n▁a 1\na b 2\n<blk> 3\n")).toEqual(["<unk>", "▁a", "a b", "<blk>"])
})

/** Scores where `token` wins, and `skip` (how many sound frames to move on) wins. */
const scores = (token: number, skip: number) =>
  Float32Array.from({ length: words.length + 5 }, (_, i) => (i === token || i === words.length + skip ? 1 : 0))

test("the transducer moves through the sound as the model says", async () => {
  const seen: [number, number][] = []
  const plan = [scores(0, 2), scores(5, 1), scores(1, 0), scores(2, 4)]
  const out = await transduce(6, words.length, async (frame, last) => {
    seen.push([frame, last])
    return { scores: plan[seen.length - 1]!, keep: () => {} }
  })
  expect(out).toEqual([0, 1, 2])
  expect(seen).toEqual([
    [0, 5],
    [2, 0],
    [3, 0],
    [3, 1],
  ])
})

test("the transducer keeps the model's memory only when it wrote a token", async () => {
  let kept = 0
  const plan = [scores(0, 1), scores(5, 1), scores(5, 1)]
  let i = 0
  await transduce(3, words.length, async () => ({ scores: plan[i++]!, keep: () => void kept++ }))
  expect(kept).toBe(1)
})

test("the transducer always ends, even when the model never moves on", async () => {
  const out = await transduce(2, words.length, async () => ({ scores: scores(0, 0), keep: () => {} }))
  expect(out).toHaveLength(20)
})

test("writing stops at the end token or at the limit", async () => {
  const next = [7, 8, 2, 9]
  expect(await writeUntilEnd({ start: 1, end: 2, limit: 10 }, async (_, i) => next[i]!)).toEqual([7, 8])
  expect(await writeUntilEnd({ start: 1, end: 2, limit: 3 }, async () => 5)).toEqual([5, 5, 5])
})

describe("alphabet", () => {
  const words = ["\u2581Da", "\u2581Да", ",", "\u2581по"]

  test("a short sentence in another alphabet than the ones before is read again without it", () => {
    const alphabet = createAlphabet(words)
    expect(alphabet.unlikely("Možeš li pokrenuti sve testove?", 3.2)).toBeUndefined()
    expect(alphabet.unlikely("Да, поправи то.", 1.6)).toEqual([1, 3])
    expect(alphabet.unlikely("Da, popravi to.", 1.6)).toBeUndefined()
  })

  test("works the other way round too", () => {
    const alphabet = createAlphabet(words)
    alphabet.unlikely("Запусти все тесты, пожалуйста.", 3)
    expect(alphabet.unlikely("Da.", 0.6)).toEqual([0])
  })

  test("a longer sentence is a change of language", () => {
    const alphabet = createAlphabet(words)
    alphabet.unlikely("Run all the tests for me.", 3)
    expect(alphabet.unlikely("Запусти все тесты, пожалуйста.", 3)).toBeUndefined()
    expect(alphabet.unlikely("Да.", 0.6)).toBeUndefined()
  })

  test("the first sentence and numbers decide nothing", () => {
    const alphabet = createAlphabet(words)
    expect(alphabet.unlikely("Да.", 0.6)).toBeUndefined()
    expect(alphabet.unlikely("42", 0.6)).toBeUndefined()
    expect(alphabet.unlikely("Да.", 0.6)).toBeUndefined()
  })
})
