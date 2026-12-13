import { marked } from "marked"
import remend from "remend"

export type Block = {
  raw: string
  src: string
  mode: "full" | "live"
}

function refs(text: string) {
  return /^\[[^\]]+\]:\s+\S+/m.test(text) || /^\[\^[^\]]+\]:\s+/m.test(text)
}

function open(raw: string) {
  const match = raw.match(/^[ \t]{0,3}(`{3,}|~{3,})/)
  if (!match) return false
  const mark = match[1]
  if (!mark) return false
  const char = mark[0]
  const size = mark.length
  const last = raw.trimEnd().split("\n").at(-1)?.trim() ?? ""
  return !new RegExp(`^[\\t ]{0,3}${char}{${size},}[\\t ]*$`).test(last)
}

function heal(text: string) {
  return remend(text, { linkMode: "text-only" })
}

export function stream(text: string, live: boolean) {
  if (!live) return [{ raw: text, src: text, mode: "full" }] satisfies Block[]
  if (refs(text)) return [{ raw: text, src: heal(text), mode: "live" }] satisfies Block[]
  const tokens = marked.lexer(text)
  const grouped: Array<{ type: string; raw: string }> = []
  for (const token of tokens) {
    if (token.type === "space" && grouped.length > 0) {
      grouped[grouped.length - 1]!.raw += token.raw
    } else {
      grouped.push({ type: token.type, raw: token.raw })
    }
  }
  if (grouped.length <= 1) {
    const only = grouped[0]
    if (only?.type === "code" && open(only.raw)) {
      return [{ raw: only.raw, src: only.raw, mode: "live" }] satisfies Block[]
    }
    return [{ raw: text, src: heal(text), mode: "live" }] satisfies Block[]
  }
  return grouped.map((item, idx) => {
    const isLast = idx === grouped.length - 1
    if (item.type === "code") {
      return { raw: item.raw, src: item.raw, mode: "live" } satisfies Block
    }
    return {
      raw: item.raw,
      src: isLast ? heal(item.raw) : item.raw,
      mode: "live",
    } satisfies Block
  })
}
