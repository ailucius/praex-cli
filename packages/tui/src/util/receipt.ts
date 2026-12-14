// The run receipt logic lives in packages/ui so the desktop timeline uses the same rules (4 Dec).
import type { ReceiptLine } from "@opencode-ai/ui/util/run-receipt"
export { looksOnly, runReceipt, type ReceiptLine } from "@opencode-ai/ui/util/run-receipt"

// When inline tool rows are already visible above the closing reply, Changed/Ran lines duplicate
// the edit diffs and command lines that just rendered. Keep caveats (Could not run / Installed),
// and show the full receipt only when inline tool details are hidden.
export function visibleReceipt(lines: readonly ReceiptLine[], inlineToolsVisible: boolean): ReceiptLine[] {
  if (!inlineToolsVisible) return [...lines]
  return lines.filter((line) => line.label !== "Changed" && line.label !== "Ran")
}
