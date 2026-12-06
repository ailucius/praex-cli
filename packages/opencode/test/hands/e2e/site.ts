/** Two local origins for end-to-end tests. Later tasks add their pages to `pages`. */
export const pages: Record<string, string> = {
  "/": `<!doctype html><title>Praex Hands test site</title><h1>Test site</h1><p>Index page.</p>`,
}

export type Site = { a: URL; b: URL; stop(): void }

export function startSite(): Site {
  const serve = () =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const html = pages[new URL(req.url).pathname]
        return html === undefined
          ? new Response("not found", { status: 404 })
          : new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
      },
    })
  const a = serve()
  const b = serve()
  return {
    a: new URL(`http://127.0.0.1:${a.port}/`),
    b: new URL(`http://127.0.0.1:${b.port}/`),
    stop() {
      void a.stop(true)
      void b.stop(true)
    },
  }
}
