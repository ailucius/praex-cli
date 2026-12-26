import { afterEach, describe, expect, test } from "bun:test"
import { createSignal, For, Show } from "solid-js"
import type { ScrollBoxRenderable } from "@opentui/core"
import { testRender, type JSX } from "@opentui/solid"
import { RGBA } from "@opentui/core"
import { compactDiffPreview } from "../../../src/util/compact-diff"
import {
  backgroundTaskResult,
  InlineDiffPreview,
  formatCompletedSubagentDetail,
  formatSubagentRetry,
  formatSubagentTitle,
  subagentLabel,
  InlineToolRow,
  parseApplyPatchFiles,
  parseDiagnostics,
  parseQuestionAnswers,
  parseQuestions,
  parseTodos,
  toolDisplay,
} from "../../../src/routes/session"

let testSetup: Awaited<ReturnType<typeof testRender>> | undefined

afterEach(() => {
  testSetup?.renderer.destroy()
  testSetup = undefined
})

type ToolFixture = { icon: string; label: string; error?: string }

const tools: readonly ToolFixture[] = [
  {
    icon: "",
    label:
      'searched "OPENCODE.*DB|database|sqlite|drizzle|dev.*db|data.*dir|xdg|APPDATA" in packages/opencode/src (151 matches)',
  },
  {
    icon: "",
    label: 'searched "**/*db*" in packages/opencode (6 matches)',
  },
  {
    icon: "",
    label: "read packages/opencode/src/storage/db.ts [offset=1, limit=130]",
  },
  {
    icon: "",
    label: "read packages/opencode/src/index.ts [offset=1, limit=100]",
    error: "No LSP server available for this file type.",
  },
  {
    icon: "",
    label:
      'searched "export const OPENCODE_DB|OPENCODE_DB|OPENCODE_DEV|Global\\.Path\\.data|data =" in packages/opencode/src (115 matches)',
  },
] as const

function ShellOutput() {
  return (
    <box id="tool-block-shell" marginTop={1} paddingTop={1} paddingBottom={1} paddingLeft={2} gap={1}>
      <text paddingLeft={3}># List files</text>
      <box gap={1}>
        <text>$ ls</text>
        <text>file.ts</text>
      </box>
    </box>
  )
}

function UserMessage() {
  return (
    <box id="message-user">
      <box paddingTop={1} paddingBottom={1} paddingLeft={2}>
        <text>Check whether the next tool remains separated.</text>
      </box>
    </box>
  )
}

function Fixture(props: { errorExpanded?: boolean; before?: "shell" | "user" }) {
  return (
    <box flexDirection="column" width={72}>
      <box flexDirection="column">
        {props.before === "shell" && <ShellOutput />}
        {props.before === "user" && <UserMessage />}
        <For each={tools}>
          {(item) => (
            <InlineToolRow
              icon={item.icon}
              complete={true}
              pending=""
              failed={Boolean(item.error)}
              error={item.error}
              errorExpanded={props.errorExpanded}
              separateAfter={(id) => id === "message-user"}
            >
              {item.label}
            </InlineToolRow>
          )}
        </For>
      </box>
    </box>
  )
}

function SubagentGroupFixture() {
  return (
    <box flexDirection="column" width={72}>
      <InlineToolRow id="tool-inline-before" icon="" complete={true} pending="">
        searched "Task" (2 matches)
      </InlineToolRow>
      <InlineToolRow id="tool-inline-subagent-one" icon="⠙" complete={true} pending="" subagent={true}>
        Explore · Inspect active task spacing
      </InlineToolRow>
      <InlineToolRow id="tool-inline-subagent-two" icon="✓" complete={true} pending="" subagent={true}>
        {"Task · Confirm completed task spacing\n↳ 1 step · 501ms"}
      </InlineToolRow>
      <InlineToolRow id="tool-inline-after" icon="" complete={true} pending="">
        read src/cli/cmd/tui/routes/session/index.tsx
      </InlineToolRow>
    </box>
  )
}

