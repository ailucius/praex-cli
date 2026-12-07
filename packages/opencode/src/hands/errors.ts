export type HandsErrorCode =
  | "not_installed"
  | "not_running"
  | "protocol_mismatch"
  | "stopped"
  | "tab_closed"
  | "stale_ref"
  | "site_changed"
  | "refused_field"
  | "not_interactive"
  | "socket_unsafe"
  | "busy_profile"
  | "timeout"
  | "failed"

const TEXT: Record<HandsErrorCode, string> = {
  not_installed: "Praex Hands is not set up. Run `praex hands install`, then add the Praex extension to Chrome.",
  not_running: "Chrome with the Praex extension is not running. Open Chrome and try again.",
  protocol_mismatch: "The Praex extension and this praex version do not match. Update both, then try again.",
  stopped: "Browser control is off. Ask the user to turn it back on in the Praex extension.",
  tab_closed: "The tab was closed.",
  stale_ref: "The page changed. Read it again.",
  // a page request named one site and the tab is on another by the time it runs
  site_changed: "The tab moved to another site. List the tabs again.",
  refused_field: "That is a password, card or CAPTCHA field. Praex never fills those. Ask the user to do this step.",
  not_interactive: "Browser tools work in interactive Praex sessions only (the terminal app or the desktop app).",
  // callers append the folder path
  socket_unsafe: "The Praex Hands socket folder is not private to this user. Remove it and try again.",
  busy_profile: "Another browser profile is connected to Praex.",
  timeout: "The browser did not answer in time.",
  failed: "The browser action failed.",
}

/** What a call that was running when the user stopped browser control is told (its code is still `stopped`). */
export const STOPPED_WHILE_RUNNING = "The user stopped browser control."

/** In place of an action's follow-up page text: the action ran, then the tab moved to a site the session has not approved. */
export const MOVED_AFTER = "The tab then moved to another site. List the tabs again."

/** A click by ref whose point is covered by another element (code `failed`). */
export const COVERED = "Another element covers it. Read the page again."

/** A request bigger than one browser message may carry (code `failed`). */
export const TOO_LARGE = "That is too much text for one call. Send it in smaller parts."

/** User-facing text for an error code. */
export function message(code: HandsErrorCode): string {
  return TEXT[code]
}

export class HandsError extends Error {
  readonly code: HandsErrorCode
  constructor(code: HandsErrorCode, text?: string) {
    super(text ?? message(code))
    this.name = "HandsError"
    this.code = code
  }
}
