import { Effect, Schema } from "effect"
import * as Tool from "./tool"

export const Parameters = Schema.Struct({
  tool: Schema.String,
  error: Schema.String,
})

// A sentence that already says what happened (an unknown tool name, a call that was cut short) is passed on as it
// is; a validator's message gets a lead-in that names the arguments as the problem.
export const output = (error: string) =>
  error.startsWith("There is no tool named") || error.startsWith("The call to ")
    ? error
    : `The arguments provided to the tool are invalid: ${error}`

export const InvalidTool = Tool.define(
  "invalid",
  Effect.succeed({
    description: "Do not use",
    parameters: Parameters,
    execute: (params: { tool: string; error: string }) =>
      Effect.succeed({
        title: "Invalid Tool",
        output: output(params.error),
        metadata: {},
      }),
  }),
)
