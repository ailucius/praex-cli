import { describe, expect, beforeAll, beforeEach, afterAll } from "bun:test"
import { Effect, Layer, Ref, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { EventV2 } from "@opencode-ai/core/event"
import { it } from "./lib/effect"
import { readFile, rm, stat, writeFile, utimes, mkdir } from "fs/promises"
import path from "path"

// test/preload.ts pins OPENCODE_MODELS_PATH to a fixture so other tests can
// resolve providers without network. These tests need to drive the on-disk
// cache themselves and silence the eager refresh fork. Save/restore around
// the suite — never leak the mutation to subsequent test files in the same
// bun process.
const ORIGINAL_MODELS_PATH = Flag.OPENCODE_MODELS_PATH
const ORIGINAL_DISABLE_FETCH = Flag.OPENCODE_DISABLE_MODELS_FETCH
beforeAll(() => {
  Flag.OPENCODE_MODELS_PATH = undefined
  Flag.OPENCODE_DISABLE_MODELS_FETCH = true
})
afterAll(() => {
  Flag.OPENCODE_MODELS_PATH = ORIGINAL_MODELS_PATH
  Flag.OPENCODE_DISABLE_MODELS_FETCH = ORIGINAL_DISABLE_FETCH
})

const cacheFile = path.join(Global.Path.cache, "models.json")
const etagFile = `${cacheFile}.etag`

const fixture: Record<string, ModelsDev.Provider> = {
  acme: {
    id: "acme",
    name: "Acme",
    env: ["ACME_API_KEY"],
    models: {
      "acme-1": {
        id: "acme-1",
        name: "Acme One",
        release_date: "2026-01-01",
        attachment: false,
        reasoning: false,
        temperature: true,
        tool_call: true,
        limit: { context: 128000, output: 8192 },
      },
    },
  },
}

const fixture2: Record<string, ModelsDev.Provider> = {
  beta: {
    id: "beta",
    name: "Beta",
    env: ["BETA_API_KEY"],
    models: {
      "beta-1": {
        id: "beta-1",
        name: "Beta One",
        release_date: "2026-02-01",
        attachment: false,
        reasoning: true,
        temperature: false,
        tool_call: false,
        limit: { context: 64000, output: 4096 },
      },
    },
  },
}

interface MockState {
  body: string
  status: number
  // The catalogue's current ETag on the server. A request that names it gets 304 and no body, as praex.ai answers.
  etag?: string
  calls: Array<{ url: string; userAgent: string | null; ifNoneMatch: string | null }>
}

const makeMockClient = (state: Ref.Ref<MockState>) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      yield* Ref.update(state, (s) => ({
        ...s,
        calls: [
          ...s.calls,
          {
            url: request.url,
            userAgent: request.headers["user-agent"] ?? null,
            ifNoneMatch: request.headers["if-none-match"] ?? null,
          },
        ],
      }))
      const s = yield* Ref.get(state)
      const headers: Record<string, string> = s.etag ? { etag: s.etag } : {}
      if (s.etag && request.headers["if-none-match"] === s.etag)
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 304, headers }))
      return HttpClientResponse.fromWeb(request, new Response(s.body, { status: s.status, headers }))
    }),
  )

const buildLayer = (state: Ref.Ref<MockState>) =>
  // Layer.fresh is required: ModelsDev.layer is a module-level Layer constant,
  // and Effect.provide uses a process-global MemoMap by default — without fresh,
  // every test would reuse the cachedInvalidateWithTTL state from the first run.
  Layer.fresh(ModelsDev.layer).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, makeMockClient(state))),
    Layer.provide(FSUtil.defaultLayer),
    Layer.provide(EventV2.defaultLayer),
  )

const writeCacheText = (text: string, mtimeMs?: number) =>
  Effect.promise(async () => {
    await mkdir(Global.Path.cache, { recursive: true })
    await writeFile(cacheFile, text)
    if (mtimeMs !== undefined) {
      const t = mtimeMs / 1000
      await utimes(cacheFile, t, t)
    }
  })

const writeCache = (data: object, mtimeMs?: number) => writeCacheText(JSON.stringify(data), mtimeMs)

const writeEtag = (tag: string) =>
  Effect.promise(async () => {
    await mkdir(Global.Path.cache, { recursive: true })
    await writeFile(etagFile, tag)
  })
const readEtag = Effect.promise(() => readFile(etagFile, "utf8").catch(() => undefined))
const readCacheText = Effect.promise(() => readFile(cacheFile, "utf8"))

const provided = <A, E>(state: Ref.Ref<MockState>, eff: Effect.Effect<A, E, ModelsDev.Service>) =>
  eff.pipe(Effect.provide(buildLayer(state)))

beforeEach(async () => {
  await rm(cacheFile, { force: true })
  await rm(etagFile, { force: true })
})

afterAll(async () => {
  await rm(cacheFile, { force: true })
  await rm(etagFile, { force: true })
})

