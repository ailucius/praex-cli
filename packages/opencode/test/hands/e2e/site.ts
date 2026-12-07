const paragraphs = Array.from({ length: 200 }, (_, i) => `<p>Paragraph ${i + 1} of a long page.</p>`).join("")
const buttonList = (n: number) => Array.from({ length: n }, (_, i) => `<button>Item ${i + 1}</button>`).join("")
const buttons = buttonList(20_000)
const bigButtons = buttonList(5_000)

type Origins = { a: URL; b: URL }

/** Two local origins for end-to-end tests. Later tasks add their pages to `pages`. A page may depend on the origins. */
export const pages: Record<string, string | ((origins: Origins) => string)> = {
  "/": `<!doctype html><title>Praex Hands test site</title><h1>Test site</h1><p>Index page.</p>`,
  "/long": `<!doctype html><title>Long page</title><h1>Long page</h1>${paragraphs}<button>Save and publish</button>`,
  "/huge": `<!doctype html><title>Huge page</title><h1>Huge page</h1>${buttons}`,
  "/big": `<!doctype html><title>Big page</title><h1>Big page</h1>${bigButtons}`,
  "/iframe": `<!doctype html><title>Iframe page</title><h1>Outer</h1><iframe src="/frame" title="Inner" width="400" height="200"></iframe>`,
  "/frame": `<!doctype html><title>Frame</title><p>Inside the frame.</p><button>Button inside frame</button>`,
  "/scrollpos": `<!doctype html><title>Scroll position</title><p id="pos">scrollY=0</p><div style="height:5000px">tall</div><script>
addEventListener("scroll", () => { document.getElementById("pos").textContent = "scrollY=" + Math.round(scrollY) })
</script>`,
  // Input pages write what they observe into #log, so a test reads it back with a follow-up read.
  "/trusted": `<!doctype html><title>Trusted input</title><p id="log">idle</p><button id="b">Press me</button><script>
document.getElementById("b").addEventListener("click", (e) => { document.getElementById("log").textContent = "isTrusted:" + e.isTrusted })
</script>`,
  "/fields": `<!doctype html><title>Fields</title><p id="log">idle</p>
<form onsubmit="document.getElementById('log').textContent = 'submitted:' + document.getElementById('name').value; return false">
<label>Full name <input id="name" type="text"></label>
<label>Notes <textarea id="notes"></textarea></label>
<label>Secret <input id="pw" type="password"></label>
<label>Code <input id="otp" type="text" autocomplete="one-time-code"></label>
<label>Card number <input id="card" type="text"></label>
<label>Favourite colour <input id="color" name="cardigan_color" type="text"></label>
<button type="submit">Place order</button>
</form>
<button id="plain" onclick="document.getElementById('log').textContent = 'plain'">Plain button</button>`,
  "/captcha": ({ b }) => `<!doctype html><title>Captcha</title><p id="log">idle</p>
<iframe title="Challenge" src="http://www.recaptcha.net:${b.port}/recaptcha/" style="position:absolute;left:20px;top:80px;width:300px;height:120px;border:0"></iframe>`,
  "/crossframe": ({ b }) => `<!doctype html><title>Cross frame</title>
<iframe title="Report" src="${b.origin}/frame" style="position:absolute;left:20px;top:80px;width:300px;height:120px;border:0"></iframe>`,
  // An input inside a document on the other origin; it echoes what happens to it into its own title.
  "/framefield": `<!doctype html><title>idle</title><input id="n" aria-label="Number" style="width:280px;height:100px"
onfocus="fetch('/echo?focused')" oninput="fetch('/echo?typed:' + encodeURIComponent(this.value))">`,
  "/crossfield": ({ b }) => `<!doctype html><title>Cross field</title>
<iframe title="Embedded form" role="button" src="${b.origin}/framefield" style="position:absolute;left:20px;top:80px;width:300px;height:120px;border:0"></iframe>`,
  // A benign page that sends its frame to the fake CAPTCHA host after it loads.
  "/hop": ({ b }) => `<!doctype html><title>Hop</title><script>location.replace("http://www.recaptcha.net:${b.port}/recaptcha/")</script>`,
  "/hopframe": ({ b }) => `<!doctype html><title>Hop frame</title>
<iframe title="Hopping" role="button" src="${b.origin}/hop" style="position:absolute;left:20px;top:80px;width:300px;height:120px;border:0"></iframe>`,
  // A benign wrapper whose own child frame is the fake CAPTCHA.
  "/wrap": ({ b }) => `<!doctype html><title>Wrap</title><iframe title="Inner" src="http://www.recaptcha.net:${b.port}/recaptcha/" style="width:280px;height:100px;border:0"></iframe>`,
  "/wrapframe": ({ b }) => `<!doctype html><title>Wrap frame</title>
<iframe title="Wrapper" role="button" src="${b.origin}/wrap" style="position:absolute;left:20px;top:80px;width:300px;height:120px;border:0"></iframe>`,
  // A benign page on b that sends its frame to origin a.
  "/hopa": ({ a }) => `<!doctype html><title>Hop to a</title><script>location.replace("${a.origin}/frame")</script>`,
  "/hopaframe": ({ b }) => `<!doctype html><title>Hop to a frame</title>
<iframe title="Moving" role="button" src="${b.origin}/hopa" style="position:absolute;left:20px;top:80px;width:300px;height:120px;border:0"></iframe>`,
  // The same input framed from a host that is out of process and not a CAPTCHA host (www.embed.test is mapped by the test).
  "/embedfield": ({ b }) => `<!doctype html><title>Embed field</title>
<iframe title="Embedded player" role="button" src="http://www.embed.test:${b.port}/framefield" style="position:absolute;left:20px;top:80px;width:300px;height:120px;border:0"></iframe>`,
  "/recaptcha/": `<!doctype html><title>Challenge frame</title><script>fetch('/echo?recaptcha-loaded')</script><button id="b" style="width:280px;height:100px" onclick="fetch('/echo?clicked')">I am not a robot</button>`,
  "/dialog": `<!doctype html><title>Dialog</title><p id="log">idle</p>
<button onclick="document.getElementById('log').textContent = confirm('Delete everything?') ? 'confirmed' : 'cancelled'">Delete</button>
<button onclick="alert('Saved'); document.getElementById('log').textContent = 'alerted'">Save</button>`,
  "/chooser": `<!doctype html><title>Chooser</title><p id="log">idle</p><input id="f" type="file" hidden>
<button onclick="document.getElementById('f').click()">Attach file</button>`,
  // Pages that send the tab (or a new window) to the other origin.
  "/link-b": ({ b }) => `<!doctype html><title>Link to b</title><a href="${b.origin}/">Open site b</a>`,
  "/js-redirect-b": ({ b }) => `<!doctype html><title>Script to b</title><button onclick="location.href='${b.origin}/'">Go to b</button>`,
  "/chain": `<!doctype html><title>Chain</title><a href="/chain-out">Start chain</a>`,
  "/chain-end": `<!doctype html><title>Chain end</title><p>Chain finished.</p>`,
  "/meta-refresh-b": ({ b }) => `<!doctype html><title>Refresh to b</title><meta http-equiv="refresh" content="1;url=${b.origin}/"><p>Waiting.</p>`,
  "/popup-b": ({ b }) => `<!doctype html><title>Popup to b</title><button onclick="window.open('${b.origin}/')">Open popup</button>`,
  "/delayed-b": ({ b }) => `<!doctype html><title>Later to b</title><button onclick="setTimeout(() => { location.href = '${b.origin}/' }, 1500)">Go later</button>`,
  // The window is opened after the click's user activation has expired, so the browser's popup blocker refuses it.
  "/popup-late-b": ({ b }) => `<!doctype html><title>Late popup</title><button onclick="setTimeout(() => window.open('${b.origin}/'), 6500)">Open popup later</button>`,
  "/popup-features-b": ({ b }) => `<!doctype html><title>Popup window to b</title><button onclick="window.open('${b.origin}/', '_blank', 'popup,width=300,height=200')">Open popup window</button>`,
  // A site with a service worker: once active, it answers navigations on its origin from its own cache.
  "/sw-register": `<!doctype html><title>Register worker</title><script>
navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => fetch("/echo?sw-ready"))
</script>`,
  "/sw-home": `<!doctype html><title>From the worker</title><p>Cached page.</p>`,
  "/gotoslow": `<!doctype html><title>Go slow</title><button onclick="location.href='/slow'">Open report</button>`,
  // Add puts a new button before Target; Remove takes Gone out, and the same buttons follow it.
  "/refs": `<!doctype html><title>Refs</title><p id="log">idle</p><script>const log = (t) => (document.getElementById("log").textContent = t)</script>
<div id="list"><button id="target" onclick="log('target')">Target</button></div>
<button onclick="const b = document.createElement('button'); b.textContent = 'New'; b.onclick = () => log('new'); document.getElementById('list').prepend(b)">Add</button>
<button onclick="document.getElementById('gone').remove()">Remove</button>
<button id="gone" onclick="log('gone')">Gone</button>
<button onclick="log('other 1')">Other</button><button onclick="log('other 2')">Other</button><button onclick="log('other 3')">Other</button>`,
  // Next sits under a transparent layer that has its own click handler. Hover shows a layer over itself when the mouse arrives.
  "/covered": `<!doctype html><title>Covered</title><p id="log">idle</p><script>const log = (t) => (document.getElementById("log").textContent = t)</script>
<button style="position:absolute;left:20px;top:80px;width:200px;height:60px" onclick="log('next clicked')">Next</button>
<div style="position:absolute;left:0;top:60px;width:300px;height:120px" onclick="log('buy clicked')"></div>
<button style="position:absolute;left:20px;top:220px;width:200px;height:60px" onmouseover="document.getElementById('pop').style.display = 'block'" onclick="log('hover clicked')">Hover</button>
<div id="pop" style="display:none;position:absolute;left:0;top:200px;width:300px;height:120px" onclick="log('pop clicked')"></div>
<button style="position:absolute;left:20px;top:1600px;width:200px;height:60px" onclick="log('free clicked')"><span>Free</span></button>
<div style="height:2400px"></div>`,
  // Sends itself to site b a few seconds after it loads: long enough to hand the tab over or cut the bridge first.
  "/refresh-b-slow": ({ b }) => `<!doctype html><title>Refresh to b later</title><meta http-equiv="refresh" content="4;url=${b.origin}/"><p>Waiting.</p>`,
  "/slow": `<!doctype html><title>Slow</title><p>Finally here.</p>`,
  // Answers after about a second, so a request can arrive while the tab is still on its way here.
  "/late": `<!doctype html><title>Late</title><p>Late page text.</p>`,
  // Reports every press, click and key it gets through /echo, with its own port, so a test knows which site got input.
  "/record": `<!doctype html><title>Record</title><p>Record page text.</p>
<input id="field" aria-label="Notes" style="position:absolute;left:0;top:60px;width:400px;height:200px">
<script>
const say = (what) => fetch("/echo?" + what + ":" + location.port)
addEventListener("mousedown", () => say("record-mousedown"), true)
addEventListener("click", () => say("record-click"), true)
addEventListener("keydown", () => say("record-keydown"), true)
document.getElementById("field").focus()
</script>`,
  // A page whose button sends the tab one step back in its history.
  "/back": `<!doctype html><title>Back</title><p>Back page text.</p><button onclick="history.back()">Go back</button>`,
  // Says through /echo when it comes back out of the back-forward cache, so a test knows which kind of return it got.
  "/cached": `<!doctype html><title>Cached</title><p>Cached page text.</p><script>
addEventListener("pageshow", (e) => { if (e.persisted) fetch("/echo?restored:" + location.port) })
</script>`,
  // The /record page in a frame from another site, out of process (www.embed.test is mapped by the test).
  "/framemove": ({ b }) => `<!doctype html><title>Frame move</title>
<iframe id="f" title="Moving frame" src="http://www.embed.test:${b.port}/record" style="position:absolute;left:20px;top:80px;width:300px;height:200px;border:0"></iframe>`,
  // A frame page that sends itself elsewhere when told "go:<address>" by message: its src in the page stays the same.
  "/selfmove": `<!doctype html><title>Self move</title><p>Self move frame.</p>
<script>addEventListener("message", (e) => { if (typeof e.data === "string" && e.data.startsWith("go:")) location.href = e.data.slice(3) })</script>`,
  // /selfmove framed from another site (www.embed.test, out of process) and from the page's own origin (in process).
  "/framego": ({ b }) => `<!doctype html><title>Frame go</title>
<iframe id="f" title="Going frame" src="http://www.embed.test:${b.port}/selfmove" style="position:absolute;left:20px;top:80px;width:300px;height:200px;border:0"></iframe>`,
  // A frame page that opens an alert when told to by message, and a page that embeds it from www.gee.test.
  "/alerter": `<!doctype html><title>Alerter</title><p>Widget.</p>
<script>addEventListener("message", (e) => { if (e.data === "alert") alert("Secret from gee") })</script>`,
  "/framealert": ({ b }) => `<!doctype html><title>Frame alert</title>
<button onclick="document.getElementById('f').contentWindow.postMessage('alert', '*')">Ask the widget</button>
<iframe id="f" title="Widget" src="http://www.gee.test:${b.port}/alerter" style="width:300px;height:100px;border:0"></iframe>`,
  // The /record page from another site, held by an object element instead of an iframe.
  "/objectframe": ({ b }) => `<!doctype html><title>Object frame</title>
<object id="f" type="text/html" data="http://www.embed.test:${b.port}/record" style="position:absolute;left:20px;top:80px;width:300px;height:200px;border:0"></object>`,
  "/framegosame": `<!doctype html><title>Frame go same</title>
<iframe id="f" title="Going frame" src="/selfmove" style="position:absolute;left:20px;top:80px;width:300px;height:200px;border:0"></iframe>`,
}

