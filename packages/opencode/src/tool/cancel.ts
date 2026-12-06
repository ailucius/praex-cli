// 6 Dec (upstream #68207, ported): the model had no way to stop background work it started. A background subagent ran
// to the end (only the user could stop it), and a background command needed a hand-typed kill. cancel({ ids }) stops
// either, but only work the calling session started. One line per id is the result.
import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import DESCRIPTION from "./cancel.txt"
import { BackgroundJob } from "@/background/job"
import * as Background from "./shell/background"

export const Parameters = Schema.Struct({
  ids: Schema.mutable(Schema.Array(Schema.String)).annotate({
    description: "Ids of the background work to stop: task ids of background subagents, pids of background commands",
  }),
})

type Outcome = "cancelled" | "finished" | "already_cancelled" | "not_found"
type Metadata = { results: { id: string; outcome: Outcome }[] }

const PID = /^(?:pid\s*[:=]?\s*)?(\d+)$/i

export function line(id: string, outcome: Outcome) {
  if (outcome === "cancelled") return `Cancelled ${id}.`
  if (outcome === "finished") return `${id} had already finished.`
  if (outcome === "already_cancelled") return `${id} was already cancelled.`
  return `No running background work with id ${id}.`
}

export const CancelTool = Tool.define<typeof Parameters, Metadata, BackgroundJob.Service>(
  "cancel",
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service

    const one = Effect.fn("CancelTool.one")(function* (id: string, sessionID: string) {
      const pid = PID.exec(id)?.[1]
      if (pid) return Background.stop(Number(pid), sessionID) ? ("cancelled" as const) : ("not_found" as const)

      const job = yield* background.get(id)
      // only subagents this session started (task jobs carry parentSessionId)
      if (!job || job.metadata?.parentSessionId !== sessionID) return "not_found" as const
      if (job.status === "completed" || job.status === "error") return "finished" as const
      if (job.status === "cancelled") return "already_cancelled" as const
      // a running subagent the caller is still waiting on is not background work
      if (job.metadata?.background !== true) return "not_found" as const
      const after = yield* background.cancel(id)
      if (after?.status === "completed" || after?.status === "error") return "finished" as const
      return "cancelled" as const
    })

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const ids = [...new Set(params.ids.map((id) => id.trim()).filter(Boolean))]
          if (ids.length === 0)
            return { title: "Nothing to cancel", output: "Give at least one id to cancel.", metadata: { results: [] } }
          const results: Metadata["results"] = []
          for (const id of ids) results.push({ id, outcome: yield* one(id, ctx.sessionID) })
          const done = results.filter((r) => r.outcome === "cancelled").length
          return {
            title: done === 1 ? "Cancelled 1" : `Cancelled ${done}`,
            output: results.map((r) => line(r.id, r.outcome)).join("\n"),
            metadata: { results },
          }
        }),
    } satisfies Tool.DefWithoutID<typeof Parameters, Metadata>
  }),
)
