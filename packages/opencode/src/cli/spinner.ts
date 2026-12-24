import * as prompts from "@clack/prompts"

/**
 * The spinner for every command. In a pipe, a log or another program there is nothing to turn, and each frame would be
 * written as new text, so there it writes each message once.
 */
export function spinner() {
  if (process.stdout.isTTY) return prompts.spinner()
  return {
    start: (message = "") => prompts.log.step(message),
    message: (message = "") => prompts.log.step(message),
    stop: (message = "", code = 0) => (code ? prompts.log.error(message) : prompts.log.success(message)),
  }
}
