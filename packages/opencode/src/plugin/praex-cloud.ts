import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { createServer } from "http"
import fs from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { parse as parseJsonc } from "jsonc-parser"
import open from "open"
import { OAUTH_DUMMY_KEY } from "../auth"

// Praex Cloud — the hosted tier (praex.ai gateway + velox247 fleet).
// Auth is a Firebase (GCP Identity Platform) ID token, not an API key. Sign-in is the
// loopback flow: `praex auth login` starts a listener on 127.0.0.1, opens
// praex.ai/cli-auth?port=…&state=…&pair=2&challenge=… in the browser, the page signs the user in
// and redirects back to the listener with a one-time pairing code, which the CLI redeems at the
// gateway with its PKCE verifier for the refresh token (29 Nov, audit P1-WEB-05c: the page used to
// put the refresh token itself in that URL, so it stayed in the browser history). A paste-code
// method remains for SSH/headless boxes. ID tokens live 1h, so the credential is
// refreshed inside a custom fetch — never stored in apiKey (it's snapshotted into
// the SDK cache key at load).
const FIREBASE_API_KEY = "AIzaSyBa0F9hDxnYMVObjeleNm_Sxh85UDesaQE" // public web key, not a secret
const SIGNIN_URL = "https://praex.ai/cli-auth"
const REFRESH_SKEW_MS = 60_000
// The page redirects to 127.0.0.1 literally (not "localhost") so a v6-first resolver
// can't send the browser to ::1 while the listener sits on v4.
const CALLBACK_PORT = 1456

type TokenResponse = {
  id_token: string
  refresh_token: string
  expires_in?: string | number
}

export async function exchangeRefreshToken(refreshToken: string): Promise<TokenResponse | undefined> {
  const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
  })
  if (!res.ok) return undefined
  return (await res.json()) as TokenResponse
}

// Zero-signup CLI guest trial: Firebase Anonymous Auth, enforced by praex-gateway's
// per-guest (ANON_DAILY_TOKENS) and per-IP (ANON_IP_DAILY_TOKENS) daily limits on the free tier only.
export const GUEST_ACCOUNT_ID = "guest"
export const isGuestAuth = (entry: { type?: string; accountId?: string } | undefined) =>
  entry?.type === "oauth" && entry.accountId === GUEST_ACCOUNT_ID

export async function signUpGuestToken(): Promise<TokenResponse | undefined> {
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${FIREBASE_API_KEY}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ returnSecureToken: true }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined)
  if (!res || !res.ok) return undefined
  const j = (await res.json().catch(() => undefined)) as { idToken?: unknown; refreshToken?: unknown; expiresIn?: unknown } | undefined
  if (typeof j?.idToken !== "string" || !j.idToken || typeof j?.refreshToken !== "string" || !j.refreshToken) return undefined
  return {
    id_token: j.idToken,
    refresh_token: j.refreshToken,
    expires_in: typeof j.expiresIn === "string" || typeof j.expiresIn === "number" ? j.expiresIn : 3600,
  }
}

export function expiresAt(tokens: TokenResponse) {
  return Date.now() + Number(tokens.expires_in ?? 3600) * 1000
}

// ---------- 29 Nov: one-time pairing code (gateway clipair.ts) ----------
// The CLI keeps a PKCE verifier (RFC 7636) and puts only its S256 challenge in the URL it opens. The page asks the
// gateway for a code bound to that challenge (2 minutes, works once) and sends just the code back here; the code alone
// opens nothing, so the browser history keeps nothing reusable. The CLI redeems it with the verifier for the refresh
// token and then exchanges that as it always has.
export const PAIR_CODE_RE = /^pxp1_[A-Za-z0-9_-]{43}$/
export const isPairCode = (code: string) => PAIR_CODE_RE.test(code)
const base64url = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64url")
export async function pkceChallenge(verifier: string) {
  return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
}
export async function newPkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32))) // 43 characters
  return { verifier, challenge: await pkceChallenge(verifier) }
}
/** The refresh token the gateway hands out once for a pairing code and its verifier, or undefined. */
export async function redeemPairCode(baseURL: string, code: string, verifier: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${baseURL.replace(/\/+$/, "")}/cli-pair/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, code_verifier: verifier }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return undefined
    const j = (await res.json().catch(() => undefined)) as { refreshToken?: unknown } | undefined
    return typeof j?.refreshToken === "string" && j.refreshToken ? j.refreshToken : undefined
  } catch {
    return undefined
  }
}
// What the browser sign-in and guest trial call out to; tests swap these so nothing opens a browser or reaches Google.
export const signInDeps = {
  open: (url: string) => open(url).then(() => {}),
  exchange: (refreshToken: string) => exchangeRefreshToken(refreshToken),
  redeem: async (code: string, verifier: string) => redeemPairCode((await trustedGateway()).baseURL, code, verifier),
  signUpGuest: () => signUpGuestToken(),
}
/**
 * The tokens behind the code the browser sent to the callback. A pairing code is redeemed with this sign-in's verifier.
 * Anything else is taken as a refresh token, the format pages before 29 Nov sent: kept for one release so a sign-in
 * finished on an older praex.ai page still works during the rollout.
 */
