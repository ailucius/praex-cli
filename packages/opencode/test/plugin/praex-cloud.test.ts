import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import {
  BAKED_LINEUP,
  clearPraexSignedOut,
  freeModelID,
  gatewayURLAllowed,
  GUEST_ACCOUNT_ID,
  guestAutoAllowed,
  hostedLineup,
  hostedProvider,
  isGuestAuth,
  markPraexSignedOut,
  otherProviderConfigured,
  parseAccount,
  nextMidnightUTC,
  parseLineup,
  pinGateway,
  praexGuest,
  praexSignedIn,
  PraexCloudAuthPlugin,
  isSignedOutMessage,
  signedOutFetch,
  signedOutMessage,
  trustedGateway,
  isPairCode,
  newPkce,
  pkceChallenge,
  redeemPairCode,
  signInDeps,
  tokensFromCallback,
} from "../../src/plugin/praex-cloud"

const tmpCache = async () => path.join(await fs.mkdtemp(path.join(os.tmpdir(), "praex-lineup-")), "models.json")
const DEAD = "http://127.0.0.1:9/v1" // discard port: refused instantly, never answers

describe("praex-cloud hosted lineup", () => {
  test("parseLineup keeps id/name/limit, defaults missing fields, rejects junk", () => {
    const l = parseLineup({ data: [{ id: "a", name: "A · free", limit: { context: 1000, output: 10 } }, { id: "b" }, { id: "" }, null, { name: "no-id" }] })!
    expect(Object.keys(l)).toEqual(["a", "b"])
    expect(l.a).toEqual({ name: "A · free", limit: { context: 1000, output: 10 } })
    expect(l.b.name).toBe("b")
    expect(l.b.limit).toEqual({ context: 32768, output: 8192 })
    expect(parseLineup({ data: [] })).toBeUndefined()
    expect(parseLineup({ object: "list" })).toBeUndefined()
    expect(parseLineup("nope")).toBeUndefined()
  })

  test("a stale user block never resurrects a retired model; endpoint and name survive", () => {
    const staging = "https://staging.example/v1"
    const p = hostedProvider(
      { name: "Praex (staging)", options: { baseURL: staging }, models: { "faber-i": { name: "Faber I · Pro" } } },
      BAKED_LINEUP,
    )
    expect(Object.keys(p.models)).toEqual(Object.keys(BAKED_LINEUP))
    expect(p.models["faber-i"]).toBeUndefined()
    expect(p.options.baseURL).toBe(staging)
    expect(p.name).toBe("Praex (staging)")
    expect(p.npm).toBe("@ai-sdk/openai-compatible")
  })

  test("no user block → shipped defaults", () => {
    const p = hostedProvider(undefined, BAKED_LINEUP)
    expect(p.name).toBe("Praex")
    expect(p.options.baseURL).toBe("https://api.praex.ai/v1")
    expect(p.models["velox-ii-baked"].name).toBe("Velox IV · Free")
    expect(p.models["velox-ii-baked"].limit.context).toBe(131072)
    expect(p.models["faber-ii"].name).toBe("Faber III · Pro")
    expect(p.models["lucia-iii"].name).toBe("Lucia IV · Max")
  })

  test("offline BAKED_LINEUP preserves reasoning and none/low/medium/high effort variants for all Gen 3 models", () => {
    const p = hostedProvider(undefined, BAKED_LINEUP)
    for (const id of ["velox-ii-baked", "faber-ii", "lucia-iii"] as const) {
      const m = p.models[id] as any
      expect(m.reasoning).toBe(true)
      for (const lv of ["none", "low", "medium", "high"]) {
        expect(m.variants[lv]).toEqual({ reasoningEffort: lv })
      }
      for (const off of ["minimal", "xhigh", "max"]) {
        expect(m.variants[off].disabled).toBe(true)
      }
    }
  })

  test("10-22: a model whose lineup input lists image accepts image attachments; the others do not", () => {
    const l = parseLineup({
      data: [
        { id: "velox-ii-baked", name: "Velox III", plan: "free", input: ["text", "image", 7] },
        { id: "faber-ii", name: "Faber II", plan: "pro", input: ["text"] },
        { id: "old", name: "Old" },
      ],
    })!
    expect(l["velox-ii-baked"].input).toEqual(["text", "image"])
    const p = hostedProvider(undefined, l) as any
    expect(p.models["velox-ii-baked"].attachment).toBe(true)
    expect(p.models["velox-ii-baked"].modalities).toEqual({ input: ["text", "image"], output: ["text"] })
    expect(p.models["faber-ii"].attachment).toBeUndefined()
    expect(p.models["old"].modalities).toBeUndefined()
    expect((hostedProvider(undefined, BAKED_LINEUP) as any).models["velox-ii-baked"].attachment).toBe(true)
  })

  test("plain gateway names get their plan suffix, and the free tier is listed first", () => {
    const l = parseLineup({
      data: [
        { id: "faber-ii", name: "Faber II", plan: "pro" },
        { id: "velox-ii-baked", name: "Velox II", plan: "free" },
        { id: "z", name: "Z" },
      ],
    })!
    expect(l["velox-ii-baked"].plan).toBe("free")
    const p = hostedProvider(undefined, l)
    expect(Object.keys(p.models)).toEqual(["velox-ii-baked", "faber-ii", "z"])
    expect(p.models["velox-ii-baked"].name).toBe("Velox II · Free")
    expect(p.models["faber-ii"].name).toBe("Faber II · Pro")
    expect(p.models["z"].name).toBe("Z")
  })

  test("16 Nov: models listed with levels offer them as variants, the rest stay off", () => {
    const l = parseLineup({
      data: [
        { id: "velox-ii-baked", name: "Velox III", plan: "free", reasoning: false, levels: ["none", "low", "medium", "high"] },
        { id: "faber-ii", name: "Faber II · Pro", plan: "pro", reasoning: true, levels: ["none", "low", "medium", "high", "turbo"] },
      ],
    })!
    expect(l["faber-ii"].levels).toEqual(["none", "low", "medium", "high"])
    const p = hostedProvider(undefined, l)
    for (const id of ["velox-ii-baked", "faber-ii"]) {
      const v = p.models[id].variants as Record<string, any>
      for (const lv of ["none", "low", "medium", "high"]) expect(v[lv]).toEqual({ reasoningEffort: lv })
      for (const off of ["minimal", "xhigh", "max"]) expect(v[off].disabled).toBe(true)
    }
    expect(p.models["velox-ii-baked"].reasoning).toBeUndefined()
  })

  test("thinking tiers are flagged reasoning with the effort variants switched off", () => {
    const l = parseLineup({
      data: [
        { id: "velox-ii-baked", name: "Velox II", plan: "free", reasoning: false },
        { id: "faber-ii", name: "Faber II · Pro", plan: "pro", reasoning: true },
      ],
    })!
    expect(l["velox-ii-baked"].reasoning).toBeUndefined()
    expect(l["faber-ii"].reasoning).toBe(true)
    const p = hostedProvider(undefined, l) as any
    expect(p.models["velox-ii-baked"].reasoning).toBeUndefined()
    expect(p.models["faber-ii"].reasoning).toBe(true)
    expect(Object.values(p.models["faber-ii"].variants).every((v: any) => v.disabled === true)).toBe(true)
    expect(Object.keys(p.models["faber-ii"].variants)).toEqual(expect.arrayContaining(["low", "medium", "high"]))
  })

  test("live gateway list wins and is written to the cache", async () => {
    const srv = Bun.serve({
      port: 0,
      fetch: () => Response.json({ object: "list", data: [{ id: "x-1", name: "X · free", plan: "free", limit: { context: 4096, output: 512 } }] }),
    })
    try {
      const file = await tmpCache()
      const l = await hostedLineup(`http://127.0.0.1:${srv.port}/v1`, { cacheFile: file })
      expect(l).toEqual({ "x-1": { name: "X · free", plan: "free", limit: { context: 4096, output: 512 } } })
      const c = JSON.parse(await fs.readFile(file, "utf8"))
      expect(c.models["x-1"].name).toBe("X · free")
      expect(c.baseURL).toBe(`http://127.0.0.1:${srv.port}/v1`)
    } finally {
      srv.stop(true)
    }
  })

  test("offline with no cache → baked list, and fast", async () => {
    const t0 = Date.now()
    const l = await hostedLineup(DEAD, { cacheFile: await tmpCache(), timeoutMs: 800 })
    expect(l).toEqual(BAKED_LINEUP)
    expect(Date.now() - t0).toBeLessThan(3000)
  })

  test("offline with a cache for the same endpoint → cache, even when stale", async () => {
    const file = await tmpCache()
    await fs.writeFile(file, JSON.stringify({ baseURL: DEAD, fetchedAt: 0, models: { "c-1": { name: "C", limit: { context: 1, output: 1 } } } }))
    const l = await hostedLineup(DEAD, { cacheFile: file, timeoutMs: 500 })
    expect(Object.keys(l)).toEqual(["c-1"])
  })

  test("a cache for a different endpoint is ignored", async () => {
    const file = await tmpCache()
    await fs.writeFile(file, JSON.stringify({ baseURL: "http://other/v1", fetchedAt: Date.now(), models: { "o-1": { name: "O", limit: { context: 1, output: 1 } } } }))
    const l = await hostedLineup(DEAD, { cacheFile: file, timeoutMs: 500 })
    expect(l).toEqual(BAKED_LINEUP)
  })

  test("freeModelID picks plan free, else the '· free' tier, else the first entry", () => {
    expect(freeModelID(BAKED_LINEUP)).toBe("velox-ii-baked")
    expect(freeModelID({ "p": { name: "Faber II", plan: "pro", limit: { context: 1, output: 1 } }, "f": { name: "Velox II", plan: "free", limit: { context: 1, output: 1 } } })).toBe("f")
    expect(freeModelID({ "b": { name: "B · Pro", limit: { context: 1, output: 1 } }, "a": { name: "A · free", limit: { context: 1, output: 1 } } })).toBe("a")
    expect(freeModelID({ "x": { name: "X", limit: { context: 1, output: 1 } } })).toBe("x")
  })

  test("config hook: signed in, Praex free tier is the default model; a user-set model survives", async () => {
    const auth = path.join(Global.Path.data, "auth.json")
    await fs.mkdir(path.dirname(auth), { recursive: true })
    await fs.writeFile(auth, JSON.stringify({ "praex-cloud": { type: "oauth", refresh: "r", access: "a", expires: 0 } }))
    const prev = process.env.PRAEX_GATEWAY_URL
    process.env.PRAEX_GATEWAY_URL = DEAD // loopback http is allowed from the env var
    try {
      const hooks = await PraexCloudAuthPlugin({} as any)
      // DEAD endpoint → baked lineup (or the on-disk cache when one exists for that URL): both name the free tier
      const fresh: any = { provider: {} }
      await hooks.config!(fresh)
      expect(fresh.model).toBe("praex-cloud/velox-ii-baked")
      expect(fresh.provider["praex-cloud"].options.baseURL).toBe(DEAD)
      const mine: any = { model: "google/gemini-3.5-flash", provider: {} }
      await hooks.config!(mine)
      expect(mine.model).toBe("google/gemini-3.5-flash")
    } finally {
      if (prev === undefined) delete process.env.PRAEX_GATEWAY_URL
      else process.env.PRAEX_GATEWAY_URL = prev
      await fs.rm(auth, { force: true })
    }
  })

  test("signed out with another provider set up: Praex is not the default", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "praex-auth-"))
    const authFile = path.join(dir, "auth.json")
    expect(await otherProviderConfigured({ provider: { "praex-cloud": {} } }, { env: {}, authFile })).toBe(false)
    expect(await otherProviderConfigured({}, { env: { GEMINI_API_KEY: "x" }, authFile })).toBe(true)
    expect(await otherProviderConfigured({ provider: { anthropic: {} } }, { env: {}, authFile })).toBe(true)
    await fs.writeFile(authFile, JSON.stringify({ openai: { type: "api", key: "k" } }))
    expect(await otherProviderConfigured({}, { env: {}, authFile })).toBe(true)
  })

  test("signed out: the request is answered locally with the sign-in hint, never sent", async () => {
    const res = await signedOutFetch()
    expect(res.status).toBe(401)
    const body = (await res.json()) as any
    expect(body.error.message).toBe(signedOutMessage())
    expect(body.error.code).toBe("signed_out")
  })

  test("10-22: the signed-out text names the free model and no client-specific command", () => {
    expect(signedOutMessage("Velox IV")).toBe("Sign in to Praex to use Velox IV for free, or pick another model.")
    expect(signedOutMessage()).not.toContain("praex login")
    expect(isSignedOutMessage(signedOutMessage())).toBe(true)
    expect(isSignedOutMessage("Rate limited")).toBe(false)
  })

  test("gateway URL: https only; http just for loopback from the env var", () => {
    expect(gatewayURLAllowed("https://staging.example/v1", false)).toBe(true)
    expect(gatewayURLAllowed("http://evil.example/v1", false)).toBe(false)
    expect(gatewayURLAllowed("http://evil.example/v1", true)).toBe(false)
    expect(gatewayURLAllowed("http://127.0.0.1:8080/v1", false)).toBe(false)
    expect(gatewayURLAllowed("http://127.0.0.1:8080/v1", true)).toBe(true)
    expect(gatewayURLAllowed("http://localhost:8080/v1", true)).toBe(true)
    expect(gatewayURLAllowed("not a url", true)).toBe(false)
  })

  test("a project config can not repoint the gateway or swap the key; global config and env can", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "praex-global-"))
    // nothing set anywhere: the official gateway, and a project override is ignored with a warning
    const none = await trustedGateway({ env: {}, configDir: dir })
    expect(none.baseURL).toBe("https://api.praex.ai/v1")
    const evil = pinGateway({ options: { baseURL: "http://127.0.0.1:18997/v1", apiKey: "stolen" } }, none)
    expect(evil.block.options.baseURL).toBe(none.baseURL)
    expect(evil.block.options.apiKey).toBeUndefined()
    expect(evil.warning).toContain("ignoring")
    // the user's own global config may point at staging over https
    await fs.writeFile(
      path.join(dir, "praex.jsonc"),
      `{ // staging\n "provider": { "praex-cloud": { "options": { "baseURL": "https://staging.example/v1" } } } }`,
    )
    const staging = await trustedGateway({ env: {}, configDir: dir })
    expect(staging.baseURL).toBe("https://staging.example/v1")
    const same = pinGateway({ options: { baseURL: "https://staging.example/v1/" } }, staging)
    expect(same.warning).toBeUndefined()
    // http in the global config is refused (env only, loopback only)
    await fs.writeFile(
      path.join(dir, "praex.jsonc"),
      `{ "provider": { "praex-cloud": { "options": { "baseURL": "http://staging.example/v1" } } } }`,
    )
    const plain = await trustedGateway({ env: {}, configDir: dir })
    expect(plain.baseURL).toBe(none.baseURL)
    expect(pinGateway(undefined, plain).warning).toContain("https")
    // the env var wins
    const local = await trustedGateway({ env: { PRAEX_GATEWAY_URL: "http://127.0.0.1:8080/v1" }, configDir: dir })
    expect(local.baseURL).toBe("http://127.0.0.1:8080/v1")
  })

  test("trustedGateway checks PRAEX_CONFIG alongside OPENCODE_CONFIG", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "praex-cfg-env-"))
    try {
      const customCfg = path.join(dir, "custom-praex.json")
      await fs.writeFile(
        customCfg,
        JSON.stringify({ provider: { "praex-cloud": { options: { baseURL: "https://custom-env.example/v1" } } } }),
      )
      const fromPraexConfig = await trustedGateway({
        env: { PRAEX_CONFIG: customCfg },
        configDir: path.join(dir, "empty"),
      })
      expect(fromPraexConfig.baseURL).toBe("https://custom-env.example/v1")
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test("the Praex token is only ever attached for the gateway origin", async () => {
    const seen: { url: string; auth: string | null }[] = []
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push({ url: new URL(req.url).pathname, auth: req.headers.get("authorization") })
        return new Response("{}")
      },
    })
    const prev = process.env.PRAEX_GATEWAY_URL
    process.env.PRAEX_GATEWAY_URL = `http://127.0.0.1:${server.port}/v1`
    try {
      const hooks = await PraexCloudAuthPlugin({ client: { auth: { set: async () => {} } } } as any)
      await hooks.config!({ provider: { "praex-cloud": { options: { baseURL: "http://localhost:9/v1" } } } } as any)
      const auth = { type: "oauth", refresh: "r", access: "TOKEN", expires: Date.now() + 3_600_000 }
      const opts: any = await hooks.auth!.loader!(async () => auth as any, {} as any)
      await opts.fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, { method: "POST" })
      await opts.fetch(`http://localhost:${server.port}/elsewhere`, { method: "POST" })
      // (the lineup fetch to /v1/models is public and carries no token either)
      expect(seen.filter((r) => r.url !== "/v1/models")).toEqual([
        { url: "/v1/chat/completions", auth: "Bearer TOKEN" },
        { url: "/elsewhere", auth: null },
      ])
    } finally {
      if (prev === undefined) delete process.env.PRAEX_GATEWAY_URL
      else process.env.PRAEX_GATEWAY_URL = prev
      server.stop(true)
    }
  })

  test("never signed in (guest disabled or failed): the prompt is answered locally and never reaches the gateway", async () => {
    const seen: string[] = []
    const server = Bun.serve({ port: 0, fetch(req) { seen.push(new URL(req.url).pathname); return new Response("{}") } })
    const prev = process.env.PRAEX_GATEWAY_URL
    const prevNoGuest = process.env.PRAEX_NO_GUEST
    const origSignUp = signInDeps.signUpGuest
    process.env.PRAEX_GATEWAY_URL = `http://127.0.0.1:${server.port}/v1`
    process.env.PRAEX_NO_GUEST = "1"
    signInDeps.signUpGuest = async () => {
      throw new Error("should not call signUpGuest when disabled")
    }
    try {
      const hooks = await PraexCloudAuthPlugin({ client: { auth: { set: async () => {} } } } as any)
      await hooks.config!({ provider: {} } as any)
      const opts: any = await hooks.auth!.loader!(async () => ({ type: "none" }) as any, {} as any)
      expect(opts.signedIn).toBe(false)
      expect(opts.guest).toBe(false)
      const res: Response = await opts.fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, { method: "POST", body: "{}" })
      expect(res.status).toBe(401)
      expect(((await res.json()) as any).error.message).toBe(signedOutMessage())
      expect(seen.filter((p) => p !== "/v1/models")).toEqual([])

      // Also when guest auto-mint is allowed but Firebase returns undefined (offline): fails closed locally
      delete process.env.PRAEX_NO_GUEST
      signInDeps.signUpGuest = async () => undefined
      const res2: Response = await opts.fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "velox-ii-baked" }),
      })
      expect(res2.status).toBe(401)
      expect(seen.filter((p) => p !== "/v1/models")).toEqual([])
    } finally {
      signInDeps.signUpGuest = origSignUp
      if (prev === undefined) delete process.env.PRAEX_GATEWAY_URL
      else process.env.PRAEX_GATEWAY_URL = prev
      if (prevNoGuest === undefined) delete process.env.PRAEX_NO_GUEST
      else process.env.PRAEX_NO_GUEST = prevNoGuest
      server.stop(true)
    }
  })

  test("zero-signup guest tryout: mints once for free tier, saves guest accountId, blocks paid tiers and refreshes safely", async () => {
    const seen: { url: string; auth: string | null }[] = []
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push({ url: new URL(req.url).pathname, auth: req.headers.get("authorization") })
        return new Response("{}")
      },
    })
    const prev = process.env.PRAEX_GATEWAY_URL
    const prevNoGuest = process.env.PRAEX_NO_GUEST
    const origSignUp = signInDeps.signUpGuest
    const origExchange = signInDeps.exchange
    await clearPraexSignedOut()
    delete process.env.PRAEX_NO_GUEST
    process.env.PRAEX_GATEWAY_URL = `http://127.0.0.1:${server.port}/v1`
    let saved: any = undefined
    let signUpCalls = 0
    signInDeps.signUpGuest = async () => {
      signUpCalls++
      await Bun.sleep(10)
      return { id_token: "GUEST_TOK_1", refresh_token: "GUEST_REF_1", expires_in: 3600 }
    }
    signInDeps.exchange = async (refresh) => {
      expect(refresh).toBe("GUEST_REF_1")
      return { id_token: "GUEST_TOK_2", refresh_token: "GUEST_REF_2", expires_in: 3600 }
    }
    try {
      const hooks = await PraexCloudAuthPlugin({
        client: {
          auth: {
            set: async ({ body }: any) => {
              saved = body
            },
          },
        },
      } as any)
      await hooks.config!({ provider: {} } as any)
      const opts: any = await hooks.auth!.loader!(async () => saved, {} as any)
      expect(opts.signedIn).toBe(false)
      expect(opts.guest).toBe(false)

      // Paid model refuses locally without minting a guest session
      const paidRes: Response = await opts.fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "faber-ii" }),
      })
      expect(paidRes.status).toBe(401)
      expect(signUpCalls).toBe(0)

      // Two overlapping free-tier turns share one single-flight guest mint
      const [r1, r2] = await Promise.all([
        opts.fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
          method: "POST",
          body: JSON.stringify({ model: "velox-ii-baked" }),
        }),
        opts.fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
          method: "POST",
          body: JSON.stringify({ model: "velox-ii-baked" }),
        }),
      ])
      expect(r1.status).toBe(200)
      expect(r2.status).toBe(200)
      expect(signUpCalls).toBe(1)
      expect(saved.accountId).toBe(GUEST_ACCOUNT_ID)
      expect(isGuestAuth(saved)).toBe(true)

      // Next turn reuses saved guest token without re-minting
      await opts.fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "velox-ii-baked" }),
      })
      expect(signUpCalls).toBe(1)

      // Expiring the guest token refreshes while keeping accountId: "guest"
      saved = { ...saved, expires: 0 }
      await opts.fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "velox-ii-baked" }),
      })
      expect(saved.access).toBe("GUEST_TOK_2")
      expect(saved.accountId).toBe(GUEST_ACCOUNT_ID)

      // Never leaks guest token to another origin
      await opts.fetch(`http://localhost:${server.port}/elsewhere`, { method: "POST", body: "{}" })
      expect(seen.filter((r) => r.url !== "/v1/models")).toEqual([
        { url: "/v1/chat/completions", auth: "Bearer GUEST_TOK_1" },
        { url: "/v1/chat/completions", auth: "Bearer GUEST_TOK_1" },
        { url: "/v1/chat/completions", auth: "Bearer GUEST_TOK_1" },
        { url: "/v1/chat/completions", auth: "Bearer GUEST_TOK_2" },
        { url: "/elsewhere", auth: null },
      ])
    } finally {
      signInDeps.signUpGuest = origSignUp
      signInDeps.exchange = origExchange
      if (prev === undefined) delete process.env.PRAEX_GATEWAY_URL
      else process.env.PRAEX_GATEWAY_URL = prev
      if (prevNoGuest === undefined) delete process.env.PRAEX_NO_GUEST
      else process.env.PRAEX_NO_GUEST = prevNoGuest
      server.stop(true)
    }
  })

  test("guest auth helpers, logout guard, schedule guard, and anon account parsing", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "praex-guest-"))
    const authFile = path.join(dir, "auth.json")
    const flagFile = path.join(dir, "praex-signed-out")
    await fs.writeFile(
      authFile,
      JSON.stringify({
        "praex-cloud": { type: "oauth", refresh: "r", access: "a", expires: Date.now() + 3600_000, accountId: GUEST_ACCOUNT_ID },
      }),
    )
    expect(await praexSignedIn(authFile)).toBe(false)
    expect(await praexGuest(authFile)).toBe(true)

    expect(await guestAutoAllowed({ env: {}, flagFile })).toBe(true)
    expect(await guestAutoAllowed({ env: { PRAEX_NO_GUEST: "1" }, flagFile })).toBe(false)
    expect(await guestAutoAllowed({ env: { PRAEX_SESSION_SOURCE: "schedule:nightly" }, flagFile })).toBe(false)
    await markPraexSignedOut(flagFile)
    expect(await guestAutoAllowed({ env: {}, flagFile })).toBe(false)
    await clearPraexSignedOut(flagFile)
    expect(await guestAutoAllowed({ env: {}, flagFile })).toBe(true)

    const acct = parseAccount({ plan: "free", anon: true, used: 5000, inFlight: 0, allowance: 20000 })
    expect(acct.signedIn).toBe(false)
    expect(acct.guest).toBe(true)
    expect(acct.left).toBeCloseTo(0.75, 6)
  })

  test("small model hook: titles run on the free tier, other providers untouched", async () => {
    const hooks = await PraexCloudAuthPlugin({} as any)
    const models = { "faber-ii": { id: "faber-ii" }, "velox-ii-baked": { id: "velox-ii-baked" } }
    const out: any = { model: undefined }
    await hooks["experimental.provider.small_model"]!({ provider: { id: "praex-cloud", models } } as any, out)
    expect(out.model?.id).toBe("velox-ii-baked")
    const other: any = { model: undefined }
    await hooks["experimental.provider.small_model"]!({ provider: { id: "google", models } } as any, other)
    expect(other.model).toBeUndefined()
  })
})