function LoadedReadBeforeSubagentFixture() {
  return (
    <box flexDirection="column" width={72}>
      <InlineToolRow id="tool-inline-read" icon="" complete={true} pending="">
        read src/cli/cmd/tui/routes/session/index.tsx
      </InlineToolRow>
      <box id="tool-inline-loaded-read-child" paddingLeft={3}>
        <text paddingLeft={3}>↳ loaded src/cli/cmd/tui/routes/session/tools.tsx</text>
      </box>
      <InlineToolRow id="tool-inline-subagent-after-read" icon="✓" complete={true} pending="" subagent={true}>
        {"Explore · Inspect active task spacing\n↳ 1 step · 501ms"}
      </InlineToolRow>
    </box>
  )
}

function AssistantSummaryBeforeSubagentFixture() {
  return (
    <box flexDirection="column" width={72}>
      <box id="assistant-summary-message-one" paddingLeft={3}>
        <text>▣ Build · Little Frank · 53.1s</text>
      </box>
      <InlineToolRow id="tool-inline-subagent-one" icon="✓" complete={true} pending="" subagent={true}>
        {"Build · Review changes\n↳ 48 steps · 1m 40s"}
      </InlineToolRow>
    </box>
  )
}

function AssistantErrorBeforeSubagentFixture() {
  return (
    <box flexDirection="column" width={72}>
      <box id="assistant-error-message-one" border={["left"]} paddingTop={1} paddingBottom={1} paddingLeft={2}>
        <text>Managed inference requires an active Member plan</text>
      </box>
      <InlineToolRow id="tool-inline-subagent-one" icon="✓" complete={true} pending="" subagent={true}>
        {"Build · Review changes\n↳ 48 steps · 1m 40s"}
      </InlineToolRow>
    </box>
  )
}

function StickyScrollFixture(props: { separated: boolean; scroll: (scroll: ScrollBoxRenderable) => void }) {
  return (
    <scrollbox ref={props.scroll} stickyScroll={true} stickyStart="bottom" height={3} width={72}>
      <box height={1}>
        <text>First row</text>
      </box>
      <box height={1}>
        <text>Second row</text>
      </box>
      <Show when={props.separated}>
        <box id="text-before-tool">
          <text>Assistant text</text>
        </box>
      </Show>
      <InlineToolRow icon="→" complete={true} pending="">
        Read src/cli/cmd/tui/routes/session/index.tsx
      </InlineToolRow>
    </scrollbox>
  )
}

function FailedPendingToolFixture() {
  return (
    <InlineToolRow icon="%" complete={false} pending="Preparing a patch" failed={true} failure="Patch failed">
      Patch
    </InlineToolRow>
  )
}

function FailedCompleteToolFixture() {
  return (
    <InlineToolRow icon="→" complete={true} pending="Reading a file" failed={true} failure="Read failed">
      Read src/index.ts
    </InlineToolRow>
  )
}

// A finished single-file edit: the plain-word row, then the compact diff right under it.
const EDIT_DIFF = [
  "@@ -1,2 +1,12 @@",
  " def add(a, b):",
  "     return a + b",
  ...Array.from({ length: 10 }, (_, i) => `+line ${i + 1}`),
].join("\n")

function EditDiffFixture() {
  const preview = compactDiffPreview(EDIT_DIFF, 8)!
  return (
    <box flexDirection="column" width={72}>
      <InlineToolRow id="tool-inline-group-edit" icon="" complete={true} pending="">
        edited calc.py{"  "}+{preview.added}
      </InlineToolRow>
      <InlineDiffPreview
        id="tool-inline-group-diff-edit"
        preview={preview}
        shortcut="ctrl+o"
        maxChars={62}
        addedColor={RGBA.fromHex("#4fd6be")}
        removedColor={RGBA.fromHex("#c53b53")}
        mutedColor={RGBA.fromHex("#9d9599")}
        borderColor={RGBA.fromHex("#332d36")}
      />
    </box>
  )
}

async function renderFrame(component: () => JSX.Element, options: { width: number; height: number }) {
  testSetup = await testRender(component, options)
  await testSetup.renderOnce()

  return testSetup
    .captureCharFrame()
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trimEnd()
}

