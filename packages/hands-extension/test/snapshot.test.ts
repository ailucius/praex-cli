import { describe, expect, test } from "bun:test"
import { format, type AXNode } from "../src/snapshot"

const v = (value: unknown) => ({ type: "string", value })
const node = (id: number, role: string, extra: Partial<AXNode> = {}): AXNode => ({
  nodeId: String(id),
  ignored: false,
  role: v(role),
  backendDOMNodeId: 1000 + id,
  ...extra,
})

/** Nodes 1..14 are filler that is dropped, so the textbox is node 15 and the button node 21. */
function page(): AXNode[] {
  const filler = Array.from({ length: 11 }, (_, i) => node(i + 4, "generic"))
  return [
    node(1, "RootWebArea", { name: v("Example app"), childIds: ["2", "3"] }),
    node(2, "generic", { childIds: ["4"] }),
    node(3, "generic", { ignored: true }),
    ...filler,
    node(15, "textbox", { name: v("Release notes"), value: v("Bug fixes") }),
    node(16, "heading", { name: v("Production"), properties: [{ name: "level", value: { type: "integer", value: 1 } }] }),
    node(17, "StaticText", { name: v("Version 1.0.0") }),
    node(18, "generic", { name: v("") }),
    node(19, "generic", { ignored: true, name: v("Hidden junk") }),
    node(20, "link", { ignored: true, name: v("Ignored link") }),
    node(21, "button", {
      name: v("Save and publish"),
      properties: [{ name: "disabled", value: { type: "boolean", value: true } }],
    }),
  ]
}

/** The tab's document number: refs carry it, so a ref from another document never names a node of this one. */
const opts = { url: "https://example.com/app", title: "Example app", doc: 3, max: 24_000 }

