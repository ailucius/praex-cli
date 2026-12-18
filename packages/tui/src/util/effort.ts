// 18 Dec: how a thinking level is worded, in one place. The command is /effort and the picker "Effort";
// before, the command was /variants, the picker "Model variant", and thinking switched off read "effort none".
// A model names its own levels (low, high, xhigh, none, minimal, max ...); a level this file does not know
// is shown as the model names it, in lower case.

const WORDS: Record<string, string> = {
  none: "off",
  xhigh: "extra high",
}

/** "off", "low", "extra high". Empty when no level is chosen (the model's default). */
export function effortLabel(level: string | undefined): string {
  const key = (level ?? "").trim().toLowerCase()
  if (!key || key === "default") return ""
  return WORDS[key] ?? key
}

/** The same words with a capital, for the picker's rows: "Off", "Extra high". */
export function effortTitle(level: string): string {
  const label = effortLabel(level)
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : "Default"
}

/** The picker's order: thinking off first, then the levels as the model lists them (low to high). */
export function effortOrder(levels: readonly string[]): string[] {
  const off = levels.filter((level) => level.trim().toLowerCase() === "none")
  return [...off, ...levels.filter((level) => !off.includes(level))]
}