describe("TUI inline tool wrapping", () => {
  test("falls back for unknown tool names", () => {
    expect(toolDisplay("bash")).toBe("bash")
    expect(toolDisplay("plugin_tool")).toBe("generic")
    expect(toolDisplay("invalid")).toBe("invalid")
    // 15 Dec: memory calls were printed raw ("→ memory [action=remember, ...]") although MemoryToolRow exists
    expect(toolDisplay("memory")).toBe("memory")
  })

  test("replaces pending copy when a tool fails before completion", async () => {
    const frame = await renderFrame(() => <FailedPendingToolFixture />, { width: 72, height: 3 })
    expect(frame).toContain("Patch failed")
    expect(frame).not.toContain("Preparing a patch")
  })

  test("preserves useful completed copy when a tool fails", async () => {
    const frame = await renderFrame(() => <FailedCompleteToolFixture />, { width: 72, height: 3 })
    expect(frame).toContain("Read src/index.ts")
    expect(frame).not.toContain("Read failed")
  })

  test("a failed tool says so under its row, and a click's worth of detail replaces the line", async () => {
    const error = "File not found: /w/praex/next-level/calc.py\n\nThe working folder is /w/praex-next-level."
    const row = (expanded: boolean) => () => (
      <InlineToolRow
        icon="→"
        complete={true}
        pending="Reading a file"
        failed={true}
        error={error}
        errorBrief="Failed: File not found: /w/praex/next-level/calc.py"
        errorExpanded={expanded}
      >
        Read /w/praex/next-level/calc.py
      </InlineToolRow>
    )

    const closed = await renderFrame(row(false), { width: 72, height: 6 })
    expect(closed).toContain("Read /w/praex/next-level/calc.py")
    expect(closed).toContain("Failed: File not found: /w/praex/next-level/calc.py")
    expect(closed).not.toContain("The working folder is")
    testSetup?.renderer.destroy()

    const open = await renderFrame(row(true), { width: 72, height: 6 })
    expect(open).toContain("The working folder is /w/praex-next-level.")
    expect(open).not.toContain("Failed:")
  })

  test("filters malformed nested tool wire data", () => {
    expect(
      parseApplyPatchFiles([
        null,
        { type: "add" },
        { type: "add", relativePath: "a.ts", filePath: "a.ts", patch: "diff", deletions: 0 },
      ]),
    ).toEqual([
      { type: "add", relativePath: "a.ts", filePath: "a.ts", patch: "diff", deletions: 0, movePath: undefined },
    ])
    expect(parseTodos([null, { status: "pending" }, { status: "pending", content: "Safe" }])).toEqual([
      { status: "pending", content: "Safe" },
    ])
    expect(parseQuestions([{}, { question: 1 }, { question: "Continue?" }])).toEqual([{ question: "Continue?" }])
    expect(parseQuestionAnswers([null, ["yes", 1], "no"])).toEqual([[], ["yes"], []])
    expect(parseQuestionAnswers({})).toBeUndefined()
  })

  test("ignores diagnostics with malformed nested ranges", () => {
    expect(
      parseDiagnostics(
        {
          "a.ts": [
            { severity: 1, message: "missing range" },
            { severity: 1, message: "bad line", range: { start: { line: "0", character: 1 } } },
            { severity: 1, message: "valid", range: { start: { line: 2, character: 3 } } },
          ],
        },
        "a.ts",
      ),
    ).toEqual([{ message: "valid", range: { start: { line: 2, character: 3 } } }])
  })

  test("formats completed subagent details as steps and duration", () => {
    expect(formatCompletedSubagentDetail(0, "1s")).toBe("1s")
    expect(formatCompletedSubagentDetail(1, "1s")).toBe("1 step · 1s")
    expect(formatCompletedSubagentDetail(2, "1m 06s")).toBe("2 steps · 1m 06s")
  })

  test("names the subagent only when it means something, with no dashes", () => {
    expect(subagentLabel(undefined)).toBe("Task")
    expect(subagentLabel("general")).toBe("Task")
    expect(subagentLabel("explore")).toBe("Explore")
    expect(formatSubagentTitle("Task", "Audit stripboard project", false)).toBe("Task · Audit stripboard project")
    expect(formatSubagentTitle("Explore", "Inspect renderer", true)).toBe("Explore · Inspect renderer (background)")
    expect(formatSubagentTitle("Task", "", false)).toBe("Task")
    expect(formatSubagentTitle("Task", "Audit", false)).not.toMatch(/[\u2013\u2014]/)
  })

  test("reads a background task's result message", () => {
    const text =
      '<task id="ses_1" state="completed">\n<summary>Background task completed: Find bugs</summary>\n<task_result>\nok\n</task_result>\n</task>'
    expect(backgroundTaskResult(text)).toEqual({ failed: false, description: "Find bugs" })
    expect(backgroundTaskResult("<summary>Background task failed: Audit</summary>")).toEqual({
      failed: true,
      description: "Audit",
    })
    expect(backgroundTaskResult("hello")).toBeUndefined()
  })

  test("keeps retry status ahead of wrapping messages", () => {
    expect(formatSubagentRetry(2, "Rate limited by provider")).toBe("Retrying (attempt 2) · Rate limited by provider")
  })

  test("snapshots consecutive grep, glob, and read rows at a narrow width", async () => {
    expect(await renderFrame(() => <Fixture />, { width: 72, height: 12 })).toMatchSnapshot()
  })

  test("snapshots expanded tool errors under the tool text", async () => {
    expect(await renderFrame(() => <Fixture errorExpanded />, { width: 72, height: 12 })).toMatchSnapshot()
  })

  test("keeps separation after a shell output block", async () => {
    expect(await renderFrame(() => <Fixture before="shell" />, { width: 72, height: 16 })).toMatchSnapshot()
  })

  test("keeps separation after a padded user message", async () => {
    expect(await renderFrame(() => <Fixture before="user" />, { width: 72, height: 14 })).toMatchSnapshot()
  })

  test("separates a contiguous subagent group from inline tools", async () => {
    expect(await renderFrame(() => <SubagentGroupFixture />, { width: 72, height: 10 })).toMatchSnapshot()
  })

  test("a finished single-file edit shows its compact diff under the plain-word row", async () => {
    const frame = await renderFrame(() => <EditDiffFixture />, { width: 72, height: 12 })
    expect(frame).toContain("edited calc.py  +10")
    expect(frame).toContain("+ line 1")
    expect(frame).toContain("... 2 more lines · ctrl+o for full diff")
    expect(frame).toMatchSnapshot()
  })

  test("separates a subagent group after an expanded read", async () => {
    expect(await renderFrame(() => <LoadedReadBeforeSubagentFixture />, { width: 72, height: 8 })).toMatchSnapshot()
  })

  test("separates a subagent from the previous assistant summary", async () => {
    expect(
      await renderFrame(() => <AssistantSummaryBeforeSubagentFixture />, { width: 72, height: 5 }),
    ).toMatchSnapshot()
  })

  test("separates a subagent from the previous assistant error", async () => {
    expect(await renderFrame(() => <AssistantErrorBeforeSubagentFixture />, { width: 72, height: 7 })).toMatchSnapshot()
  })

  test("updates sticky-bottom geometry when a text separator mounts and unmounts", async () => {
    const [separated, setSeparated] = createSignal(false)
    let scroll: ScrollBoxRenderable | undefined
    testSetup = await testRender(
      () => <StickyScrollFixture separated={separated()} scroll={(value) => (scroll = value)} />,
      {
        width: 72,
        height: 3,
      },
    )

    await testSetup.renderOnce()
    expect(scroll?.scrollHeight).toBe(3)
    expect(scroll?.scrollTop).toBe(Math.max(0, scroll!.scrollHeight - scroll!.viewport.height))

    setSeparated(true)
    await testSetup.renderOnce()
    expect(scroll?.scrollHeight).toBe(5)
    expect(scroll?.scrollTop).toBe(Math.max(0, scroll!.scrollHeight - scroll!.viewport.height))

    setSeparated(false)
    await testSetup.renderOnce()
    expect(scroll?.scrollHeight).toBe(3)
    expect(scroll?.scrollTop).toBe(Math.max(0, scroll!.scrollHeight - scroll!.viewport.height))
  })
})

// 26 Dec: a call stopped (esc) while the model was still writing it has no input yet; it must not keep the spinner.
test("a call stopped before its input arrived reads as stopped", async () => {
  testSetup = await testRender(
    () => (
      <box>
        <InlineToolRow icon="" complete={undefined} pending="Finding files" stopped>
          searched undefined
        </InlineToolRow>
        <InlineToolRow icon="" complete={true} pending="Finding files" stopped>
          searched "*.ts"
        </InlineToolRow>
      </box>
    ),
    { width: 60, height: 4 },
  )
  await testSetup.renderOnce()
  const rows = testSetup.captureCharFrame().split("\n").map((row) => row.trim())
  expect(rows[0]).toBe("Finding files: stopped")
  expect(rows[1]).toBe('searched "*.ts": stopped')
})
