/** "frame" is an embedded frame Praex cannot check; classifyField never returns it, the caller does. */
export type FieldKind = "password" | "card" | "captcha" | "frame"

/** What the page says about one element. Everything is optional except the tag. */
export type FieldFacts = {
  tag: string
  type?: string
  autocomplete?: string
  name?: string
  id?: string
  label?: string
  frameUrl?: string
}

const PASSWORD_AUTOCOMPLETE = new Set(["current-password", "new-password", "one-time-code"])
const CARD_TEXT = /card.?number|cc.?num|cvc|cvv|security.?code|expir/i

/** Frame hosts that serve a CAPTCHA. A leading dot means the host and any subdomain. */
const CAPTCHA_HOSTS = [".hcaptcha.com", "www.recaptcha.net", "challenges.cloudflare.com", ".arkoselabs.com", ".funcaptcha.com"]

function isCaptchaFrame(frameUrl: string | undefined): boolean {
  if (!frameUrl) return false
  let url: URL
  try {
    url = new URL(frameUrl)
  } catch {
    return false
  }
  if (url.hostname === "www.google.com") return url.pathname === "/recaptcha" || url.pathname.startsWith("/recaptcha/")
  return CAPTCHA_HOSTS.some((h) => (h.startsWith(".") ? url.hostname === h.slice(1) || url.hostname.endsWith(h) : url.hostname === h))
}

/** Which kind of field Praex never fills, or null for an ordinary element. */
export function classifyField(el: FieldFacts): FieldKind | null {
  const tokens = (el.autocomplete ?? "").toLowerCase().split(/\s+/).filter(Boolean)
  if (el.type?.toLowerCase() === "password" || tokens.some((t) => PASSWORD_AUTOCOMPLETE.has(t))) return "password"
  if (tokens.some((t) => t.startsWith("cc-")) || [el.name, el.id, el.label].some((s) => s && CARD_TEXT.test(s))) return "card"
  if (isCaptchaFrame(el.frameUrl)) return "captcha"
  return null
}