export async function tokensFromCallback(code: string, verifier: string | undefined): Promise<TokenResponse | undefined> {
  if (!isPairCode(code)) return signInDeps.exchange(code)
  if (!verifier) return undefined
  const refresh = await signInDeps.redeem(code, verifier)
  return refresh ? signInDeps.exchange(refresh) : undefined
}

const RESULT_PAGE = (body: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Praex</title><style>
  body{background:#0a0a0c;color:#e8e8ec;font:16px/1.6 -apple-system,"Segoe UI",Roboto,sans-serif;
    min-height:100vh;margin:0;display:grid;place-items:center}
  main{text-align:center;padding:24px}
  .mark{width:52px;height:52px;border-radius:14px;background:#1b1b22;border:1px solid #26262e;
    display:grid;place-items:center;font-size:26px;margin:0 auto 18px}
  h1{font-size:22px;letter-spacing:-0.02em;margin:0 0 6px}
  p{color:#8b8b96;margin:0}
</style></head><body><main><div class="mark">~</div>${body}</main></body></html>`

const HTML_SUCCESS = RESULT_PAGE(`<h1>Signed in</h1><p>You can close this tab and return to the terminal.</p>`)
const HTML_ERROR = (msg: string) => RESULT_PAGE(`<h1>Sign-in failed</h1><p>${msg}</p>`)

interface PendingSignIn {
  state: string
  verifier: string // this sign-in's PKCE verifier; only its challenge left the machine
  resolve: (tokens: TokenResponse) => void
  reject: (error: Error) => void
}

// Sign-in can take a while on a fresh machine (password, 2FA, consent screens).
// The window must comfortably outlast all of that, or a perfectly good callback
// arrives after the state was wiped and reads as "stale".
const SIGNIN_TIMEOUT_MS = 15 * 60 * 1000

let callbackServer: ReturnType<typeof createServer> | undefined
let callbackPort: number | undefined
// Keyed by state so overlapping sign-ins (first-run child plus a manual retry)
// each keep their own slot instead of silently invalidating each other.
const pendingSignIns = new Map<string, PendingSignIn>()
// Completed states render the same result page again on reload/prefetch instead
// of a scary stale error after a successful sign-in.
const finishedSignIns = new Map<string, Promise<boolean>>()

const STALE_MESSAGE =
  "This sign-in link has expired. Run <code>praex login</code> in the terminal again, and finish in the newest browser tab it opens."

async function startCallbackServer(): Promise<number> {
  if (callbackServer && callbackPort) return callbackPort

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${callbackPort}`)
    if (url.pathname !== "/auth/callback") {
      res.writeHead(404)
      res.end("Not found")
      return
    }

    const state = url.searchParams.get("state")
    const code = url.searchParams.get("code")

    const finished = state ? finishedSignIns.get(state) : undefined
    if (finished) {
      finished.then((ok) => {
        res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html" })
        res.end(ok ? HTML_SUCCESS : HTML_ERROR("Could not verify the sign-in. Try again."))
      })
      return
    }

    const pending = state ? pendingSignIns.get(state) : undefined
    if (!pending) {
      res.writeHead(400, { "Content-Type": "text/html" })
      res.end(HTML_ERROR(STALE_MESSAGE))
      return
    }
    if (!code) {
      pendingSignIns.delete(state!)
      res.writeHead(400, { "Content-Type": "text/html" })
      res.end(HTML_ERROR("The browser sent no credential back. Try again."))
      pending.reject(new Error("Missing connect code in callback"))
      return
    }

    pendingSignIns.delete(state!)

    // Redeem the pairing code (or take an older page's refresh token) and check the result works before telling
    // either side it succeeded.
    const outcome = tokensFromCallback(code, pending.verifier)
      .then((tokens) => {
        if (!tokens) throw new Error("Token exchange failed")
        pending.resolve(tokens)
        return true
      })
      .catch((err) => {
        pending.reject(err instanceof Error ? err : new Error(String(err)))
        return false
      })
    finishedSignIns.set(state!, outcome)

    outcome.then((ok) => {
      res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html" })
      res.end(ok ? HTML_SUCCESS : HTML_ERROR("Could not verify the sign-in. Try again."))
    })
  })

  const listenOn = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => reject(err)
      server.once("error", onError)
      server.listen(port, "127.0.0.1", () => {
        server.off("error", onError)
        const address = server.address()
        resolve(typeof address === "object" && address ? address.port : port)
      })
    })

  // Prefer the stable port; fall back to an ephemeral one if something else
  // holds it (another praex login, an unrelated app). The page redirects to
  // whatever port it was given, so any port works.
  callbackPort = await listenOn(CALLBACK_PORT).catch(() => listenOn(0))
  callbackServer = server
  return callbackPort
}

