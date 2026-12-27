// Turns a written answer into sentences for the voice. Code blocks and tables stay on the screen.

const MAX = 200 // the voice gets worse on longer texts
const FIRST = 60 // a longer first sentence starts with its first clause, so that the answer begins sooner

const FENCE = /^\s*(```|~~~)/
const MARKER = /^\s*(#{1,6}|[-*+]|\d+[.)]|>)\s+/
// a dot before a small letter is an abbreviation or a date ("e.g. this", "27. prosinca")
const SENTENCE_END = /[.!?…]["'”’)\]*_`]*\s+(?=[^\s\p{Ll}])/gu
const FILE = /\b([\w-]+)\.(tsx?|jsx?|mjs|py|rs|go|json|md|ya?ml|toml|css|html|sh|lock)\b/g

/** The sentences that are ready to be read aloud. While the answer grows, sentences are only added. */
export function sentences(markdown: string, done: boolean) {
  const lines = markdown.split("\n")
  const out: string[] = []
  let code = false
  lines.forEach((line, index) => {
    const whole = done || index < lines.length - 1
    if (FENCE.test(line)) {
      if (whole) code = !code
      return
    }
    if (code || /^\s*\|/.test(line)) return
    let text = line
    while (MARKER.test(text)) text = text.replace(MARKER, "")
    let from = 0
    for (const end of text.matchAll(SENTENCE_END)) {
      out.push(...parts(text.slice(from, end.index + end[0].length), out.length === 0))
      from = end.index + end[0].length
    }
    if (whole) out.push(...parts(text.slice(from), out.length === 0))
  })
  return out
}

function parts(text: string, first: boolean) {
  let rest = clean(text)
  if (!/[\p{L}\p{N}]/u.test(rest)) return []
  if (!/[.!?…:;,]$/.test(rest)) rest += "."
  const out: string[] = []
  if (first && rest.length > FIRST) {
    const clause = /^.{20,}?[,;:](?=\s)/.exec(rest)?.[0]
    if (clause && clause.length < MAX) {
      out.push(clause)
      rest = rest.slice(clause.length).trim()
    }
  }
  while (rest.length > MAX) {
    const head = rest.slice(0, MAX)
    const cut = Math.max(head.lastIndexOf(", "), head.lastIndexOf("; ")) + 1 || head.lastIndexOf(" ")
    if (cut <= 0) break
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  return [...out, rest]
}

function clean(text: string) {
  return text
    .replace(/\]\([^)\s]*\)/g, "") // the address of a link
    .replace(/https?:\/\/(?:www\.)?([^\s/)]+)[^\s)]*/g, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/[\w.@~-]*(?:\/[\w.@-]+){2,}/g, (path) => path.slice(path.lastIndexOf("/") + 1))
    .replace(FILE, (_, name: string) => name.replaceAll("-", " "))
    .replace(/\s+[–—]\s+/g, ", ")
    .replace(/[–—]/g, "-")
    .replace(/[_|→←]/g, " ")
    .replace(/[[\]*`~#<>\\]/g, "")
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "")
    .replace(/\s+/g, " ")
    .replace(/ (?=[.,;:!?])/g, "")
    .trim()
}
