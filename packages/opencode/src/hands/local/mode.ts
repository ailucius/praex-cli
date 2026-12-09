/** Which browsers the browser tools may use: Hands (the user's own Chrome) and the test browser Praex starts itself. */
export type Mode = { hands: boolean; test: boolean }

const DEFAULT: Mode = { hands: true, test: false }

// Hands on and the test browser off: code that never sets a mode behaves as before the test browser.
let current: Mode = { ...DEFAULT }
let registered = false

/** For tests only: production code goes through registerMode. Counts as a registration, so a registry load that follows ORs into it. */
export function setMode(m: Mode): void {
  registered = true
  current = { hands: m.hands, test: m.test }
}

/**
 * Called once per project instance as its tools load. A server process can host several instances, so a plain
 * replace would let the last one to load switch the test browser off for the others: the first registration
 * replaces the default, later ones are OR-ed in. Within a process the mode only turns on; turning it off in the
 * config takes effect after a restart.
 */
export function registerMode(m: Mode): void {
  if (!registered) {
    registered = true
    current = { hands: m.hands, test: m.test }
    return
  }
  current = { hands: current.hands || m.hands, test: current.test || m.test }
}

/** Back to the default and to "nothing registered yet". For tests. */
export function resetMode(): void {
  current = { ...DEFAULT }
  registered = false
}

export function mode(): Mode {
  return { ...current }
}
