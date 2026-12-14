import path from "path"
import { Context, Duration, Effect, Layer, Option, Schedule, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { Global } from "./global"
import { Flag } from "./flag/flag"
import { Flock } from "./util/flock"
import { Hash } from "./util/hash"
import { FSUtil } from "./fs-util"
import { InstallationChannel, InstallationVersion } from "./installation/version"
import { EventV2 } from "./event"
import { LayerNode } from "./effect/layer-node"
import { httpClient } from "./effect/layer-node-platform"

export const CatalogModelStatus = Schema.Literals(["alpha", "beta", "deprecated"])
export type CatalogModelStatus = typeof CatalogModelStatus.Type

const USER_AGENT = `praex/${InstallationChannel}/${InstallationVersion}/${Flag.OPENCODE_CLIENT}`

const CostTier = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tier: Schema.Struct({
    type: Schema.Literal("context"),
    size: Schema.Finite,
  }),
})

const Cost = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tiers: Schema.optional(Schema.Array(CostTier)),
  context_over_200k: Schema.optional(
    Schema.Struct({
      input: Schema.Finite,
      output: Schema.Finite,
      cache_read: Schema.optional(Schema.Finite),
      cache_write: Schema.optional(Schema.Finite),
    }),
  ),
})

export const Model = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  family: Schema.optional(Schema.String),
  release_date: Schema.String,
  attachment: Schema.Boolean,
  reasoning: Schema.Boolean,
  temperature: Schema.Boolean,
  tool_call: Schema.Boolean,
  interleaved: Schema.optional(
    Schema.Union([
      Schema.Literal(true),
      Schema.Struct({
        field: Schema.Literals(["reasoning", "reasoning_content", "reasoning_details"]),
      }),
    ]),
  ),
  cost: Schema.optional(Cost),
  limit: Schema.Struct({
    context: Schema.Finite,
    input: Schema.optional(Schema.Finite),
    output: Schema.Finite,
  }),
  modalities: Schema.optional(
    Schema.Struct({
      input: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
      output: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
    }),
  ),
  experimental: Schema.optional(
    Schema.Struct({
      modes: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            cost: Schema.optional(Cost),
            provider: Schema.optional(
              Schema.Struct({
                body: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
                headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
  status: Schema.optional(CatalogModelStatus),
  provider: Schema.optional(
    Schema.Struct({ npm: Schema.optional(Schema.String), api: Schema.optional(Schema.String) }),
  ),
})
export type Model = Schema.Schema.Type<typeof Model>

export const Provider = Schema.Struct({
  api: Schema.optional(Schema.String),
  name: Schema.String,
  env: Schema.Array(Schema.String),
  id: Schema.String,
  npm: Schema.optional(Schema.String),
  models: Schema.Record(Schema.String, Model),
})

export type Provider = Schema.Schema.Type<typeof Provider>

export const Event = {
  Refreshed: EventV2.define({
    type: "models-dev.refreshed",
    schema: {},
  }),
}

declare const OPENCODE_MODELS_DEV: Record<string, Provider> | undefined

// An HTTP entity tag as a server sends it ("abc" or W/"abc"), or undefined for anything else. Checked before a
// value read from the cache folder goes into a request header, and before a server's value is stored.
const ENTITY_TAG = /^(?:W\/)?"[\x21\x23-\x7e]{0,200}"$/
export const entityTag = (value: string | undefined) => {
  const tag = value?.trim()
  return tag && ENTITY_TAG.test(tag) ? tag : undefined
}

export interface Interface {
  readonly get: () => Effect.Effect<Record<string, Provider>>
  readonly refresh: (force?: boolean) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelsDev") {}

export const MODELS_URL = "https://praex.ai/models"

// OpenCode's own paid gateways (Zen, Go). Praex never lists them or routes users to their billing.
export const HIDDEN_PROVIDERS: ReadonlySet<string> = new Set(["opencode", "opencode-go"])
const filtered = new WeakMap<object, Record<string, Provider>>()
export function withoutHidden(all: Record<string, Provider>): Record<string, Provider> {
  const hit = filtered.get(all)
  if (hit) return hit
  const out = Object.fromEntries(Object.entries(all).filter(([id]) => !HIDDEN_PROVIDERS.has(id)))
  filtered.set(all, out)
  return out
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const events = yield* EventV2.Service
    // 304 is the answer to a request that names the ETag of the catalogue already on disk.
    const http = HttpClient.filterStatus(
      (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({
          retryOn: "errors-and-responses",
          times: 2,
          schedule: Schedule.exponential(200).pipe(Schedule.jittered),
        }),
      ),
      (status) => (status >= 200 && status < 300) || status === 304,
    )

    // Praex serves the public model catalogue from its own site (praex.ai/models/api.json, a cached
    // mirror of models.dev), so the CLI never calls third-party hosts at startup. Same file format,
    // so an existing models.json cache stays valid; the bundled snapshot covers any outage.
    const source = Flag.OPENCODE_MODELS_URL || MODELS_URL
    const filepath = path.join(
      Global.Path.cache,
      source === MODELS_URL ? "models.json" : `models-${Hash.fast(source)}.json`,
    )
    // The ETag the server sent with the catalogue in filepath. The catalogue is about 700 KB on the wire and
    // 6.8 MB unpacked; with the tag a refresh of an unchanged catalogue costs one small request and no rewrite.
    const etagPath = `${filepath}.etag`
    const ttl = Duration.minutes(5)
    const lockKey = `models-dev:${filepath}`

    const fresh = Effect.fnUntraced(function* () {
      const stat = yield* fs.stat(filepath).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!stat) return false
      const mtime = Option.getOrElse(stat.mtime, () => new Date(0)).getTime()
      return Date.now() - mtime < Duration.toMillis(ttl)
    })

    // The catalogue, or undefined when the server says the one named by etag is still current.
    const fetchApi = Effect.fn("ModelsDev.fetchApi")(function* (etag?: string) {
      return yield* HttpClientRequest.get(`${source}/api.json`).pipe(
        HttpClientRequest.setHeader("User-Agent", USER_AGENT),
        (request) => (etag ? HttpClientRequest.setHeader(request, "If-None-Match", etag) : request),
        http.execute,
        Effect.flatMap((res) => {
          if (res.status !== 304)
            return res.text.pipe(Effect.map((text) => ({ text, etag: entityTag(res.headers["etag"]) })))
          if (etag) return Effect.succeed(undefined)
          return Effect.fail(new Error("The model catalogue answered 304 to a request that named no ETag"))
        }),
        Effect.timeout("10 seconds"),
      )
    })

    const loadFromDisk = fs.readJson(Flag.OPENCODE_MODELS_PATH ?? filepath).pipe(
      Effect.catch((error) => {
        if (
          Flag.OPENCODE_MODELS_PATH === undefined &&
          error._tag === "FileSystemError" &&
          error.method === "readJson"
        ) {
          return fs.remove(filepath, { force: true }).pipe(Effect.ignore, Effect.as(undefined))
        }
        return Effect.succeed(undefined)
      }),
      Effect.map((v) => v as Record<string, Provider> | undefined),
    )

    const loadSnapshot = Effect.sync(() =>
      typeof OPENCODE_MODELS_DEV === "undefined" ? undefined : OPENCODE_MODELS_DEV,
    )

    // The tag is dropped before the catalogue changes and written after it, so a stop in between leaves no tag (one
    // full download next time), never a tag for a catalogue that is not on disk.
    const store = Effect.fnUntraced(function* (text: string, etag: string | undefined) {
      yield* fs.remove(etagPath, { force: true }).pipe(Effect.ignore)
      const tempfile = `${filepath}.${process.pid}.${Date.now()}.tmp`
      yield* fs.writeWithDirs(tempfile, text).pipe(
        Effect.andThen(fs.rename(tempfile, filepath)),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* fs.remove(tempfile, { force: true }).pipe(Effect.ignore)
            return yield* Effect.fail(error)
          }),
        ),
      )
      if (etag) yield* fs.writeWithDirs(etagPath, etag).pipe(Effect.ignore)
    })

    const fetchAndWrite = Effect.fn("ModelsDev.fetchAndWrite")(function* () {
      const answer = yield* fetchApi()
      if (!answer) return yield* Effect.fail(new Error("The model catalogue answered without a body"))
      yield* store(answer.text, answer.etag)
      return answer.text
    })

    // Asks only whether the catalogue on disk is still current. False: it is, and the file now counts as fresh.
    // True: a new catalogue was downloaded and written. The stored tag describes the stored file, so it is sent
    // only while that file is there.
    const revalidate = Effect.fn("ModelsDev.revalidate")(function* () {
      const known = (yield* fs.existsSafe(filepath))
        ? entityTag(yield* fs.readFileStringSafe(etagPath).pipe(Effect.catch(() => Effect.succeed(undefined))))
        : undefined
      const answer = yield* fetchApi(known)
      if (answer) {
        yield* store(answer.text, answer.etag)
        return true
      }
      const now = new Date()
      yield* fs.utimes(filepath, now, now)
      return false
    })

    const populate = Effect.gen(function* () {
      const fromDisk = yield* loadFromDisk
      if (fromDisk) return fromDisk
      const snapshot = yield* loadSnapshot
      if (snapshot) return snapshot
      if (Flag.OPENCODE_DISABLE_MODELS_FETCH) return {}
      // Flock is cross-process: concurrent opencode CLIs can race on this cache file.
      const text = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          return yield* fetchAndWrite()
        }),
      )
      return JSON.parse(text) as Record<string, Provider>
    }).pipe(Effect.withSpan("ModelsDev.populate"), Effect.orDie)

    const [cachedGet, invalidate] = yield* Effect.cachedInvalidateWithTTL(populate, Duration.infinity)

    const get = (): Effect.Effect<Record<string, Provider>> => cachedGet.pipe(Effect.map(withoutHidden))

    const refresh = Effect.fn("ModelsDev.refresh")(function* (force = false) {
      if (!force && (yield* fresh())) return
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          // Re-check under the lock: another process may have refreshed between
          // our outer check and lock acquisition.
          if (!force && (yield* fresh())) return
          // A forced refresh always downloads in full; an ordinary one first asks whether anything changed.
          const changed = force ? yield* fetchAndWrite().pipe(Effect.as(true)) : yield* revalidate()
          if (!changed) return
          yield* invalidate
          yield* events.publish(Event.Refreshed, {})
        }),
      ).pipe(
        Effect.tapCause((cause) => Effect.logError("Failed to refresh the model catalogue", { cause: cause })),
        Effect.ignore,
      )
    })

    if (!Flag.OPENCODE_DISABLE_MODELS_FETCH && !process.argv.includes("--get-yargs-completions")) {
      // Schedule.spaced runs the effect once, then waits between completions.
      yield* Effect.forkScoped(refresh().pipe(Effect.repeat(Schedule.spaced("60 minutes")), Effect.ignore))
    }

    return Service.of({ get, refresh })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(FSUtil.defaultLayer),
  Layer.provide(EventV2.defaultLayer),
)
export const node = LayerNode.make(layer, [FSUtil.node, EventV2.node, httpClient])

export * as ModelsDev from "./models-dev"
