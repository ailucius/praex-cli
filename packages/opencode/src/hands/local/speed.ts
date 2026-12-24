/**
 * How fast a page loads, for `browser_navigate` with speed: one load without the cache, measured by the browser's own
 * performance entries. It says the times, and beyond them only what is worth fixing.
 */

type Send = (method: string, params?: object) => Promise<unknown>

/** What phone tests commonly assume (Lighthouse's mobile setting): a mid-range phone on a slow 4G connection. */
const SLOW = { rate: 4, latency: 150, downloadThroughput: (1.6 * 1024 * 1000) / 8, uploadThroughput: (750 * 1024) / 8 }

/** Web Vitals' limits for a good page, and for blocked time Lighthouse's. */
const GOOD_LARGEST = 2_500
const GOOD_SHIFT = 0.1
const GOOD_BLOCKED = 200
/** A file the first paint waits for is worth a line from here on. */
const WAIT_MS = 100

/** Loading may take this long after the navigation has settled, and content may move this long after loading. */
const LOAD_MS = 15_000
const AFTER_MS = 600

const MEASURE = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const end = performance.now() + ${LOAD_MS}
  const nav = () => performance.getEntriesByType("navigation")[0]
  while (!nav()?.loadEventEnd && performance.now() < end) await wait(50)
  const since = performance.now() - (nav()?.loadEventEnd || performance.now())
  if (since < ${AFTER_MS}) await wait(${AFTER_MS} - since)
  const seen = async (type) => {
    const list = []
    const o = new PerformanceObserver((l) => list.push(...l.getEntries()))
    try { o.observe({ type, buffered: true }) } catch { return list }
    await wait(50)
    list.push(...o.takeRecords())
    o.disconnect()
    return list
  }
  const name = (el) => (el.localName + (el.id && "#" + el.id) + [...el.classList].slice(0, 3).map((c) => "." + c).join("")).slice(0, 60)
  const element = (n) => (n && n.nodeType === 1 ? n : n && n.parentElement)
  const [largest, shifts, tasks] = await Promise.all(["largest-contentful-paint", "layout-shift", "longtask"].map(seen))
  const moved = new Map()
  let shift = 0
  for (const s of shifts) {
    if (s.hadRecentInput) continue
    shift += s.value
    for (const source of s.sources || []) {
      const el = element(source.node)
      if (el && el !== document.body && el !== document.documentElement) moved.set(name(el), (moved.get(name(el)) || 0) + s.value)
    }
  }
  const last = largest[largest.length - 1], n = nav()
  const first = performance.getEntriesByName("first-contentful-paint")[0]?.startTime
  const file = (e) => {
    const u = new URL(e.name, location.href)
    return (u.host === location.host ? "" : u.host + "/") + (u.pathname.split("/").filter(Boolean).pop() || "").slice(-60)
  }
  // Without an icon of the page's own the browser asks for this one, on every page.
  const files = performance.getEntriesByType("resource").filter((e) => !(e.initiatorType === "other" && e.name.endsWith("/favicon.ico")))
  // A script further down is marked blocking too, but the page may show before it is in.
  const before = (e) => e.renderBlockingStatus === "blocking" && e.duration >= ${WAIT_MS} && (first === undefined || e.responseEnd <= first)
  return {
    first,
    largest: last && { at: last.startTime, name: last.element ? name(last.element) : "" },
    loaded: n?.loadEventEnd || undefined,
    blocked: tasks.reduce((sum, t) => sum + Math.max(0, t.duration - 50), 0),
    shift,
    moved: [...moved].sort((a, b) => b[1] - a[1]).slice(0, 3).map((m) => m[0]),
    waiting: files.filter(before).sort((a, b) => b.duration - a.duration).slice(0, 3).map((e) => ({ name: file(e), ms: e.duration })),
    requests: files.length + 1,
    bytes: files.reduce((sum, e) => sum + e.transferSize, n?.transferSize || 0),
    big: files.filter((e) => e.transferSize >= 100_000).sort((a, b) => b.transferSize - a.transferSize).slice(0, 3).map((e) => ({ name: file(e), bytes: e.transferSize })),
  }
})()`

type Seen = {
  first?: number
  largest?: { at: number; name: string }
  loaded?: number
  blocked: number
  shift: number
  moved: string[]
  waiting: { name: string; ms: number }[]
  requests: number
  bytes: number
  big: { name: string; bytes: number }[]
}

const whole = (n: number) => Math.round(n).toLocaleString("en-US")
const ms = (n: number) => `${whole(n)} ms`
const kb = (n: number) => `${whole(Math.max(1, n / 1024))} KB`

export function speedText(seen: Seen, phone: boolean): string {
  const lines = [
    [
      seen.first === undefined ? "Nothing was drawn" : `Something shows after ${ms(seen.first)}`,
      ...(seen.largest
        ? [
            `the largest part${seen.largest.name ? ` (${seen.largest.name})` : ""} after ${ms(seen.largest.at)}${seen.largest.at > GOOD_LARGEST ? ` (good is under ${ms(GOOD_LARGEST)})` : ""}`,
          ]
        : []),
      seen.loaded === undefined ? "still loading when the check ended" : `loaded after ${ms(seen.loaded)}`,
    ].join(", ") + ".",
  ]
  if (seen.waiting.length)
    lines.push(`Nothing shows before these are in: ${seen.waiting.map((w) => `${w.name} (${ms(w.ms)})`).join(", ")}.`)
  if (seen.shift >= GOOD_SHIFT)
    lines.push(
      `Content moves while the page shows: ${seen.shift.toFixed(2)} (good is under ${GOOD_SHIFT})${seen.moved.length ? `, mostly ${seen.moved.join(", ")}` : ""}.`,
    )
  if (seen.blocked >= GOOD_BLOCKED) lines.push(`Scripts block the page for ${ms(seen.blocked)} (good is under ${ms(GOOD_BLOCKED)}).`)
  lines.push(
    `${seen.requests} request${seen.requests === 1 ? "" : "s"}, ${kb(seen.bytes)}.${seen.big.length ? ` Largest: ${seen.big.map((b) => `${b.name} ${kb(b.bytes)}`).join(", ")}.` : ""}`,
  )
  const how = phone ? "slowed down like a mid-range phone on a slow connection" : "on this computer"
  return `Speed (loaded without cache, ${how}):\n${lines.map((l) => `- ${l}`).join("\n")}`
}

/** Loads the tab's page once with `load`, without its cache and in the phone view slowed down, and says how that went. */
export async function measure(send: Send, phone: boolean, load: () => Promise<unknown>): Promise<string> {
  const network = (n: Omit<typeof SLOW, "rate">) => send("Network.emulateNetworkConditions", { offline: false, ...n })
  try {
    await send("Network.setCacheDisabled", { cacheDisabled: true })
    if (phone) {
      const { rate, ...slow } = SLOW
      await send("Emulation.setCPUThrottlingRate", { rate })
      await network(slow)
    }
    await load()
    const out = (await send("Runtime.evaluate", { expression: MEASURE, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: Seen }
    }
    return out.result?.value ? speedText(out.result.value, phone) : "Speed: the page could not be measured."
  } finally {
    const undo = [send("Network.setCacheDisabled", { cacheDisabled: false })]
    if (phone)
      undo.push(
        send("Emulation.setCPUThrottlingRate", { rate: 1 }),
        network({ latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
      )
    await Promise.allSettled(undo) // a tab that closed meanwhile has nothing to undo
  }
}
