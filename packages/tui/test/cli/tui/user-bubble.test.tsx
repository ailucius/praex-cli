import { afterEach, describe, expect, test } from "bun:test"
import { For } from "solid-js"
import { RGBA, type ScrollBoxRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { UserBubble } from "../../../src/routes/session"
import { foldMessage } from "../../../src/util/fold-message"

let setup: Awaited<ReturnType<typeof testRender>> | undefined
afterEach(() => {
  setup?.renderer.destroy()
  setup = undefined
})

const tall = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n")
const color = RGBA.fromHex("#b0419a")

// The session screen: a scroll area 11 rows high with a user's message and six replies under it.
async function screen(text: string, open: boolean) {
  let scroll!: ScrollBoxRenderable
  setup = await testRender(
    () => (
      <box width="100%" height="100%" paddingLeft={2} paddingRight={2}>
        <scrollbox ref={(r) => (scroll = r)} stickyScroll stickyStart="bottom" flexGrow={1}>
          <box id="message" flexShrink={0}>
            <UserBubble text={text} width={56} open={open} shortcut="ctrl+o" color={color} background={color} textColor={color} mutedColor={color} />
          </box>
          <For each={[1, 2, 3, 4, 5, 6]}>{(i) => <box flexShrink={0}><text>reply {i}</text></box>}</For>
        </scrollbox>
      </box>
    ),
    { width: 60, height: 11 },
  )
  for (let i = 0; i < 4; i++) await setup.renderOnce()
  const rows = scroll.content.getChildren()
  return { total: scroll.scrollHeight, message: rows[0]!.height, frame: setup.captureCharFrame() }
}

describe("a message longer than the window (26 Dec)", () => {
  test("opened, it counts with its full height, so the rows after it are not squeezed", async () => {
    const result = await screen(tall, true)
    // 30 lines and the row that folds it again
    expect(result.message).toBe(31)
    expect(result.total).toBe(37)
    expect(result.frame).toContain("reply 6")
  })

  test("folded, it keeps its start and its end and says what is hidden", async () => {
    const result = await screen(tall, false)
    expect(result.message).toBeLessThanOrEqual(12)
    expect(result.total).toBe(result.message + 6)
  })

  test("a short message hugs its text", async () => {
    const result = await screen("yo bro", false)
    expect(result.message).toBe(1)
    expect(result.total).toBe(11)
  })
})

describe("foldMessage", () => {
  test("short messages are left alone, blank lines around them are dropped", () => {
    expect(foldMessage("\nso do it bro\n", 80)).toEqual({ head: "so do it bro", hidden: 0, tail: "" })
    expect(foldMessage(Array(14).fill("x").join("\n"), 80).hidden).toBe(0)
  })

  test("a long paste shows its first and last lines", () => {
    const fold = foldMessage(tall, 80)
    expect(fold.head.split("\n")[0]).toBe("line 1")
    expect(fold.tail.split("\n").at(-1)).toBe("line 30")
    expect(fold.head.split("\n").length + fold.tail.split("\n").length + fold.hidden).toBe(30)
  })

  test("one endless line is cut too", () => {
    const fold = foldMessage("word ".repeat(2000), 80)
    expect(fold.hidden).toBeGreaterThan(50)
    expect(fold.head.length + fold.tail.length).toBeLessThan(80 * 12)
  })
})