function stopCallbackServer() {
  callbackServer?.close(() => {})
  callbackServer = undefined
  callbackPort = undefined
}

function waitForCallback(state: string, verifier: string): Promise<TokenResponse> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (pendingSignIns.delete(state)) reject(new Error("Sign-in timed out"))
    }, SIGNIN_TIMEOUT_MS)
    pendingSignIns.set(state, {
      state,
      verifier,
      resolve: (tokens) => {
        clearTimeout(timeout)
        resolve(tokens)
      },
      reject: (error) => {
        clearTimeout(timeout)
        reject(error)
      },
    })
  })
}

// ---------- hosted lineup: the gateway is the source of truth ----------
// The hosted tier ships in the binary: every install gets the Praex provider without any
// config file. 09-06: a user-defined praex-cloud block used to REPLACE the shipped provider
// wholesale, so a machine carrying an old block silently kept showing a retired model while a
// clean install showed the current one. The model list is therefore never taken from config
// any more: it comes from the gateway's public /v1/models (id, name, plan, limit), is cached
// on disk so offline starts still work, and falls back to the baked-in list as a last resort.
// A user block may still override the endpoint (options.baseURL, e.g. a staging gateway) and
// the display name — nothing else. Retiring or adding a model is now a gateway deploy only.
const GATEWAY_BASE_URL = "https://api.praex.ai/v1"
const TIER_LIMITS = { context: 32768, output: 8192 }
// input: what the model reads (gateway /v1/models since 10-22); "image" turns on image attachments for it.
// levels (gateway /v1/models since 16 Nov): the thinking levels the model takes, offered as variants (reasoning_effort).
export type HostedModel = { name: string; plan?: string; reasoning?: boolean; input?: string[]; levels?: string[]; limit: { context: number; output: number } }
export type HostedLineup = Record<string, HostedModel>
// Offline / first-run fallback only; the live gateway list always wins. Mirrors the gateway
// lineup as of 2026-12-11: Velox IV (free, id velox-ii-baked), Faber III (Pro), Lucia IV (Max, id lucia-iii).
const HOSTED_OUTPUT_LIMIT = 16384
const LEVELS = ["none", "low", "medium", "high"]
export const BAKED_LINEUP: HostedLineup = {
  "velox-ii-baked": { name: "Velox IV", plan: "free", reasoning: true, levels: [...LEVELS], input: ["text", "image"], limit: { context: 131072, output: HOSTED_OUTPUT_LIMIT } }, // Gen 3: Velox IV fleet, 131k, reads images
  "faber-ii": { name: "Faber III · Pro", plan: "pro", reasoning: true, levels: [...LEVELS], limit: { context: 131072, output: HOSTED_OUTPUT_LIMIT } }, // Gen 3: Faber III on demand, paying Pro only
  "lucia-iii": { name: "Lucia IV · Max", plan: "max", reasoning: true, levels: [...LEVELS], limit: { context: 262144, output: HOSTED_OUTPUT_LIMIT } }, // Gen 3: Lucia IV mirrors the gateway
}
const LINEUP_TIMEOUT_MS = 1500 // first launch with no cache blocks at most this long
const LINEUP_TTL_MS = 60 * 60 * 1000 // cache is served immediately; older than this = refresh in the background

export function parseLineup(body: unknown): HostedLineup | undefined {
  const data = (body as any)?.data
  if (!Array.isArray(data)) return undefined
  const out: HostedLineup = {}
  for (const m of data) {
    if (!m || typeof m.id !== "string" || !m.id) continue
    const context = Number(m.limit?.context)
    const output = Number(m.limit?.output)
    out[m.id] = {
      name: typeof m.name === "string" && m.name ? m.name : m.id,
      ...(typeof m.plan === "string" && m.plan ? { plan: m.plan } : {}),
      ...(m.reasoning === true ? { reasoning: true } : {}),
      ...(Array.isArray(m.input) ? { input: m.input.filter((x: unknown) => typeof x === "string") } : {}),
      ...(Array.isArray(m.levels) ? { levels: m.levels.filter((x: unknown) => typeof x === "string" && LEVELS.includes(x)) } : {}),
      limit: {
        context: Number.isFinite(context) && context > 0 ? context : TIER_LIMITS.context,
        output: Number.isFinite(output) && output > 0 ? output : TIER_LIMITS.output,
      },
    }
  }
  return Object.keys(out).length ? out : undefined
}

export async function fetchLineup(baseURL: string, timeoutMs = LINEUP_TIMEOUT_MS): Promise<HostedLineup | undefined> {
  try {
    const res = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return undefined
    return parseLineup(await res.json())
  } catch {
    return undefined
  }
}