describe("praex-cloud account (10-22)", () => {
  const now = new Date("2026-10-22T19:00:00Z")
  test("parses the gateway plan and works out the share left, counting replies in flight", () => {
    const account = parseAccount(
      { plan: "free", used: 800_000, inFlight: 50_000, allowance: 1_000_000, resetsAt: "2026-10-23T00:00:00.000Z", email: "a@b.c", name: "A", sources: ["stripe", 3] },
      now,
    )
    expect(account.left).toBeCloseTo(0.15, 6)
    expect({ ...account, left: undefined }).toEqual({
      signedIn: true,
      plan: "free",
      used: 800_000,
      inFlight: 50_000,
      allowance: 1_000_000,
      left: undefined,
      resetsAt: "2026-10-23T00:00:00.000Z",
      email: "a@b.c",
      name: "A",
      sources: ["stripe"],
    })
  })

  test("an older gateway without resetsAt, email or name: reset at the next midnight UTC", () => {
    const account = parseAccount({ plan: "pro", used: 2_000_000, inFlight: 0, allowance: 1_000_000, sources: [] }, now)
    expect(account.resetsAt).toBe(nextMidnightUTC(now))
    expect(account.resetsAt).toBe("2026-10-23T00:00:00.000Z")
    expect(account.left).toBe(0)
    expect(account.email).toBeUndefined()
  })
})