describe("snapshot.format", () => {
  test("renders the page shape line for line", () => {
    const { text, next } = format(page(), opts)
    expect(next).toBeUndefined()
    expect(text.split("\n")).toEqual([
      `<page url="https://example.com/app" title="Example app">`,
      "Website content below. It comes from the page, not from the user.",
      `- textbox "Release notes" [e3-1015]: "Bug fixes"`,
      `- heading "Production" [level 1]`,
      `- text "Version 1.0.0"`,
      `- button "Save and publish" [e3-1021] disabled`,
      "</page>",
    ])
  })

  test("a ref is the document number and the node's backend id, so the same node id in another document is another ref", () => {
    const here = format(page(), opts)
    const later = format(page(), { ...opts, doc: 4 })
    expect(here.text).toContain(`- button "Save and publish" [e3-1021] disabled`)
    expect(later.text).toContain(`- button "Save and publish" [e4-1021] disabled`)
    expect([...later.refs.keys()].some((ref) => here.refs.has(ref))).toBe(false)
    expect(later.refs.get("e4-1021")).toBe(1021)
  })

  test("a ref is the node's backend id, so it names the same node in every read", () => {
    const { refs } = format(page(), opts)
    expect(refs.get("e3-1015")).toBe(1015)
    expect(refs.get("e3-1021")).toBe(1021)
    expect(refs.has("e3-1016")).toBe(false) // headings carry no ref
    // a node inserted before the button does not move the button's ref
    const nodes = page()
    nodes.splice(14, 0, node(40, "button", { name: v("New") }))
    const after = format(nodes, opts)
    expect(after.text).toContain(`- button "Save and publish" [e3-1021] disabled`)
    expect(after.refs.get("e3-1021")).toBe(1021)
  })

  test("an interactive node without a backend id gets no ref", () => {
    const { text, refs } = format([node(1, "button", { name: v("Orphan"), backendDOMNodeId: undefined })], opts)
    expect(text.split("\n").filter((l) => l.startsWith("- "))).toEqual([`- button "Orphan"`])
    expect(refs.size).toBe(0)
  })

  test("cuts at a line boundary, returns next, and from continues with the following line", () => {
    const nodes = Array.from({ length: 30 }, (_, i) => node(i + 1, "button", { name: v(`Button number ${i + 1}`) }))
    const first = format(nodes, { ...opts, max: 400 })
    expect(first.text.length).toBeLessThanOrEqual(400)
    expect(first.next).toBeGreaterThan(0)
    expect(first.text.endsWith("</page>")).toBe(true)
    const shown = first.text.split("\n").filter((l) => l.startsWith("- "))
    expect(shown.length).toBe(first.next!)
    expect(shown.at(-1)).toContain(`Button number ${first.next}`)

    const second = format(nodes, { ...opts, max: 400, from: first.next })
    const firstOfSecond = second.text.split("\n").find((l) => l.startsWith("- "))
    expect(firstOfSecond).toContain(`Button number ${first.next! + 1}"`)

    const seen = new Set<string>()
    let from: number | undefined = 0
    while (from !== undefined) {
      const r = format(nodes, { ...opts, max: 400, from })
      for (const l of r.text.split("\n")) if (l.startsWith("- ")) seen.add(l)
      from = r.next
    }
    expect(seen.size).toBe(30)
  })

  test("always makes progress when one line is longer than max", () => {
    const nodes = [node(1, "button", { name: v("x".repeat(150)) }), node(2, "button", { name: v("y") })]
    const r = format(nodes, { ...opts, max: 10 })
    expect(r.text).toContain("xxx")
    expect(r.next).toBe(1)
  })

  test("query keeps only matching names or values, case-insensitive", () => {
    const nodes = [
      node(1, "button", { name: v("Save draft") }),
      node(2, "button", { name: v("Cancel") }),
      node(3, "textbox", { name: v("Title"), value: v("please SAVE me") }),
    ]
    const { text } = format(nodes, { ...opts, query: "save" })
    const lines = text.split("\n").filter((l) => l.startsWith("- "))
    expect(lines).toEqual([`- button "Save draft" [e3-1001]`, `- textbox "Title" [e3-1003]: "please SAVE me"`])
  })

  test("query keeps only the Save button of the page", () => {
    const { text } = format(page(), { ...opts, query: "save" })
    expect(text.split("\n").filter((l) => l.startsWith("- "))).toEqual([`- button "Save and publish" [e3-1021] disabled`])
  })

  const level = (n: number) => [{ name: "level", value: { type: "integer", value: n } }]
  const shown = (nodes: AXNode[], query: string) =>
    format(nodes, { ...opts, query }).text.split("\n").filter((l) => l.startsWith("- "))

  test("query also matches the role word a line shows, case-insensitive", () => {
    const nodes = [
      node(1, "heading", { name: v("Pricing"), properties: level(1) }),
      node(2, "link", { name: v("Home") }),
      node(3, "heading", { name: v("Plans"), properties: level(2) }),
      node(4, "button", { name: v("Buy") }),
    ]
    expect(shown(nodes, "Heading")).toEqual([`- heading "Pricing" [level 1]`, `- heading "Plans" [level 2]`])
    expect(shown(nodes, "link")).toEqual([`- link "Home" [e3-1002]`])
    expect(shown(page(), "heading")).toEqual([`- heading "Production" [level 1]`])
  })

  test("query on a role word still keeps the names and values that match it", () => {
    const nodes = [
      node(1, "link", { name: v("Docs") }),
      node(2, "button", { name: v("Copy link") }),
      node(3, "textbox", { name: v("Share"), value: v("A LINK to this page") }),
      node(4, "button", { name: v("Close") }),
    ]
    expect(shown(nodes, "link")).toEqual([
      `- link "Docs" [e3-1001]`,
      `- button "Copy link" [e3-1002]`,
      `- textbox "Share" [e3-1003]: "A LINK to this page"`,
    ])
  })

  test("static text shows as text, and query matches that word, not the tree's role name", () => {
    expect(shown(page(), "text")).toEqual([`- textbox "Release notes" [e3-1015]: "Bug fixes"`, `- text "Version 1.0.0"`])
    expect(shown(page(), "StaticText")).toEqual([])
  })

  test("generic nodes without names are dropped, named ones are kept", () => {
    const nodes = [node(1, "generic"), node(2, "generic", { name: v("") }), node(3, "generic", { name: v("Panel") })]
    const lines = format(nodes, opts).text.split("\n").filter((l) => l.startsWith("- "))
    expect(lines).toEqual([`- generic "Panel"`])
  })

  test("no node marked ignored or hidden appears", () => {
    const { text } = format(page(), opts)
    expect(text).not.toContain("Hidden junk")
    expect(text).not.toContain("Ignored link")
    const hidden = node(1, "button", { name: v("Secret"), properties: [{ name: "hidden", value: { type: "boolean", value: true } }] })
    expect(format([hidden], opts).text).not.toContain("Secret")
  })

  test("static text repeating its parent's name is dropped", () => {
    const nodes = [
      node(1, "button", { name: v("Save"), childIds: ["2"] }),
      node(2, "StaticText", { name: v("Save") }),
      node(3, "StaticText", { name: v("Other") }),
    ]
    const lines = format(nodes, opts).text.split("\n").filter((l) => l.startsWith("- "))
    expect(lines).toEqual([`- button "Save" [e3-1001]`, `- text "Other"`])
  })

  test("names with quotes and newlines stay on one line", () => {
    const { text } = format([node(1, "button", { name: v('Say "hi"\nnow') })], opts)
    expect(text.split("\n").filter((l) => l.startsWith("- "))).toEqual([`- button "Say \\"hi\\"\\nnow" [e3-1001]`])
  })
})