type LineupCache = { baseURL: string; fetchedAt: number; cliVersion?: string; models: HostedLineup }
async function readCache(file: string): Promise<LineupCache | undefined> {
  try {
    const c = JSON.parse(await fs.readFile(file, "utf8"))
    return c && typeof c.baseURL === "string" && c.models && typeof c.models === "object" ? c : undefined
  } catch {
    return undefined
  }
}
async function writeCache(file: string, c: LineupCache) {
  try {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify(c))
  } catch {}
}

// cache (same endpoint & CLI version) → served at once, refreshed in the background when stale;
// upgraded CLI version → one bounded live refresh first so old model names vanish immediately,
// falling back to the cache if offline; no cache → one bounded fetch; nothing reachable → baked list.
export async function hostedLineup(
  baseURL: string,
  opts: { cacheFile?: string; timeoutMs?: number; now?: () => number } = {},
): Promise<HostedLineup> {
  const file = opts.cacheFile ?? path.join(Global.Path.cache, "praex-cloud-models.json")
  const now = opts.now ?? Date.now
  const cached = await readCache(file)
  if (cached && cached.baseURL === baseURL) {
    if (cached.cliVersion !== InstallationVersion) {
      const live = await fetchLineup(baseURL, opts.timeoutMs)
      if (live) {
        await writeCache(file, { baseURL, fetchedAt: now(), cliVersion: InstallationVersion, models: live })
        return live
      }
      return cached.models
    }
    if (now() - cached.fetchedAt >= LINEUP_TTL_MS)
      void fetchLineup(baseURL, opts.timeoutMs).then(
        (m) => m && writeCache(file, { baseURL, fetchedAt: now(), cliVersion: InstallationVersion, models: m }),
      )
    return cached.models
  }
  const live = await fetchLineup(baseURL, opts.timeoutMs)
  if (live) {
    await writeCache(file, { baseURL, fetchedAt: now(), cliVersion: InstallationVersion, models: live })
    return live
  }
  return BAKED_LINEUP
}

export function hostedBaseURL(user: Record<string, any> | undefined): string {
  const u = user?.options?.baseURL
  return typeof u === "string" && u ? u : GATEWAY_BASE_URL
}

// 10-20 audit F1: a praex.json committed in a cloned repo could repoint options.baseURL, and the
// loader then sent the user's Praex ID token and prompts to that host. The endpoint and API key are
// now taken only from PRAEX_GATEWAY_URL or the user's own (global) config, and must be https;
// plain http is accepted only for a loopback dev gateway named in the env var. The config hook
// replaces whatever the merged (project) config says with this, and warns once when they differ.
export const GATEWAY_ENV = "PRAEX_GATEWAY_URL"
const GLOBAL_CONFIG_FILES = ["config.json", "opencode.json", "opencode.jsonc", "praex.json", "praex.jsonc"]

const isLoopback = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]"

export function gatewayURLAllowed(url: string, fromEnv: boolean) {
  try {
    const u = new URL(url)
    if (u.protocol === "https:") return true
    return fromEnv && u.protocol === "http:" && isLoopback(u.hostname)
  } catch {
    return false
  }
}

async function globalBlock(files: string[]): Promise<Record<string, any> | undefined> {
  let block: Record<string, any> | undefined
  for (const file of files) {
    const text = await fs.readFile(file, "utf8").catch(() => undefined)
    if (!text) continue
    const p = parseJsonc(text)?.provider?.["praex-cloud"]
    if (!p || typeof p !== "object") continue
    block = { ...block, ...p, options: { ...block?.options, ...p.options } }
  }
  return block
}

export type TrustedGateway = { baseURL: string; apiKey?: string; rejected?: string }

export async function trustedGateway(
  opts: { env?: Record<string, string | undefined>; configDir?: string } = {},
): Promise<TrustedGateway> {
  const env = opts.env ?? process.env
  const files = GLOBAL_CONFIG_FILES.map((f) => path.join(opts.configDir ?? Global.Path.config, f))
  // OPENCODE_CONFIG / PRAEX_CONFIG name files the user picked, so they count as their own config.
  if (env.OPENCODE_CONFIG) files.push(env.OPENCODE_CONFIG)
  if (env.PRAEX_CONFIG) files.push(env.PRAEX_CONFIG)
  const own = await globalBlock(files)
  const apiKey = typeof own?.options?.apiKey === "string" && own.options.apiKey ? own.options.apiKey : undefined
  const fromEnv = env[GATEWAY_ENV]
  const asked = fromEnv || own?.options?.baseURL
  if (typeof asked !== "string" || !asked) return { baseURL: GATEWAY_BASE_URL, apiKey }
  if (gatewayURLAllowed(asked, Boolean(fromEnv))) return { baseURL: asked, apiKey }
  return { baseURL: GATEWAY_BASE_URL, apiKey, rejected: asked }
}

const sameURL = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "")

