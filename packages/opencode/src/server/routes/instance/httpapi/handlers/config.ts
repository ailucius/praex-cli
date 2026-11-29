import { Config } from "@/config/config"
import { ConfigTrust } from "@/config/trust"
import { Provider } from "@/provider/provider"
import * as InstanceState from "@/effect/instance-state"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import { markInstanceForDisposal } from "../lifecycle"

export const configHandlers = HttpApiBuilder.group(InstanceHttpApi, "config", (handlers) =>
  Effect.gen(function* () {
    const providerSvc = yield* Provider.Service
    const configSvc = yield* Config.Service

    const get = Effect.fn("ConfigHttpApi.get")(function* () {
      return yield* configSvc.get()
    })

    const update = Effect.fn("ConfigHttpApi.update")(function* (ctx) {
      yield* configSvc.update(ctx.payload)
      yield* markInstanceForDisposal(yield* InstanceState.context)
      return ctx.payload
    })

    const providers = Effect.fn("ConfigHttpApi.providers")(function* () {
      const providers = yield* providerSvc.list()
      return {
        providers: Object.values(providers).map(Provider.toPublicInfo),
        default: Provider.defaultModelIDs(providers),
      }
    })

    const trust = Effect.fn("ConfigHttpApi.trust")(function* () {
      return yield* configSvc.trust()
    })

    // Saves the choice for the canonical root. When it changes what loads, the instance is disposed after the
    // response so the next request reloads config, plugins, MCP servers and tools with the new choice.
    const trustDecide = Effect.fn("ConfigHttpApi.trustDecide")(function* (ctx: { payload: { trust: boolean } }) {
      const current = yield* configSvc.trust()
      ConfigTrust.remember(current.root, ctx.payload.trust)
      const next = ConfigTrust.decide(current.root, current.items)
      if (next.status !== current.status) yield* markInstanceForDisposal(yield* InstanceState.context)
      return next
    })

    return handlers
      .handle("get", get)
      .handle("update", update)
      .handle("trust", trust)
      .handle("trustDecide", trustDecide)
      .handle("providers", providers)
  }),
)
