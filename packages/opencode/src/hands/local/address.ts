const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function localHost(raw: string): boolean {
  const host = raw.endsWith(".") ? raw.slice(0, -1) : raw
  if (host === "localhost" || host.endsWith(".localhost")) return true
  if (host === "[::1]" || host === "0.0.0.0") return true
  const m = IPV4.exec(host)
  return m !== null && Number(m[1]) === 127 && m.slice(1).every((part) => Number(part) <= 255)
}

/** True for http(s) addresses on this machine: localhost, *.localhost, 127.0.0.0/8, [::1], 0.0.0.0. */
export function isLocalUrl(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
  return localHost(parsed.hostname)
}

export function isLocalOrigin(origin: string): boolean {
  return isLocalUrl(origin)
}

/** A file: address in any case, with or without leading blanks. The test browser opens none. */
export const isFileUrl = (url: unknown): boolean =>
  typeof url === "string" && (/^\s*file:/i.test(url) || (URL.canParse(url) && new URL(url).protocol === "file:"))