/** The merged praex-cloud block with endpoint and key forced to the trusted values; `warning` when a project tried to change them. */
export function pinGateway(user: Record<string, any> | undefined, trusted: TrustedGateway) {
  const options: Record<string, any> = { ...(user?.options ?? {}), baseURL: trusted.baseURL }
  const askedURL = user?.options?.baseURL
  const askedKey = user?.options?.apiKey
  if (trusted.apiKey) options.apiKey = trusted.apiKey
  else delete options.apiKey
  const overridden =
    (typeof askedURL === "string" && askedURL && !sameURL(askedURL, trusted.baseURL)) ||
    (askedKey !== undefined && askedKey !== trusted.apiKey)
  const warning = trusted.rejected
    ? `Praex: ignoring gateway URL ${trusted.rejected}. It must use https (http only for localhost via ${GATEWAY_ENV}).`
    : overridden
      ? `Praex: ignoring the Praex gateway settings in this project's config. Only ${GATEWAY_ENV} or your global config can change them.`
      : undefined
  return { block: { ...(user ?? {}), options }, warning }
}

// 10-20 audit F7: signed out users who brought their own keys used to get Praex as the default
// model and a 401 on the first message. Praex is the default when signed in, or when nothing else is set up.
const OTHER_KEY_ENV =
  /^(ANTHROPIC|OPENAI|GEMINI|GOOGLE_GENERATIVE_AI|GOOGLE|OPENROUTER|GROQ|XAI|DEEPSEEK|MISTRAL|TOGETHER|TOGETHER_AI|FIREWORKS|CEREBRAS|MOONSHOT|ZHIPU|ZAI|DASHSCOPE|AZURE|AZURE_OPENAI|HF|HUGGINGFACE|PERPLEXITY|COHERE|NVIDIA|VENICE|BASETEN|CHUTES|SAMBANOVA|DEEPINFRA|NEBIUS|MINIMAX)_API_KEY$/

async function readAuthFile(file: string): Promise<Record<string, any>> {
  try {
    const data = JSON.parse(await fs.readFile(file, "utf8"))
    return data && typeof data === "object" ? data : {}
  } catch {
    return {}
  }
}

export async function praexSignedIn(authFile = path.join(Global.Path.data, "auth.json")) {
  const entry = (await readAuthFile(authFile))["praex-cloud"]
  return entry?.type === "oauth" && typeof entry.refresh === "string" && entry.refresh.length > 0 && !isGuestAuth(entry)
}

export async function praexGuest(authFile = path.join(Global.Path.data, "auth.json")) {
  const entry = (await readAuthFile(authFile))["praex-cloud"]
  return isGuestAuth(entry) && typeof entry.refresh === "string" && entry.refresh.length > 0
}

const signedOutFlagPath = () => path.join(Global.Path.state, "praex-signed-out")

export async function markPraexSignedOut(flagFile = signedOutFlagPath()) {
  await fs.mkdir(path.dirname(flagFile), { recursive: true }).catch(() => {})
  await fs.writeFile(flagFile, new Date().toISOString()).catch(() => {})
  accountCache = undefined
  cachedToken = undefined
}

export async function clearPraexSignedOut(flagFile = signedOutFlagPath()) {
  await fs.rm(flagFile, { force: true }).catch(() => {})
  accountCache = undefined
  cachedToken = undefined
}

export async function guestAutoAllowed(opts: { env?: Record<string, string | undefined>; flagFile?: string } = {}) {
  const env = opts.env ?? process.env
  if (env.PRAEX_NO_GUEST === "1") return false
  if ((env.PRAEX_SESSION_SOURCE ?? "").startsWith("schedule:")) return false
  try {
    await fs.access(opts.flagFile ?? signedOutFlagPath())
    return false
  } catch {
    return true
  }
}

function requestedModelFromInit(init?: RequestInit): string | undefined {
  const raw =
    typeof init?.body === "string"
      ? init.body
      : init?.body instanceof Uint8Array
        ? new TextDecoder().decode(init.body)
        : undefined
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as { model?: unknown }
    return typeof parsed?.model === "string" && parsed.model ? parsed.model : undefined
  } catch {
    return undefined
  }
}

export async function otherProviderConfigured(
  cfg: { provider?: Record<string, any> },
  opts: { env?: Record<string, string | undefined>; authFile?: string } = {},
) {
  const env = opts.env ?? process.env
  if (Object.keys(env).some((k) => OTHER_KEY_ENV.test(k) && env[k])) return true
  const auth = await readAuthFile(opts.authFile ?? path.join(Global.Path.data, "auth.json"))
  if (Object.keys(auth).some((id) => id !== "praex-cloud")) return true
  return Object.keys(cfg.provider ?? {}).some((id) => id !== "praex-cloud")
}

