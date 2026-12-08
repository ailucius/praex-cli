import { Integration } from "@opencode-ai/core/integration"
import { Cause, Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/unstable/httpapi"
import { Api } from "../api"
import { IntegrationAttemptNotFoundError, IntegrationNotFoundError, InvalidRequestError } from "../errors"
import { response } from "../groups/location"

const authorize = <A, R>(effect: Effect.Effect<A, Integration.AuthorizationError, R>) =>
  effect.pipe(
    Effect.mapError(
      () =>
        new InvalidRequestError({
          message: "Authentication failed",
          kind: "integration_authorization",
        }),
    ),
  )

// The core's connect methods die on an integration they do not know, so look it up before connecting.
const requireIntegration = Effect.fnUntraced(function* (service: Integration.Interface, integrationID: Integration.ID) {
  const integration = yield* service.get(integrationID)
  if (integration) return integration
  return yield* new IntegrationNotFoundError({ integrationID, message: `Integration not found: ${integrationID}` })
})

// The core has no typed error for an unknown attempt: status and complete die with this text, and only for an id
// they do not know. Exactly that defect becomes the 404; any other failure keeps its logged 500. Catching it on the
// call itself, not in a lookup before it, also covers an attempt that is cancelled or expires in between.
const attemptFound =
  (attemptID: Integration.AttemptID) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchCauseIf(
        (cause) =>
          cause.reasons.some(
            (reason) => Cause.isDieReason(reason) && reason.defect === `OAuth attempt not found: ${attemptID}`,
          ),
        () =>
          Effect.fail(
            new IntegrationAttemptNotFoundError({ attemptID, message: `Integration attempt not found: ${attemptID}` }),
          ),
      ),
    )

export const IntegrationHandler = HttpApiBuilder.group(Api, "server.integration", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "integration.list",
        Effect.fn(function* () {
          const service = yield* Integration.Service
          return yield* response(service.list())
        }),
      )
      .handle(
        "integration.get",
        Effect.fn(function* (ctx) {
          const service = yield* Integration.Service
          return yield* response(service.get(ctx.params.integrationID))
        }),
      )
      .handle(
        "integration.connect.key",
        Effect.fn(function* (ctx) {
          const service = yield* Integration.Service
          const integration = yield* requireIntegration(service, ctx.params.integrationID)
          // The core also dies on an integration that takes no key, so look for a key method too.
          if (!integration.methods.some((method) => method.type === "key")) {
            return yield* new InvalidRequestError({
              message: `No key method for integration: ${ctx.params.integrationID}`,
              kind: "integration_method",
            })
          }
          yield* authorize(
            service.connection.key({
              integrationID: ctx.params.integrationID,
              key: ctx.payload.key,
              label: ctx.payload.label,
            }),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "integration.connect.oauth",
        Effect.fn(function* (ctx) {
          const service = yield* Integration.Service
          const integration = yield* requireIntegration(service, ctx.params.integrationID)
          // The core also dies on an OAuth method the integration does not have, so look the method up too.
          if (!integration.methods.some((method) => method.type === "oauth" && method.id === ctx.payload.methodID)) {
            return yield* new InvalidRequestError({
              message: `Unknown OAuth method: ${ctx.payload.methodID}`,
              kind: "integration_method",
            })
          }
          return yield* response(
            authorize(
              service.connection.oauth({
                integrationID: ctx.params.integrationID,
                methodID: ctx.payload.methodID,
                inputs: ctx.payload.inputs,
                label: ctx.payload.label,
              }),
            ),
          )
        }),
      )
      .handle(
        "integration.attempt.status",
        Effect.fn(function* (ctx) {
          const service = yield* Integration.Service
          return yield* response(service.attempt.status(ctx.params.attemptID).pipe(attemptFound(ctx.params.attemptID)))
        }),
      )
      .handle(
        "integration.attempt.complete",
        Effect.fn(function* (ctx) {
          const service = yield* Integration.Service
          yield* service.attempt.complete({ attemptID: ctx.params.attemptID, code: ctx.payload.code }).pipe(
            Effect.mapError(
              (error) =>
                new InvalidRequestError({
                  message:
                    error._tag === "Integration.CodeRequired"
                      ? "Authorization code is required"
                      : "Authentication failed",
                  kind:
                    error._tag === "Integration.CodeRequired"
                      ? "integration_code_required"
                      : "integration_authorization",
                }),
            ),
            attemptFound(ctx.params.attemptID),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "integration.attempt.cancel",
        Effect.fn(function* (ctx) {
          const service = yield* Integration.Service
          yield* service.attempt.cancel(ctx.params.attemptID)
          return HttpApiSchema.NoContent.make()
        }),
      )
  }),
)
