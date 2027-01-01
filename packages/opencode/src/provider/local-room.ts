import type { ModelMessage, Tool } from "ai"
import { Token } from "@opencode-ai/core/util/token"

// A model server on this computer can drop the part of a prompt that does not fit and still answer with a plain 200.
// Ollama gives a model 4,096 tokens on a card under 24 GB, less than the first prompt of a coding session, and drops
// the start, so the model never sees its instructions. The reply's own count gives it away: it is the room, not the
// prompt. Ollama says what the room is (/api/ps); for other servers only a count far under our estimate is a sign.
// Measured on Ollama 0.18.3: 0.87 to 1.6 of our estimate when the prompt fits.
const CUT_BELOW = 0.55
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

/** How many tokens Ollama gives this model now; undefined for any other server. Asked only when a reply looks cut. */
export async function ollamaRoom(url: unknown, model: string): Promise<number | undefined> {
  if (typeof url !== "string" || !URL.canParse(url)) return undefined
  const reply = await fetch(new URL("/api/ps", url), { signal: AbortSignal.timeout(1500), redirect: "error" }).catch(
    () => undefined,
  )
  const body = reply?.ok ? await reply.json().catch(() => undefined) : undefined
  const found = Array.isArray(body?.models)
    ? body.models.find((m: any) => m?.name === model || m?.name === `${model}:latest`)
    : undefined
  return typeof found?.context_length === "number" && found.context_length > 0 ? found.context_length : undefined
}

/** A reply's own count worth a second look: a round number, as a room is, or far less than what was sent. */
export const looksCut = (sent: number, read: number | undefined): read is number =>
  !!read && (read % 1024 === 0 || read % 1000 === 0 || read < sent * CUT_BELOW)

/** What to tell the user when a local server read less than it was sent; undefined when all is well. */
export function cutNotice(input: { model: string; sent: number; read: number | undefined; room?: number }) {
  if (!looksCut(input.sent, input.read)) return undefined
  if (input.room ? input.read < input.room : input.read >= input.sent * CUT_BELOW) return undefined
  const read = input.read.toLocaleString("en-US")
  if (!input.room)
    return `${input.model} read only ${read} tokens, much less than it was sent, so part of the prompt is missing. Give it a longer context in the settings of its server.`
  const room = ROOMS.find((x) => x >= input.sent * 1.5) ?? ROOMS[ROOMS.length - 1]
  return `Ollama gives ${input.model} only ${read} tokens and dropped the start of the prompt, with its instructions. Raise the context length in the Ollama app's settings, or start it with OLLAMA_CONTEXT_LENGTH=${room} ollama serve.`
}