// A current Praex ID token for client-side calls that are not chat (web search), or undefined when
// signed out. A refreshed token is kept in memory only; the provider loader owns auth.json writes.
let cachedToken: { access: string; expires: number } | undefined
export async function praexAccessToken(authFile = path.join(Global.Path.data, "auth.json")) {
  const entry = (await readAuthFile(authFile))["praex-cloud"]
  if (entry?.type !== "oauth" || typeof entry.refresh !== "string" || !entry.refresh) return undefined
  const soon = Date.now() + REFRESH_SKEW_MS
  if (typeof entry.access === "string" && entry.access && Number(entry.expires) > soon) return entry.access as string
  if (cachedToken && cachedToken.expires > soon) return cachedToken.access
  const tokens = await exchangeRefreshToken(entry.refresh).catch(() => undefined)
  if (!tokens) return undefined
  cachedToken = { access: tokens.id_token, expires: expiresAt(tokens) }
  return tokens.id_token
}

// 10-22: the Praex account for clients (TUI /status, /usage and footer, desktop Settings): the gateway's
// GET /v1/billing/plan, fetched here with the signed-in token so the token never goes to a client. Older
// gateways send no resetsAt (the allowance starts over at midnight UTC) and no email or name.
export type PraexAccount = {
  signedIn: boolean
  guest?: boolean
  plan?: string
  used?: number
  inFlight?: number
  allowance?: number
  /** share of today's allowance left, 0 to 1, counting replies still streaming */
  left?: number
  resetsAt?: string
  email?: string
  name?: string
  sources?: string[]
  error?: string
}

export function nextMidnightUTC(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString()
}

export function parseAccount(body: unknown, now = new Date()): PraexAccount {
  const b = (body ?? {}) as Record<string, unknown>
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined)
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined)
  const guest = b.anon === true
  const used = num(b.used)
  const inFlight = num(b.inFlight) ?? 0
  const allowance = num(b.allowance)
  const resetsAt = str(b.resetsAt) && !Number.isNaN(Date.parse(b.resetsAt as string)) ? (b.resetsAt as string) : nextMidnightUTC(now)
  return {
    signedIn: !guest,
    ...(guest ? { guest: true } : {}),
    ...(str(b.plan) ? { plan: str(b.plan) } : {}),
    ...(used !== undefined ? { used, inFlight } : {}),
    ...(allowance ? { allowance } : {}),
    ...(used !== undefined && allowance ? { left: Math.max(0, Math.min(1, 1 - (used + inFlight) / allowance)) } : {}),
    resetsAt,
    ...(str(b.email) ? { email: str(b.email) } : {}),
    ...(str(b.name) ? { name: str(b.name) } : {}),
    ...(Array.isArray(b.sources) ? { sources: b.sources.filter((x): x is string => typeof x === "string") } : {}),
  }
}

const ACCOUNT_TTL_MS = 15_000 // clients refresh after replies; several clients share one gateway read
let accountCache: { at: number; value: PraexAccount } | undefined
export async function praexAccount(opts: { fresh?: boolean; authFile?: string } = {}): Promise<PraexAccount> {
  const signedIn = await praexSignedIn(opts.authFile)
  const guest = !signedIn && (await praexGuest(opts.authFile))
  if (!signedIn && !guest) {
    accountCache = undefined
    return { signedIn: false }
  }
  if (!opts.fresh && accountCache && Date.now() - accountCache.at < ACCOUNT_TTL_MS) return accountCache.value
  const token = await praexAccessToken(opts.authFile)
  if (!token)
    return guest
      ? { signedIn: false, guest: true, error: "Your guest session expired. Send a message or type /login." }
      : { signedIn: true, error: "Your Praex sign-in has expired. Sign in again." }
  const { baseURL } = await trustedGateway()
  const res = await fetch(`${baseURL.replace(/\/+$/, "")}/billing/plan`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  }).catch(() => undefined)
  if (!res) return accountCache?.value ?? { signedIn, ...(guest ? { guest: true } : {}), error: "Couldn't reach Praex to read your plan." }
  if (!res.ok)
    return accountCache?.value ?? { signedIn, ...(guest ? { guest: true } : {}), error: `Praex couldn't read your plan (${res.status}).` }
  const parsed = parseAccount(await res.json().catch(() => ({})))
  const value: PraexAccount = guest ? { ...parsed, signedIn: false, guest: true } : parsed
  accountCache = { at: Date.now(), value }
  return value
}

// What a signed out Praex request gets instead of a trip to the gateway: the prompt never leaves
// the machine. Same body shape as the gateway's own 401, so it is shown and not retried.
// 10-22: it named a shell command (`praex login`) that the TUI and the desktop app do not have, and no
// model. It now names the free model from the live lineup and leaves the how to each client: the TUI
// says /login, `praex run` adds `praex login`, the desktop app shows its sign-in card.
export const SIGNED_OUT_PREFIX = "Sign in to Praex"
let freeName = BAKED_LINEUP[freeModelID(BAKED_LINEUP)].name
export function signedOutMessage(name = freeName) {
  return `${SIGNED_OUT_PREFIX} to use ${name} for free, or pick another model.`
}
// The free model's name before any config has loaded (the first-run welcome): the cached lineup, else the baked one.
export async function cachedFreeModelName(file = path.join(Global.Path.cache, "praex-cloud-models.json")) {
  const models = (await readCache(file))?.models ?? BAKED_LINEUP
  return (models[freeModelID(models)]?.name ?? freeName).split(" · ")[0]
}
export function isSignedOutMessage(text: string | undefined) {
  return !!text && text.startsWith(SIGNED_OUT_PREFIX)
}
export async function signedOutFetch(): Promise<Response> {
  return new Response(
    JSON.stringify({ error: { message: signedOutMessage(), type: "praex_gateway", code: "signed_out" } }),
    { status: 401, headers: { "content-type": "application/json" } },
  )
}