const initialState: MockState = {
  body: JSON.stringify(fixture),
  status: 200,
  calls: [],
}

describe("ModelsDev Service", () => {
  it.live("get() returns providers from disk when cache file exists", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(result).toEqual(fixture)
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("get() returns empty catalog when disk empty, fetch disabled, and no bundled snapshot is injected", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(initialState)
      const result = yield* provided(
        state,
        ModelsDev.Service.use((s) => s.get()),
      )
      expect(result).toEqual({})
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("get() recovers from a corrupted cache file by fetching a fresh catalog", () =>
    Effect.gen(function* () {
      yield* writeCacheText("{")
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const result = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          Flag.OPENCODE_DISABLE_MODELS_FETCH = false
        }),
        () =>
          provided(
            state,
            ModelsDev.Service.use((s) => s.get()),
          ),
        () =>
          Effect.sync(() => {
            Flag.OPENCODE_DISABLE_MODELS_FETCH = true
          }),
      )
      expect(result).toEqual(fixture2)
      expect(yield* Effect.promise(() => readFile(cacheFile, "utf8"))).toBe(JSON.stringify(fixture2))
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
    }),
  )

  it.live("get() is single-flight under concurrent calls", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const results = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          return yield* Effect.all([svc.get(), svc.get(), svc.get(), svc.get(), svc.get()], {
            concurrency: "unbounded",
          })
        }),
      )
      for (const result of results) expect(result).toEqual(fixture)
    }),
  )

  it.live("get() caches across calls (later disk writes are ignored until invalidate)", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make(initialState)
      const first = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const a = yield* svc.get()
          // mutate disk between calls — cache should mask the change
          yield* writeCache(fixture2)
          const b = yield* svc.get()
          return { a, b }
        }),
      )
      expect(first.a).toEqual(fixture)
      expect(first.b).toEqual(fixture)
    }),
  )

  it.live("refresh(true) fetches via HttpClient and updates the cache", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const result = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          const before = yield* svc.get()
          yield* svc.refresh(true)
          const after = yield* svc.get()
          return { before, after }
        }),
      )
      expect(result.before).toEqual(fixture)
      expect(result.after).toEqual(fixture2)
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
      expect(final.calls[0].url).toContain("/api.json")
      expect(final.calls[0].userAgent).toContain("/cli")
    }),
  )

  it.live("refresh(false) skips fetch when on-disk file is fresh", () =>
    Effect.gen(function* () {
      // Fresh: mtime within the 5-minute TTL.
      yield* writeCache(fixture, Date.now() - 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      yield* provided(
        state,
        ModelsDev.Service.use((s) => s.refresh(false)),
      )
      const final = yield* Ref.get(state)
      expect(final.calls).toEqual([])
    }),
  )

  it.live("refresh(false) fetches when on-disk file is stale", () =>
    Effect.gen(function* () {
      // Stale: mtime 10 minutes ago, beyond the 5-minute TTL.
      yield* writeCache(fixture, Date.now() - 10 * 60 * 1000)
      const state = yield* Ref.make({ ...initialState, body: JSON.stringify(fixture2) })
      const after = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          yield* svc.refresh(false)
          return yield* svc.get()
        }),
      )
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBe(1)
      expect(after).toEqual(fixture2)
    }),
  )

  it.live("refresh swallows HTTP errors and leaves cache intact", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture)
      const state = yield* Ref.make({ ...initialState, status: 500, body: "boom" })
      const result = yield* provided(
        state,
        Effect.gen(function* () {
          const svc = yield* ModelsDev.Service
          yield* svc.refresh(true)
          return yield* svc.get()
        }),
      )
      expect(result).toEqual(fixture)
      // retryTransient retries 5xx, so calls may be > 1.
      const final = yield* Ref.get(state)
      expect(final.calls.length).toBeGreaterThanOrEqual(1)
    }),
  )
})

