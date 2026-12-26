import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { Advisor } from "@/session/advisor"
import type { TaskPromptOps } from "./task"
import DESCRIPTION from "./advisor.txt"

export const Parameters = Schema.Struct({
  question: Schema.optional(Schema.String).annotate({
    description: "What you want advice on, in one or two sentences. Leave it out for a general check of your work.",
  }),
})

type Metadata = { model?: string; cost?: number; tokens?: { input: number; output: number } }

export const AdvisorTool = Tool.define<typeof Parameters, Metadata, never>(
  Advisor.TOOL_ID,
  Effect.succeed({
    description: DESCRIPTION,
    parameters: Parameters,
    execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
      Effect.gen(function* () {
        if (Advisor.used(ctx.messages) >= Advisor.MAX_PER_REQUEST)
          return {
            title: "No advice left",
            output: `You already asked ${Advisor.MAX_PER_REQUEST} times for this request. Go on with what you know.`,
            metadata: {},
          }
        const ops = ctx.extra?.promptOps as TaskPromptOps | undefined
        if (!ops?.advise) return yield* Effect.fail(new Error("The advisor is not available here."))
        const answer = yield* ops.advise({
          sessionID: ctx.sessionID,
          messages: ctx.messages,
          question: params.question,
          abort: ctx.abort,
        })
        return {
          title: params.question?.trim().slice(0, 80) || "Advice on the work so far",
          output: answer.text,
          metadata: { model: answer.model, cost: answer.cost, tokens: answer.tokens },
        }
      }).pipe(Effect.orDie),
  }),
)
