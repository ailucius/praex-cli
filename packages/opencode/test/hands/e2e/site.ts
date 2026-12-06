const paragraphs = Array.from({ length: 200 }, (_, i) => `<p>Paragraph ${i + 1} of a long page.</p>`).join("")
const buttonList = (n: number) => Array.from({ length: n }, (_, i) => `<button>Item ${i + 1}</button>`).join("")
const buttons = buttonList(20_000)
const bigButtons = buttonList(5_000)

/** Two local origins for end-to-end tests. Later tasks add their pages to `pages`. */
export const pages: Record<string, string> = {
  "/": `<!doctype html><title>Praex Hands test site</title><h1>Test site</h1><p>Index page.</p>`,
  "/long": `<!doctype html><title>Long page</title><h1>Long page</h1>${paragraphs}<button>Save and publish</button>`,
  "/huge": `<!doctype html><title>Huge page</title><h1>Huge page</h1>${buttons}`,
  "/big": `<!doctype html><title>Big page</title><h1>Big page</h1>${bigButtons}`,
  "/iframe": `<!doctype html><title>Iframe page</title><h1>Outer</h1><iframe src="/frame" title="Inner" width="400" height="200"></iframe>`,
  "/frame": `<!doctype html><title>Frame</title><p>Inside the frame.</p><button>Button inside frame</button>`,
  "/scrollpos": `<!doctype html><title>Scroll position</title><p id="pos">scrollY=0</p><div style="height:5000px">tall</div><script>
addEventListener("scroll", () => { document.getElementById("pos").textContent = "scrollY=" + Math.round(scrollY) })
</script>`,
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