// The catalogue is about 700 KB on the wire and 6.8 MB unpacked, and every start used to download it again once the
// cache was five minutes old. praex.ai answers 304 to a request that names the ETag it last sent.
describe("ModelsDev catalogue revalidation", () => {
  const stale = () => Date.now() - 10 * 60 * 1000
  const refreshOnce = (state: Ref.Ref<MockState>, force = false) =>
    provided(
      state,
      ModelsDev.Service.use((s) => s.refresh(force)),
    )

  // ModelsDev and the event service it publishes to, as one instance, so a test can listen.
  const withEvents = (state: Ref.Ref<MockState>) =>
    Layer.fresh(ModelsDev.layer).pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, makeMockClient(state))),
      Layer.provide(FSUtil.defaultLayer),
      Layer.provideMerge(EventV2.defaultLayer),
    )
  const refreshEvents = (state: Ref.Ref<MockState>) =>
    Effect.gen(function* () {
      const seen = yield* Ref.make(0)
      const events = yield* EventV2.Service
      yield* events.subscribe(ModelsDev.Event.Refreshed).pipe(
        Stream.runForEach(() => Ref.update(seen, (n) => n + 1)),
        Effect.forkScoped,
      )
      yield* Effect.yieldNow
      yield* ModelsDev.Service.use((s) => s.refresh(false))
      yield* Effect.sleep("50 millis")
      return yield* Ref.get(seen)
    }).pipe(Effect.provide(withEvents(state)))

  it.live("an unchanged catalogue is not downloaded again: the stored ETag is sent and the cache is kept", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture, stale())
      yield* writeEtag('"v1"')
      const state = yield* Ref.make<MockState>({ ...initialState, body: JSON.stringify(fixture2), etag: '"v1"' })
      yield* refreshOnce(state)
      const final = yield* Ref.get(state)
      expect(final.calls.map((c) => c.ifNoneMatch)).toEqual(['"v1"'])
      expect(yield* readCacheText).toBe(JSON.stringify(fixture))
    }),
  )

  it.live("an unchanged catalogue counts as refreshed, so the next start within five minutes asks nothing", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture, stale())
      yield* writeEtag('"v1"')
      const state = yield* Ref.make<MockState>({ ...initialState, body: JSON.stringify(fixture2), etag: '"v1"' })
      yield* refreshOnce(state)
      expect(yield* readCacheText).toBe(JSON.stringify(fixture))
      const mtime = (yield* Effect.promise(() => stat(cacheFile))).mtimeMs
      expect(Date.now() - mtime).toBeLessThan(60 * 1000)
    }),
  )

  it.live("an unchanged catalogue publishes no refresh event", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture, stale())
      yield* writeEtag('"v1"')
      const state = yield* Ref.make<MockState>({ ...initialState, body: JSON.stringify(fixture2), etag: '"v1"' })
      expect(yield* refreshEvents(state)).toBe(0)
    }),
  )

  it.live("a changed catalogue still publishes the refresh event", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture, stale())
      yield* writeEtag('"v1"')
      const state = yield* Ref.make<MockState>({ ...initialState, body: JSON.stringify(fixture2), etag: '"v2"' })
      expect(yield* refreshEvents(state)).toBe(1)
    }),
  )

  it.live("a changed catalogue is downloaded and its ETag is stored for the next refresh", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture, stale())
      yield* writeEtag('"v1"')
      const state = yield* Ref.make<MockState>({ ...initialState, body: JSON.stringify(fixture2), etag: '"v2"' })
      yield* refreshOnce(state)
      const final = yield* Ref.get(state)
      expect(final.calls.map((c) => c.ifNoneMatch)).toEqual(['"v1"'])
      expect(yield* readCacheText).toBe(JSON.stringify(fixture2))
      expect(yield* readEtag).toBe('"v2"')
    }),
  )

  it.live("an answer without an ETag forgets the stored one", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture, stale())
      yield* writeEtag('"v1"')
      const state = yield* Ref.make<MockState>({ ...initialState, body: JSON.stringify(fixture2) })
      yield* refreshOnce(state)
      expect(yield* readCacheText).toBe(JSON.stringify(fixture2))
      expect(yield* readEtag).toBeUndefined()
    }),
  )

  it.live("a forced refresh downloads in full even when the stored ETag still matches", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture, stale())
      yield* writeEtag('"v1"')
      const state = yield* Ref.make<MockState>({ ...initialState, body: JSON.stringify(fixture2), etag: '"v1"' })
      yield* refreshOnce(state, true)
      const final = yield* Ref.get(state)
      expect(final.calls.map((c) => c.ifNoneMatch)).toEqual([null])
      expect(yield* readCacheText).toBe(JSON.stringify(fixture2))
    }),
  )

  it.live("a stored value that is not an ETag is never sent as a header", () =>
    Effect.gen(function* () {
      yield* writeCache(fixture, stale())
      yield* writeEtag('"v1"\r\nX-Injected: yes')
      const state = yield* Ref.make<MockState>({ ...initialState, body: JSON.stringify(fixture2), etag: '"v1"' })
      yield* refreshOnce(state)
      const final = yield* Ref.get(state)
      expect(final.calls.map((c) => c.ifNoneMatch)).toEqual([null])
      expect(yield* readCacheText).toBe(JSON.stringify(fixture2))
    }),
  )

  it.live("with the cache file gone, a stored ETag is not sent and the catalogue is downloaded", () =>
    Effect.gen(function* () {
      yield* writeEtag('"v1"')
      const state = yield* Ref.make<MockState>({ ...initialState, body: JSON.stringify(fixture2), etag: '"v1"' })
      yield* refreshOnce(state)
      const final = yield* Ref.get(state)
      expect(final.calls.map((c) => c.ifNoneMatch)).toEqual([null])
      expect(yield* readCacheText).toBe(JSON.stringify(fixture2))
    }),
  )
})
