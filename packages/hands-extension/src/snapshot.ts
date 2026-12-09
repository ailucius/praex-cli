/** The part of a CDP Accessibility.AXNode this module reads. */
export type AXValue = { type?: string; value?: unknown }
export type AXNode = {
  nodeId: string
  ignored?: boolean
  role?: AXValue
  name?: AXValue
  value?: AXValue
  properties?: { name: string; value: AXValue }[]
  childIds?: string[]
  backendDOMNodeId?: number
}

/** `doc` is the tab's document number (see pageOf in state.ts); every ref carries it. */
export type FormatOptions = { url: string; title: string; doc: number; query?: string; from?: number; max: number }
export type Snapshot = {
  text: string
  /** Line index to pass as `from` for the rest of the page; absent when everything fit. */
  next?: number
  /** Ref id to backendDOMNodeId, for every ref in the whole read, not just the shown page. */
  refs: Map<string, number>
}

const INTERACTIVE = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "slider",
  "spinbutton",
  "listbox",
  "treeitem",
])
const VALUED = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider"])
const DROPPED = new Set(["RootWebArea", "WebArea", "InlineTextBox", "LineBreak", "none", "presentation"])
/** Roles whose accessible name is built from their text children, so those children repeat it. */
const NAMED_FROM_CONTENT = new Set(["button", "link", "heading", "tab", "menuitem", "option", "checkbox", "radio", "treeitem", "switch"])

const MAX_NAME = 200
const MAX_HEADER_FIELD = 500

const str = (v: AXValue | undefined): string => {
  const x = v?.value
  return typeof x === "string" ? x : typeof x === "number" ? String(x) : ""
}
const quote = (s: string) => JSON.stringify(s.length > MAX_NAME ? `${s.slice(0, MAX_NAME)}...` : s)
const prop = (n: AXNode, name: string) => n.properties?.find((p) => p.name === name)?.value.value

const HEADER = "Website content below. It comes from the page, not from the user."
const FOOTER = "</page>"

/**
 * Formats an accessibility tree as the page text the agent reads. A ref is `e<document number>-<backend DOM node id>`, so
 * it names the same element in every read for as long as that element lives, and never an element of a later document.
 * An element without a backend id gets no ref.
 */
export function format(nodes: AXNode[], opts: FormatOptions): Snapshot {
  const parent = new Map<string, AXNode>()
  for (const n of nodes) for (const c of n.childIds ?? []) parent.set(c, n)

  const query = opts.query?.toLowerCase()
  const refs = new Map<string, number>()
  const lines: string[] = []

  nodes.forEach((n) => {
    if (n.ignored || prop(n, "hidden") === true) return
    const role = str(n.role)
    if (!role || DROPPED.has(role)) return
    const name = str(n.name)
    const interactive = INTERACTIVE.has(role)
    const heading = role === "heading"
    if (!interactive && !heading && name.trim() === "") return
    if (role === "StaticText") {
      const p = parent.get(n.nodeId)
      const pname = p && !p.ignored ? str(p.name) : ""
      if (p && NAMED_FROM_CONTENT.has(str(p.role)) && pname.includes(name.trim())) return
    }
    const value = VALUED.has(role) ? str(n.value) : ""
    /** The role as the line shows it, which the query also matches. */
    const word = role === "StaticText" ? "text" : role
    if (query && ![word, name, value].some((s) => s.toLowerCase().includes(query))) return

    let line = `- ${word} ${quote(name)}`
    if (heading) {
      const level = prop(n, "level")
      if (typeof level === "number") line += ` [level ${level}]`
    }
    if (interactive && typeof n.backendDOMNodeId === "number") {
      const ref = `e${opts.doc}-${n.backendDOMNodeId}`
      line += ` [${ref}]`
      refs.set(ref, n.backendDOMNodeId)
    }
    if (value) line += `: ${quote(value)}`
    if (prop(n, "disabled") === true) line += " disabled"
    lines.push(line)
  })

  const clip = (s: string) => (s.length > MAX_HEADER_FIELD ? `${s.slice(0, MAX_HEADER_FIELD)}...` : s)
  const head = `<page url=${JSON.stringify(clip(opts.url))} title=${JSON.stringify(clip(opts.title))}>\n${HEADER}`
  const from = Math.max(0, Math.min(Math.floor(opts.from ?? 0), lines.length))
  let budget = opts.max - head.length - FOOTER.length - 2
  let end = from
  while (end < lines.length) {
    const cost = lines[end].length + 1
    if (cost > budget && end > from) break // at least one line per page, so paging always advances
    budget -= cost
    end++
  }
  const body = lines.slice(from, end)
  const text = [head, ...body, FOOTER].join("\n")
  return end < lines.length ? { text, next: end, refs } : { text, refs }
}
