/** Which browsers the browser tools may use: Hands (the user's own Chrome) and the test browser Praex starts itself. */
export type Mode = { hands: boolean; test: boolean }

// Hands on and the test browser off: code that never sets a mode behaves as before the test browser.
let current: Mode = { hands: true, test: false }

export function setMode(m: Mode): void {
  current = { hands: m.hands, test: m.test }
}

export function mode(): Mode {
  return { ...current }
}