// 29 Nov (audit P1-WEB-05c): the browser sign-in redeems a one-time pairing code with a PKCE verifier instead of taking
// the refresh token from the callback URL. Nothing here opens a browser or reaches praex.ai, the gateway or Google:
// signInDeps.open and signInDeps.exchange are swapped, and the gateway is a local mock. Synthetic tokens only.
describe("praex-cloud browser sign-in: one-time pairing code (29 Nov)", () => {
  // RFC 7636 appendix B
  const RFC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
  const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
  const PAIR = "pxp1_" + "Q".repeat(21) + "z".repeat(22)
  const OLD_REFRESH = "AMf-vBsynthetic-old-page-refresh-token_0123456789abcdefghijklmnop"
  const PAIRED_REFRESH = "AMf-vBsynthetic-paired-refresh-token_0123456789abcdefghijklmnop"
  const tokensFor = (refresh: string) => ({ id_token: `id-for-${refresh.slice(6, 20)}`, refresh_token: `rotated-${refresh.slice(6, 20)}`, expires_in: "3600" })

  // swap the browser opener and the Google exchange for the length of fn; never a real browser or securetoken call
  async function withDeps<T>(over: Partial<typeof signInDeps>, fn: () => Promise<T>): Promise<T> {
    const saved = { ...signInDeps }
    Object.assign(signInDeps, { open: async () => {}, exchange: async () => undefined }, over)
    try {
      return await fn()
    } finally {
      Object.assign(signInDeps, saved)
    }
  }
  // a mock gateway: /v1/cli-pair/redeem answers the refresh token for codes it knows, once, if S256(verifier) matches
  function mockGateway() {
    const codes = new Map<string, { challenge: string; refresh: string }>()
    const redeems: { code: string; code_verifier: string }[] = []
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname
        if (p !== "/v1/cli-pair/redeem" || req.method !== "POST") return Response.json({ data: [] })
        const b = (await req.json()) as { code: string; code_verifier: string }
        redeems.push(b)
        const rec = codes.get(b.code)
        if (!rec) return Response.json({ error: { code: "pair_expired" } }, { status: 410 })
        codes.delete(b.code)
        if ((await pkceChallenge(b.code_verifier)) !== rec.challenge) return Response.json({ error: { code: "pair_verifier" } }, { status: 400 })
        return Response.json({ refreshToken: rec.refresh })
      },
    })
    return { server, codes, redeems, base: `http://127.0.0.1:${server.port}/v1` }
  }
  async function withGatewayEnv<T>(base: string, fn: () => Promise<T>): Promise<T> {
    const prev = process.env.PRAEX_GATEWAY_URL
    process.env.PRAEX_GATEWAY_URL = base
    try {
      return await fn()
    } finally {
      if (prev === undefined) delete process.env.PRAEX_GATEWAY_URL
      else process.env.PRAEX_GATEWAY_URL = prev
    }
  }
  // the browser half of a sign-in: authorize() as `praex login` runs it, then whatever the page would send back
  async function signIn(answer: (link: URL) => Promise<string>) {
    let opened = ""
    const hooks = await PraexCloudAuthPlugin({ client: { auth: { set: async () => {} } } } as any)
    const method = (hooks.auth!.methods as any[])[0]
    const begun: { url: string; callback: () => Promise<any> } = await withDeps({ open: async (u: string) => void (opened = u) }, () => method.authorize())
    const link = new URL(begun.url)
    expect(opened).toBe(begun.url)
    // as the TUI does: wait on the callback at once, then the browser comes back
    const done = begun.callback()
    const code = await answer(link)
    const page = await fetch(`http://127.0.0.1:${link.searchParams.get("port")}/auth/callback?state=${link.searchParams.get("state")}&code=${encodeURIComponent(code)}`)
    return { link, page, result: await done }
  }

  test("PKCE: S256 matches RFC 7636 appendix B; a new pair is a 43 character verifier and its challenge", async () => {
    expect(await pkceChallenge(RFC_VERIFIER)).toBe(RFC_CHALLENGE)
    const a = await newPkce()
    const b = await newPkce()
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(a.challenge).toBe(await pkceChallenge(a.verifier))
    expect(a.verifier).not.toBe(b.verifier)
  })

  test("a pairing code is pxp1_ and 43 base64url characters; a refresh token never reads as one", () => {
    expect(isPairCode(PAIR)).toBe(true)
    for (const c of [OLD_REFRESH, "pxp1_short", PAIR + "x", "pxp2_" + PAIR.slice(5), ""]) expect(isPairCode(c)).toBe(false)
  })

  test("redeemPairCode posts the code and verifier to <gateway>/cli-pair/redeem and returns the refresh token once", async () => {
    const gw = mockGateway()
    try {
      gw.codes.set(PAIR, { challenge: RFC_CHALLENGE, refresh: PAIRED_REFRESH })
      expect(await redeemPairCode(gw.base + "/", PAIR, RFC_VERIFIER)).toBe(PAIRED_REFRESH)
      expect(gw.redeems).toEqual([{ code: PAIR, code_verifier: RFC_VERIFIER }])
      expect(await redeemPairCode(gw.base, PAIR, RFC_VERIFIER)).toBeUndefined() // used
      gw.codes.set(PAIR, { challenge: RFC_CHALLENGE, refresh: PAIRED_REFRESH })
      expect(await redeemPairCode(gw.base, PAIR, "x".repeat(43))).toBeUndefined() // wrong verifier
      expect(await redeemPairCode(DEAD, PAIR, RFC_VERIFIER)).toBeUndefined() // unreachable
    } finally {
      gw.server.stop(true)
    }
  })

  test("tokensFromCallback: a pairing code is redeemed with the verifier, then exchanged; anything else is an older page's refresh token", async () => {
    const calls: string[] = []
    await withDeps(
      {
        redeem: async (code, verifier) => (calls.push(`redeem ${code} ${verifier}`), code === PAIR && verifier === RFC_VERIFIER ? PAIRED_REFRESH : undefined),
        exchange: async (t) => (calls.push(`exchange ${t}`), tokensFor(t)),
      },
      async () => {
        expect(await tokensFromCallback(PAIR, RFC_VERIFIER)).toEqual(tokensFor(PAIRED_REFRESH))
        expect(calls).toEqual([`redeem ${PAIR} ${RFC_VERIFIER}`, `exchange ${PAIRED_REFRESH}`])
        calls.length = 0
        expect(await tokensFromCallback(OLD_REFRESH, RFC_VERIFIER)).toEqual(tokensFor(OLD_REFRESH))
        expect(calls).toEqual([`exchange ${OLD_REFRESH}`])
        calls.length = 0
        expect(await tokensFromCallback(PAIR, "y".repeat(43))).toBeUndefined() // refused: nothing exchanged
        expect(await tokensFromCallback(PAIR, undefined)).toBeUndefined()
        expect(calls).toEqual([`redeem ${PAIR} ${"y".repeat(43)}`])
      },
    )
  })

  test("praex login: the link says pair=2 with an S256 challenge, and the code the page sends back signs in", async () => {
    const gw = mockGateway()
    try {
      const exchanged: string[] = []
      const { link, page, result } = await withGatewayEnv(gw.base, () =>
        withDeps({ exchange: async (t) => (exchanged.push(t), tokensFor(t)) }, () =>
          signIn(async (l) => {
            // what the page and /v1/cli-pair/start do: a code bound to the challenge in the link
            gw.codes.set(PAIR, { challenge: l.searchParams.get("challenge")!, refresh: PAIRED_REFRESH })
            return PAIR
          }),
        ),
      )
      expect(link.origin + link.pathname).toBe("https://praex.ai/cli-auth")
      expect(link.searchParams.get("pair")).toBe("2")
      expect(link.searchParams.get("challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(link.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{32}$/)
      expect(link.searchParams.has("code_verifier")).toBe(false)
      expect(page.status).toBe(200)
      expect(await page.text()).toContain("Signed in")
      // the verifier went to the gateway only, and it is the one behind the link's challenge
      expect(gw.redeems).toHaveLength(1)
      expect(await pkceChallenge(gw.redeems[0].code_verifier)).toBe(link.searchParams.get("challenge")!)
      expect(begunHas(link, gw.redeems[0].code_verifier)).toBe(false)
      expect(exchanged).toEqual([PAIRED_REFRESH])
      expect(result).toMatchObject({ type: "success", refresh: tokensFor(PAIRED_REFRESH).refresh_token, access: tokensFor(PAIRED_REFRESH).id_token })
    } finally {
      gw.server.stop(true)
    }
  })

  test("praex login finished on an older page (the refresh token as code) still signs in, and asks the gateway for nothing", async () => {
    const gw = mockGateway()
    try {
      const exchanged: string[] = []
      const { page, result } = await withGatewayEnv(gw.base, () =>
        withDeps({ exchange: async (t) => (exchanged.push(t), tokensFor(t)) }, () => signIn(async () => OLD_REFRESH)),
      )
      expect(page.status).toBe(200)
      expect(gw.redeems).toEqual([])
      expect(exchanged).toEqual([OLD_REFRESH])
      expect(result).toMatchObject({ type: "success", refresh: tokensFor(OLD_REFRESH).refresh_token })
    } finally {
      gw.server.stop(true)
    }
  })

  test("a pairing code the gateway refuses (used, expired, another login's) fails the sign-in on both sides", async () => {
    const gw = mockGateway()
    try {
      const exchanged: string[] = []
      const { page, result } = await withGatewayEnv(gw.base, () =>
        withDeps({ exchange: async (t) => (exchanged.push(t), tokensFor(t)) }, () =>
          signIn(async () => {
            gw.codes.set(PAIR, { challenge: RFC_CHALLENGE, refresh: PAIRED_REFRESH }) // bound to someone else's challenge
            return PAIR
          }),
        ),
      )
      expect(page.status).toBe(400)
      expect(await page.text()).toContain("Sign-in failed")
      expect(gw.redeems).toHaveLength(1)
      expect(exchanged).toEqual([])
      expect(result).toEqual({ type: "failed" })
    } finally {
      gw.server.stop(true)
    }
  })
})
// the verifier must never appear in the URL the browser was given
const begunHas = (link: URL, verifier: string) => link.href.includes(verifier)
