// 5 Dec (session board): a list whose rows move while it is open must keep the cursor on the same item, not on
// the same row number, or Enter opens a different session than the one you were on.
// held = the item the cursor was put on (undefined if it was never put anywhere).
export function keptIndex<T>(
  values: readonly T[],
  index: number,
  held: { value: T } | undefined,
  same: (a: T, b: T) => boolean,
): number {
  if (values.length === 0) return 0
  if (held) {
    if (index >= 0 && index < values.length && same(values[index]!, held.value)) return index
    const found = values.findIndex((value) => same(value, held.value))
    if (found >= 0) return found
  }
  return Math.max(0, Math.min(index, values.length - 1))
}
