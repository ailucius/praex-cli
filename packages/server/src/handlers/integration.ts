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
  if (yield* service.get(integrationID)) return
  return yield* new IntegrationNotFoundError({ integrationID, message: `Integration not found: ${integrationID}` })
})

// The attempt lookup. The core has no typed error for an unknown attempt: status dies with this text, and only for
// an id it does not know. Exactly that defect becomes the 404; any other failure keeps its logged 500.
const attemptStatus = (service: Integration.Interface, attemptID: Integration.AttemptID) =>
  service.attempt.status(attemptID).pipe(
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
          yield* requireIntegration(service, ctx.params.integrationID)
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
          yield* requireIntegration(service, ctx.params.integrationID)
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
          return yield* response(attemptStatus(service, ctx.params.attemptID))
        }),
      )
      .handle(
        "integration.attempt.complete",
        Effect.fn(function* (ctx) {
          const service = yield* Integration.Service
          yield* attemptStatus(service, ctx.params.attemptID)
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