// The provider block the CLI actually uses: the user's endpoint/name survive, the model list
// is always the lineup (so a stale user block can never resurrect a retired model).
/** The free tier's id: the entry with plan "free", else a display name ending in "· free", else the first entry. */
export function freeModelID(lineup: HostedLineup) {
  const ids = Object.keys(lineup)
  return (
    ids.find((id) => lineup[id].plan === "free") ?? ids.find((id) => /·\s*free$/i.test(lineup[id].name)) ?? ids[0]
  )
}

// The gateway may name a tier plainly ("Velox II") and carry its plan separately. The picker labels
// and orders tiers by a "· <plan>" suffix (tierRank in tui dialog-model), so add one when it is missing.
const PLAN_LABEL: Record<string, string> = { free: "Free", pro: "Pro", max: "Max" }
// 16 Nov (founder: "the thinking level should match what the user chooses, like Claude"): the levels the gateway
// lists for a model become its variants; every other effort name stays switched off.
function levelVariants(levels: string[]) {
  return { ...NO_EFFORT_VARIANTS, ...Object.fromEntries(levels.map((l) => [l, { reasoningEffort: l }])) }
}
const NO_EFFORT_VARIANTS = Object.fromEntries(
  ["none", "minimal", "low", "medium", "high", "xhigh", "max"].map((effort) => [effort, { disabled: true }]),
)
function displayName(m: HostedModel) {
  const label = m.plan ? PLAN_LABEL[m.plan] : undefined
  return label && !m.name.includes("·") ? `${m.name} · ${label}` : m.name
}

export function hostedProvider(user: Record<string, any> | undefined, lineup: HostedLineup) {
  const u = user ?? {}
  const free = freeModelID(lineup)
  return {
    ...u,
    npm: "@ai-sdk/openai-compatible",
    name: typeof u.name === "string" && u.name ? u.name : "Praex",
    options: { ...(u.options ?? {}), baseURL: hostedBaseURL(user) },
    // free tier first, for any client that keeps the provider's model order
    models: Object.fromEntries(
      Object.entries(lineup)
        .sort(([a], [b]) => Number(b === free) - Number(a === free))
        .map(([id, m]) => [
          id,
          {
            name: displayName(m),
            limit: { ...m.limit },
            // Thinking tiers say so in the pickers. 16 Nov: a model the gateway lists with levels offers them as
            // variants (none, low, medium, high); no variant chosen = the gateway's default for that tier. A gateway
            // without levels keeps the old behaviour: the effort variants stay switched off.
            ...(m.reasoning ? { reasoning: true } : {}),
            ...(m.levels?.length ? { variants: levelVariants(m.levels) } : m.reasoning ? { variants: NO_EFFORT_VARIANTS } : {}),
            // 10-22: Velox III reads images; the gateway checks them (inline PNG/JPEG/WebP/GIF, 3 MB each).
            ...(m.input?.includes("image") ? { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } } : {}),
          },
        ]),
    ),
  }
}

let warned = false

