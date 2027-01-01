import type { ModelMessage, Tool } from "ai"
import { Token } from "@opencode-ai/core/util/token"

// A model server on this computer can drop the part of a prompt that does not fit and still answer with a plain 200.
// Ollama gives a model 4,096 tokens on a card under 24 GB, less than the first prompt of a coding session, and there
// is no way to ask for more, or for an error, on its OpenAI endpoint (github.com/ollama/ollama/issues/14259). The
// model's real room is in /api/ps once it is loaded. The reply's own count comes only at the end, and is the room
// (0.18) or about half of it (0.34 and later).
// A prompt took 0.74 to 2.5 of our estimate over 500 files of this repo, so under 0.7 some of it was not read.
const LEAST = 0.7
const MOST = 2.5
// Other servers do not tell their room; only a count far too low is a sign.
const FAR_TOO_LOW = 0.55
const SMALLEST_ROOM = 4096
// What Ollama's documentation asks for with coding tools (docs.ollama.com/context-length), then the next sizes up.
const ROOMS = [64_000, 128_000, 256_000]

export const CUT_TITLE = "Prompt cut"

export function isLocalUrl(url: unknown): boolean {
  if (typeof url !== "string" || !URL.canParse(url)) return false
  const host = new URL(url).hostname
  return (
    ["localhost", "0.0.0.0", "[::1]", "host.docker.internal"].includes(host) ||
    host.endsWith(".local") ||
    /^(127|10)(\.\d+){3}$|^192\.168(\.\d+){2}$|^172\.(1[6-9]|2\d|3[01])(\.\d+){2}$/.test(host)
  )
}

/** About how many tokens a request holds. Pictures and files are left out: their bytes are not text to the model. */
export function promptEstimate(messages: ModelMessage[], tools: Record<string, Tool>): number {
  const text = (value: unknown) =>
    JSON.stringify(value, (key, x) => (key === "data" || key === "image" || x instanceof Uint8Array ? undefined : x)) ??
    ""
  const schemas = Object.entries(tools).map(([name, tool]) => {
    const schema = tool.inputSchema as { jsonSchema?: unknown } | undefined
    return { name, description: tool.description, schema: schema?.jsonSchema }
  })
  return Token.estimate(text(messages)) + (schemas.length ? Token.estimate(text(schemas)) : 0)
}

/** The tokens Ollama gives this model now, 0 while that is not known yet, undefined when the server is not Ollama. */
export async function ollamaRoom(url: unknown, model: string): Promise<number | undefined> {
  if (typeof url !== "string" || !URL.canParse(url)) return undefined
  const ask = { signal: AbortSignal.timeout(1500), redirect: "error" } as const
  const reply = await fetch(new URL("/api/ps", url), ask).catch(() => undefined)
  if (!reply) return 0
  const body = reply.ok ? await reply.json().catch(() => undefined) : undefined
  if (!Array.isArray(body?.models)) return undefined
  const found = body.models.find((m: any) => m?.name === model || m?.name === `${model}:latest`)
  return typeof found?.context_length === "number" ? found.context_length : 0
}

/** Long enough that Ollama's usual room may not hold it: worth asking for the room while the reply is still to come. */
export const mayNotFit = (sent: number) => sent * LEAST > SMALLEST_ROOM

/** A reply's own count worth a second look: too low for what was sent, or a round number, as a room is. */
export const looksCut = (sent: number, read: number | undefined): read is number =>
  !!read && (read < sent * LEAST || read % 1024 === 0 || read % 1000 === 0)

/** What to tell the user when a local server did not read all it was sent; undefined when all is well. */
export function cutNotice(input: { model: string; sent: number; read?: number; room?: number }) {
  const { model, sent, read, room } = input
  if (!room) {
    if (!read || read >= sent * FAR_TOO_LOW) return undefined
    return `${model} read only ${read.toLocaleString("en-US")} tokens, much less than it was sent, so part of the prompt is missing. Give it a longer context in the settings of its server.`
  }
  const tooLong = sent * LEAST > room
  const cut = !!read && (read >= room || (read < sent * LEAST && sent * MOST > room))
  if (!tooLong && !cut) return undefined
  const more = ROOMS.find((x) => x >= sent * 1.5) ?? ROOMS[ROOMS.length - 1]
  return `Ollama gives ${model} only ${room.toLocaleString("en-US")} tokens, so part of the prompt was dropped, often the instructions. Raise the context length in the Ollama app's settings, or start it with OLLAMA_CONTEXT_LENGTH=${more} ollama serve.`
}
