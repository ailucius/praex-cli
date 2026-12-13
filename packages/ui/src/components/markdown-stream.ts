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
  const lines = raw.trimEnd().split(/\r?\n/)
  if (lines.length <= 1) return true
  const char = mark[0]
  const size = mark.length
  const last = lines.at(-1)?.trim() ?? ""
  return !new RegExp(`^[\\t ]{0,3}${char}{${size},}[\\t ]*$`).test(last)
}

/**
 * If `raw` is an unclosed fenced code block, extract its sanitized language token and body so
 * streaming renderers can output plain `<pre><code>` without invoking Shiki on every token.
 */
export function openCodeFence(raw: string): { lang: string; code: string } | undefined {
  if (!open(raw)) return undefined
  const match = raw.match(/^[ \t]{0,3}(?:`{3,}|~{3,})([^\r\n]*)(?:\r?\n([\s\S]*))?$/)
  if (!match) return undefined
  const token = (match[1] ?? "").trim().split(/\s+/)[0] ?? ""
  const lang = token.replace(/[^a-zA-Z0-9_+-]/g, "")
  return { lang, code: match[2] ?? "" }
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