/** Server redirects: a to b to a. Both servers answer every path, so the chain starts on whichever origin the page came from. */
const redirects: Record<string, (o: Origins) => string> = {
  "/chain-out": ({ b }) => `${b.origin}/chain-mid`,
  "/chain-mid": ({ a }) => `${a.origin}/chain-end`,
  "/to-b": ({ b }) => `${b.origin}/`,
}

/** Requests the test site answered, as origin and path, in order. */
export const hits: string[] = []

/** What pages in the test site reported through /echo, in order. Frames on another origin use it to say what they saw. */
export const echoes: string[] = []

/** Paths that answer only after a delay, in ms. */
const delays: Record<string, number> = { "/slow": 8000, "/late": 1000 }

export type Site = { a: URL; b: URL; stop(): void }

export function startSite(): Site {
  const origins = (): Origins => ({ a: new URL(`http://127.0.0.1:${a.port}/`), b: new URL(`http://127.0.0.1:${b.port}/`) })
  const serve = (): ReturnType<typeof Bun.serve> =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url)
        const path = url.pathname
        hits.push(`${url.origin}${path}`)
        if (path === "/sw.js")
          return new Response(
            `self.addEventListener("install", (e) => { self.skipWaiting(); e.waitUntil(caches.open("v").then((c) => c.add("/sw-home"))) })
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()))
self.addEventListener("fetch", (e) => { if (e.request.mode === "navigate") e.respondWith(caches.match("/sw-home").then((r) => r || fetch(e.request))) })`,
            { headers: { "content-type": "text/javascript", "service-worker-allowed": "/" } },
          )
        if (path === "/echo") {
          echoes.push(decodeURIComponent(url.search.slice(1)))
          return new Response("ok")
        }
        const redirect = redirects[path]
        if (redirect) return new Response(null, { status: 302, headers: { location: redirect(origins()) } })
        const page = pages[path]
        if (page === undefined) return new Response("not found", { status: 404 })
        if (delays[path]) await Bun.sleep(delays[path])
        const html: string = typeof page === "function" ? page(origins()) : page
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
      },
    })
  const a: ReturnType<typeof Bun.serve> = serve()
  const b: ReturnType<typeof Bun.serve> = serve()
  return {
    a: new URL(`http://127.0.0.1:${a.port}/`),
    b: new URL(`http://127.0.0.1:${b.port}/`),
    stop() {
      void a.stop(true)
      void b.stop(true)
    },
  }
}