export async function PraexCloudAuthPlugin(input: PluginInput): Promise<Hooks> {
  let lineup: HostedLineup = BAKED_LINEUP
  // The only origin the Praex ID token is ever sent to.
  let gatewayOrigin = new URL(GATEWAY_BASE_URL).origin
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const pinned = pinGateway(cfg.provider["praex-cloud"] as Record<string, any> | undefined, await trustedGateway())
      if (pinned.warning && !warned) {
        warned = true
        console.warn(pinned.warning)
      }
      const user = pinned.block
      gatewayOrigin = new URL(hostedBaseURL(user)).origin
      lineup = await hostedLineup(hostedBaseURL(user))
      freeName = lineup[freeModelID(lineup)]?.name.split(" · ")[0] ?? freeName
      cfg.provider["praex-cloud"] = hostedProvider(user, lineup) as any
      // Praex is the default when signed in, or when no other provider is set up (a GEMINI_API_KEY in
      // the shell, say); a model the user set themselves always wins.
      if (!cfg.model && ((await praexSignedIn()) || !(await otherProviderConfigured(cfg))))
        cfg.model = `praex-cloud/${freeModelID(lineup)}`
    },
    // Session titles and other small-model work run on the free tier, never on a paid one.
    "experimental.provider.small_model": async (incoming, output) => {
      if (incoming.provider.id !== "praex-cloud") return
      output.model ??= incoming.provider.models[freeModelID(lineup)]
    },
    auth: {
      provider: "praex-cloud",
      methods: [
        {
          type: "oauth",
          label: "Praex account · sign in with Google (browser)",
          async authorize() {
            const port = await startCallbackServer()
            const state = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url")
            // 29 Nov: pair=2 tells the page this CLI redeems a one-time code (it sends the refresh token otherwise)
            const pkce = await newPkce()
            const url = `${SIGNIN_URL}?port=${port}&state=${state}&pair=2&challenge=${pkce.challenge}`
            const tokensPromise = waitForCallback(state, pkce.verifier)
            signInDeps.open(url).catch(() => {})
            return {
              url,
              instructions:
                "Sign in with Google in the browser window that opened. Praex picks it up automatically.",
              method: "auto" as const,
              callback: async () => {
                try {
                  const tokens = await tokensPromise
                  await clearPraexSignedOut()
                  return {
                    type: "success" as const,
                    refresh: tokens.refresh_token,
                    access: tokens.id_token,
                    expires: expiresAt(tokens),
                  }
                } catch {
                  return { type: "failed" as const }
                } finally {
                  stopCallbackServer()
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "Connect code · paste from praex.ai (SSH / headless)",
          async authorize() {
            return {
              url: SIGNIN_URL,
              instructions: "Sign in with Google in any browser, then paste the connect code shown on the page.",
              method: "code" as const,
              callback: async (code: string) => {
                const tokens = await exchangeRefreshToken(code.trim())
                if (!tokens) return { type: "failed" as const }
                await clearPraexSignedOut()
                return {
                  type: "success" as const,
                  refresh: tokens.refresh_token,
                  access: tokens.id_token,
                  expires: expiresAt(tokens),
                }
              },
            }
          },
        },
      ],
      async loader(getAuth) {
        const auth = await getAuth()
        // 10-20 (audit5 F7): never signed in used to send the prompt to the gateway without a token and print 401.
        // Now, on the free hosted model (unless guest mode is disabled, scheduled, or the user ran praex logout),
        // we mint one Firebase anonymous guest session on first prompt (enforced by praex-gateway's per-guest and
        // per-IP daily limits) and fall back cleanly to signedOutFetch() locally if unavailable.
        let refreshPromise: Promise<string> | undefined
        let guestPromise: Promise<string | undefined> | undefined

        return {
          apiKey: OAUTH_DUMMY_KEY,
          // read by the TUI/desktop app: guest sessions still count as not signed in so /login stays offered
          signedIn: auth?.type === "oauth" && !isGuestAuth(auth),
          guest: isGuestAuth(auth),
          async fetch(requestInput: RequestInfo | URL, init?: RequestInit) {
            const headers = new Headers(init?.headers)
            headers.delete("authorization")

            // never hand any token (or mint a guest session) for another host
            const target = requestInput instanceof Request ? requestInput.url : String(requestInput)
            if (URL.canParse(target) && new URL(target).origin !== gatewayOrigin)
              return fetch(requestInput, { ...init, headers })

            const current = await getAuth()
            let access: string | undefined
            if (current?.type !== "oauth") {
              const model = requestedModelFromInit(init)
              const freeId = freeModelID(lineup)
              const allowGuest = (!model || model === freeId) && (await guestAutoAllowed())
              if (!allowGuest) return signedOutFetch()
              if (!guestPromise) {
                guestPromise = signInDeps
                  .signUpGuest()
                  .then(async (tokens) => {
                    if (!tokens) return undefined
                    await input.client.auth.set({
                      path: { id: "praex-cloud" },
                      body: {
                        type: "oauth",
                        refresh: tokens.refresh_token,
                        access: tokens.id_token,
                        expires: expiresAt(tokens),
                        ...{ accountId: GUEST_ACCOUNT_ID },
                      },
                    })
                    accountCache = undefined
                    return tokens.id_token
                  })
                  .catch(() => undefined)
                  .finally(() => {
                    guestPromise = undefined
                  })
              }
              access = await guestPromise
              if (!access) return signedOutFetch()
            } else {
              access = current.access
              if (!access || current.expires < Date.now() + REFRESH_SKEW_MS) {
                if (!refreshPromise) {
                  refreshPromise = signInDeps
                    .exchange(current.refresh)
                    .then(async (tokens) => {
                      if (!tokens) throw new Error("Praex sign-in expired. Sign in again.")
                      await input.client.auth.set({
                        path: { id: "praex-cloud" },
                        body: {
                          type: "oauth",
                          refresh: tokens.refresh_token,
                          access: tokens.id_token,
                          expires: expiresAt(tokens),
                          ...(current.accountId ? { accountId: current.accountId } : {}),
                        },
                      })
                      return tokens.id_token
                    })
                    .finally(() => {
                      refreshPromise = undefined
                    })
                }
                access = await refreshPromise
              }
            }

            headers.set("authorization", `Bearer ${access}`)
            return fetch(requestInput, { ...init, headers })
          },
        }
      },
    },
  }
}
