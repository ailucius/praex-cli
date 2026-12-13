import { EOL } from "os"
import { Schema } from "effect"

// Squared-tilde mark + PRAEX wordmark (matches tui/src/logo.ts)
const mark = [
  `█▀▀▀▀▀▀▀▀▀█`, //
  `█▄▄▀▀▀▄▄▄▀█`,
  `█▄▄▄▄▄▄▄▄▄█`,
]

const wordmark = [
  `█▀▀▀▄ █▀▀▀▄ ▄▀▀▀▄ █▀▀▀▀ ▀▄ ▄▀`, //
  `█▄▄▄▀ █▄▄▄▀ █▄▄▄█ █▀▀▀    █  `,
  `█     █  ▀▄ █   █ █▄▄▄▄ ▄▀ ▀▄`,
]

export class CancelledError extends Schema.TaggedErrorClass<CancelledError>()("UICancelledError", {}) {}

export const Style = {
  TEXT_HIGHLIGHT: "\x1b[96m",
  TEXT_HIGHLIGHT_BOLD: "\x1b[96m\x1b[1m",
  TEXT_DIM: "\x1b[90m",
  TEXT_DIM_BOLD: "\x1b[90m\x1b[1m",
  TEXT_NORMAL: "\x1b[0m",
  TEXT_NORMAL_BOLD: "\x1b[1m",
  TEXT_WARNING: "\x1b[93m",
  TEXT_WARNING_BOLD: "\x1b[93m\x1b[1m",
  TEXT_DANGER: "\x1b[91m",
  TEXT_DANGER_BOLD: "\x1b[91m\x1b[1m",
  TEXT_SUCCESS: "\x1b[92m",
  TEXT_SUCCESS_BOLD: "\x1b[92m\x1b[1m",
  TEXT_INFO: "\x1b[94m",
  TEXT_INFO_BOLD: "\x1b[94m\x1b[1m",
}

const ANSI_RE = /\x1b\[[0-9;]*m/g

function useColor() {
  return Boolean(process.stderr.isTTY) && !process.env.NO_COLOR
}

export function println(...message: string[]) {
  print(...message)
  process.stderr.write(EOL)
}

export function print(...message: string[]) {
  blank = false
  const text = message.join(" ")
  process.stderr.write(useColor() ? text : text.replace(ANSI_RE, ""))
}

let blank = false
export function empty() {
  if (blank) return
  println(useColor() ? Style.TEXT_NORMAL : "")
  blank = true
}

export function logo(pad?: string) {
  const color = process.stdout.isTTY || process.stderr.isTTY
  const purple = "\x1b[38;5;141m"
  const bright = "\x1b[1m\x1b[97m"
  const result: string[] = []
  for (let i = 0; i < wordmark.length; i++) {
    if (pad) result.push(pad)
    const row = mark[i] + " " + wordmark[i]
    result.push(color ? purple + mark[i] + Style.TEXT_NORMAL + " " + bright + wordmark[i] + Style.TEXT_NORMAL : row)
    result.push(EOL)
  }
  return result.join("").trimEnd()
}

export async function input(prompt: string): Promise<string> {
  const readline = require("readline")
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })

  return new Promise((resolve) => {
    rl.question(prompt, (answer: string) => {
      rl.close()
      resolve(answer.trim())
    })
  })
}

export function error(message: string) {
  if (message.startsWith("Error: ")) {
    message = message.slice("Error: ".length)
  }
  println(Style.TEXT_DANGER_BOLD + "Error: " + Style.TEXT_NORMAL + message)
}

export function markdown(text: string): string {
  return text
}

export * as UI from "./ui"
