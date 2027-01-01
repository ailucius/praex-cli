/**
 * The gateway's answer at the day's limit names a token count and midnight UTC, because it does not know who reads it.
 * Here we know the user's clock, and that their own keys and local models go on working.
 */
export function limitMessage(raw: string, now = new Date(), timeZone?: string) {
  const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
  const at = reset.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone })
  const free = /\bupgrade\b/i.test(raw)
  const until = "Until then your own API key or a local model still works"
  return `You've used today's ${free ? "free " : ""}Praex limit. It starts over at ${at}. ${until}${free ? ", and Praex Pro gives you more: praex.ai" : "."}`
}
