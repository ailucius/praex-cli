import { expect, test } from "bun:test"
import { sentences } from "./speakable"

const ANSWER = `## Result

I found it: the **login page** closes the connection too early, e.g. when the server is slow. Do you want me to fix it?

- First, open \`packages/desktop/src/renderer/pilot-hud.tsx\`
- Then see [the docs](https://praex.ai/docs/start). It is short.
1. One step

\`\`\`ts
const secret = "Not read. Never."
\`\`\`

| File | State |
|---|---|
| a.ts | done |

---
Done on 27. prosinca. All good! ✅`

test("reads an answer the way a person would say it", () => {
  expect(sentences(ANSWER, true)).toEqual([
    "Result.",
    "I found it: the login page closes the connection too early, e.g. when the server is slow.",
    "Do you want me to fix it?",
    "First, open pilot hud.",
    "Then see the docs.",
    "It is short.",
    "One step.",
    "Done on 27. prosinca.",
    "All good!",
  ])
})

test("a sentence that was ready never changes while the answer grows", () => {
  const all = sentences(ANSWER, true)
  let before = 0
  for (let i = 0; i <= ANSWER.length; i++) {
    const ready = sentences(ANSWER.slice(0, i), false)
    expect(ready).toEqual(all.slice(0, ready.length))
    expect(ready.length).toBeGreaterThanOrEqual(before)
    before = ready.length
  }
  expect(before).toBeGreaterThan(5)
})

test("waits for the end of a sentence, and takes what is left when the answer is complete", () => {
  expect(sentences("I am looking", false)).toEqual([])
  expect(sentences("I am looking", true)).toEqual(["I am looking."])
  expect(sentences("I am looking.", false)).toEqual([])
  expect(sentences("I am looking.\n", false)).toEqual(["I am looking."])
})

test("a long first sentence starts with its first clause, so the answer begins sooner", () => {
  expect(
    sentences("The server closes the connection too early, so the second request always fails and the page stays empty.", true),
  ).toEqual(["The server closes the connection too early,", "so the second request always fails and the page stays empty."])
})

test("very long sentences are cut into parts the voice can say", () => {
  const long = Array.from({ length: 90 }, (_, i) => `word${i}`).join(" ")
  const parts = sentences(long, true)
  expect(parts.length).toBeGreaterThan(2)
  expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(201)
  expect(parts.join(" ").replaceAll(".", "")).toBe(long)
})

test("web addresses, names with underscores and marks", () => {
  expect(sentences("See https://www.praex.ai/pricing?x=1 now. Set MAX_TOKENS <b>first</b> — it matters.", true)).toEqual([
    "See praex.ai now.",
    "Set MAX TOKENS first, it matters.",
  ])
})

test("a tag between two words is a space", () => {
  expect(sentences("Run it once<br>then look at <b>the log</b>.", true)).toEqual(["Run it once then look at the log."])
})
