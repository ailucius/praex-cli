// 5 Dec: the question dock numbers its options 1 to 9 and a digit key picks one, as the terminal's list does.

/** The digit key that picks the option at this index: 1 to 9, none past the ninth. */
export function optionKey(index: number) {
  return Number.isInteger(index) && index >= 0 && index < 9 ? String(index + 1) : undefined
}

/** The option index a digit key picks, or undefined when the key is not 1 to 9 or past the last option. */
export function keyOption(key: string, count: number) {
  if (!/^[1-9]$/.test(key)) return undefined
  const index = Number(key) - 1
  return index < count ? index : undefined
}
