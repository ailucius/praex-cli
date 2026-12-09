export * as ServerAuth from "./auth"

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { Config as EffectConfig, Context, Effect, Layer, Option, Redacted } from "effect"

export type Credentials = {
  password?: string
  username?: string
}

export type DecodedCredentials = {
  readonly username: string
  readonly password: Redacted.Redacted
}

export type Info = {
  readonly password: Option.Option<string>
  readonly username: string
}

export class Config extends Context.Service<Config, Info>()("@opencode/ServerAuthConfig") {
  static layer(input: Info) {
    return Layer.succeed(this, this.of(input))
  }

  static get defaultLayer() {
    return Layer.effect(
      this,
      Effect.gen(function* () {
        return Config.of(
          yield* EffectConfig.all({
            password: EffectConfig.string("OPENCODE_SERVER_PASSWORD").pipe(EffectConfig.option),
            username: EffectConfig.string("OPENCODE_SERVER_USERNAME").pipe(EffectConfig.withDefault("opencode")),
          }),
        )
      }),
    )
  }
}

export function required(config: Info) {
  return Option.isSome(config.password) && config.password.value !== ""
}

// The Praex server's Config (same service key, packages/opencode/src/server/auth.ts) defaults the username to
// "praex", and the pre-rename "opencode" still signs in with the right password. This is the one rule for every
// route: the legacy routes re-export it, so a client that signs in on one set of routes signs in on the other.
const DEFAULT_USERNAME = "praex"
const LEGACY_USERNAME = "opencode"

// A random key for this process only. Both sides are MACed under it, so the two fixed-length values compared
// below reveal nothing about either string and cannot be computed ahead of time.
const compareKey = randomBytes(32)

// Compares fixed-length MACs in constant time, so neither the content nor the length of the secret leaks
// through response timing. The MACs cover the UTF-16 code units, so the answer matches === for every string.
// This is a comparison, not password storage: nothing here is kept or reused.
export function safeEqual(a: string, b: string) {
  const mac = (value: string) => createHmac("sha256", compareKey).update(value, "utf16le").digest()
  return timingSafeEqual(mac(a), mac(b))
}

export function authorized(credentials: DecodedCredentials, config: Info) {
  return (
    Option.isSome(config.password) &&
    (credentials.username === config.username ||
      (config.username === DEFAULT_USERNAME && credentials.username === LEGACY_USERNAME)) &&
    safeEqual(Redacted.value(credentials.password), config.password.value)
  )
}

export function header(credentials?: Credentials) {
  const password = credentials?.password ?? process.env.OPENCODE_SERVER_PASSWORD
  if (!password) return undefined

  return `Basic ${Buffer.from(`${credentials?.username ?? process.env.OPENCODE_SERVER_USERNAME ?? "opencode"}:${password}`).toString("base64")}`
}

export function headers(credentials?: Credentials) {
  const authorization = header(credentials)
  if (!authorization) return undefined
  return { Authorization: authorization }
}
