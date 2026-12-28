// Catches our own name slipping into somebody else's code.
//
// Now and then our models write their own name where another one belongs (`PraexmodExtractor` for
// `ProfmodExtractor`). An edit that brings the name into a file is sent back once, with the line, unless the file, its
// path or the user mentioned it. The same edit sent again is saved: this is a hint, never a wall.

const NAMES = ["praex", "velox"]
/** the name as a word or part of one; our own folders, files and site (`.praex/`, `/tmp/praex`, `praex.json`) are not a slip */
const mention = (name: string) => new RegExp(`(?<!/|\\.(?=${name}/))${name}(?!\\.(?:ai|json)\\b|/)`, "i")
const RULES = NAMES.map((name) => ({ name, pattern: mention(name) }))

const LIMIT = 500
const told = new Set<string>()

type Message = { info: { role: string }; parts: ReadonlyArray<{ type: string; text?: string; synthetic?: boolean }> }

export type Input = {
  sessionID: string
  file: string
  before: string
  after: string
  messages: ReadonlyArray<Message>
}

/** the text to send back to the model, or undefined when the edit is fine */
export function slip(input: Input) {
  for (const { name, pattern } of RULES) {
    if (!pattern.test(input.after)) continue
    const known = (text: string) => text.toLowerCase().includes(name)
    if (known(input.before) || known(input.file)) continue
    if (
      input.messages.some(
        (msg) =>
          msg.info.role === "user" &&
          msg.parts.some((part) => part.type === "text" && !part.synthetic && known(part.text ?? "")),
      )
    )
      continue
    const key = [input.sessionID, input.file, name].join("\0")
    if (told.has(key)) continue
    if (told.size >= LIMIT) told.clear()
    told.add(key)
    const line = input.after.split("\n").find((text) => pattern.test(text)) ?? ""
    return [
      `Not saved: this edit writes "${line.match(pattern)?.[0] ?? name}" into ${input.file}, but neither the file nor the user mentions that name:`,
      `  ${line.trim().slice(0, 200)}`,
      "It is probably a slip for another name in this project. Check the name and send the edit again with the right one.",
      "If the name is really meant, send the same edit again and it will be saved.",
    ].join("\n")
  }
}

/** for tests */
export const reset = () => told.clear()

export * as OwnName from "./own-name"
