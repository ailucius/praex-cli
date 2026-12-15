// The run receipt logic lives in packages/ui so the desktop timeline uses the same rules (4 Dec).
import type { ReceiptLine } from "@opencode-ai/ui/util/run-receipt"
import type { WorkCounts } from "@opencode-ai/ui/util/run-summary"
import { formatTook } from "./status-line"
export { looksOnly, runReceipt, type ReceiptLine } from "@opencode-ai/ui/util/run-receipt"
export { workCounts, type WorkCounts } from "@opencode-ai/ui/util/run-summary"

// When inline tool rows are already visible above the closing reply, Changed/Ran lines duplicate
// the edit diffs and command lines that just rendered. Keep caveats (Could not run / Installed),
// and show the full receipt only when inline tool details are hidden.
export function visibleReceipt(lines: readonly ReceiptLine[], inlineToolsVisible: boolean): ReceiptLine[] {
  if (!inlineToolsVisible) return [...lines]
  return lines.filter((line) => line.label !== "Changed" && line.label !== "Ran")
}

// 15 Dec design: the closing receipt under a finished turn that used tools, "worked 12s · read 1 ·
// edited 1 · ran 1" (the tide mark before it is drawn by the view). The counts are the desktop's
// "Worked for" counts (workCounts in packages/ui). A turn without tools gets no receipt.
export function receiptLine(ms: number, counts: WorkCounts): string | undefined {
  const parts = [
    counts.read ? `read ${counts.read}` : "",
    counts.searched ? `searched ${counts.searched}` : "",
    counts.edited ? `edited ${counts.edited}` : "",
    counts.ran ? `ran ${counts.ran}` : "",
    counts.fetched ? `fetched ${counts.fetched}` : "",
    counts.webSearched ? `searched the web ${counts.webSearched}` : "",
  ].filter(Boolean)
  if (!parts.length) return undefined
  return [`worked ${formatTook(ms)}`, ...parts].join(" · ")
}
