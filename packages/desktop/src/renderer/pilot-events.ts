// Follows the events of the local server. A message may only be sent once events arrive: the server says a single time
// that a new answer starts, and an answer whose start was missed is not shown.
import type { PilotSseEnvelope } from "./pilot-hud-state"

/** Resolves when the first event is here, or when none will come. Goes on until `signal` stops it. */
export function followEvents(input: {
  url: string
  headers: Record<string, string>
  signal: AbortSignal
  onEvent: (event: PilotSseEnvelope) => void
  patience?: number // milliseconds
}) {
  return new Promise<void>((ready) => {
    const giveUp = setTimeout(ready, input.patience ?? 3000)
    const done = () => {
      clearTimeout(giveUp)
      ready()
    }
    void read(input, done)
      .catch(() => {}) // stopped, or the server is gone
      .finally(done)
  })
}

async function read(input: Parameters<typeof followEvents>[0], onFirst: () => void) {
  const res = await fetch(input.url, {
    headers: { ...input.headers, Accept: "text/event-stream" },
    signal: input.signal,
  })
  if (!res.ok || !res.body) return
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  while (!input.signal.aborted) {
    const { done, value } = await reader.read()
    if (done) return
    buffer += decoder.decode(value, { stream: true })
    const frames = buffer.split(/\r?\n\r?\n/)
    buffer = frames.pop() ?? ""
    for (const frame of frames) {
      const data = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
      if (data.length === 0) continue
      try {
        input.onEvent(JSON.parse(data.join("\n")) as PilotSseEnvelope)
      } catch {
        // not JSON
      }
      onFirst()
    }
  }
}
