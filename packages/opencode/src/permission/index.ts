import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { InstanceState } from "@/effect/instance-state"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import { Deferred, Effect, Layer, Context } from "effect"
import os from "os"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { EventV2Bridge } from "@/event-v2-bridge"
import { EventV2 } from "@opencode-ai/core/event"
import { PermissionDiff } from "./diff"
import { Guard } from "./guard"
import { ReadOnly } from "./readonly"
import { Fence } from "@/tool/fence"
import { PermissionSaved } from "@opencode-ai/core/permission/saved"
import { Database } from "@opencode-ai/core/database/database"

// Both flags are for this service alone, so the asked event has no use for them.
const { quiet: _quiet, fenced: _fenced, ...asked } = PermissionV1.Request.fields

export const Event = {
  Asked: EventV2.define({ type: "permission.asked", schema: asked }),
  Replied: EventV2.define({
    type: "permission.replied",
    schema: {
      sessionID: PermissionV1.Request.fields.sessionID,
      requestID: PermissionV1.ID,
      reply: PermissionV1.Reply,
    },
  }),
}

export type SavedRule = { id: string; permission: string; pattern: string }

export interface Interface {
  readonly ask: (input: PermissionV1.AskInput) => Effect.Effect<void, PermissionV1.Error>
  readonly reply: (input: PermissionV1.ReplyInput) => Effect.Effect<void, PermissionV1.NotFoundError>
  readonly list: () => Effect.Effect<ReadonlyArray<PermissionV1.Request>>
  /** "Allow always" rules saved for this project (10-22). */
  readonly saved: () => Effect.Effect<ReadonlyArray<SavedRule>>
  readonly forget: (id: string) => Effect.Effect<void>
}

interface PendingEntry {
  info: PermissionV1.Request
  deferred: Deferred.Deferred<void, PermissionV1.RejectedError | PermissionV1.CorrectedError>
}

interface State {
  pending: Map<PermissionV1.ID, PendingEntry>
  approved: PermissionV1.Rule[]
  // 10-22: "Allow always" used to last until Praex restarted. It is now saved for the project (the
  // permission table, keyed by project) and read back here. Edits stay for this run, like Claude Code's
  // "allow edits this session"; a folder outside git (the shared "global" project) keeps them in memory.
  // The destructive-action guard reads only "destructive" rules, which are never saved, so it still
  // asks for `git push --force` even under a saved `git push *`.
  saved: PermissionV1.Rule[]
  projectID: string
}

// 27 Dec: desktop control asks in every mode. Here "Allow always" means one application until Praex restarts, and a
// request that offers none (a Send button, a screenshot) is asked about even in an application the user has allowed.
const DESKTOP = new Set(["desktop", "desktop_act"])

const NOT_SAVED = new Set(["edit", "browser", "browser_act", "desktop", "desktop_act", Guard.ID, ReadOnly.ID])

export function evaluate(permission: string, pattern: string, ...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule {
  return (
    rulesets
      .flat()
      .findLast((rule) => Wildcard.match(permission, rule.permission) && Wildcard.match(pattern, rule.pattern)) ?? {
      action: "ask",
      permission,
      pattern: "*",
    }
  )
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Permission") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const store = yield* PermissionSaved.Service
    const savedRules = (projectID: string) =>
      store.list({ projectID: projectID as never }).pipe(
        Effect.map((rows) =>
          rows
            .filter((row) => !NOT_SAVED.has(row.action))
            .map((row): PermissionV1.Rule => ({ permission: row.action, pattern: row.resource, action: "allow" })),
        ),
      )
    const state = yield* InstanceState.make<State>(
      Effect.fn("Permission.state")(function* (ctx) {
        const projectID = ctx.project.id
        const state: State = {
          pending: new Map<PermissionV1.ID, PendingEntry>(),
          approved: [],
          saved: projectID === "global" ? [] : yield* savedRules(projectID),
          projectID,
        }

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const item of state.pending.values()) {
              yield* Deferred.fail(item.deferred, new PermissionV1.RejectedError())
            }
            state.pending.clear()
          }),
        )

        return state
      }),
    )

    const ask = Effect.fn("Permission.ask")(function* (input: PermissionV1.AskInput) {
      const { approved: all, pending, saved } = yield* InstanceState.get(state)
      const { ruleset, quiet, fenced, ...request } = input
      const desktop = DESKTOP.has(request.permission)
      const approved = desktop && !request.always.length ? [] : all
      const allowed =
        desktop &&
        request.patterns.every((pattern) =>
          approved.some((rule) => rule.permission === request.permission && rule.pattern === pattern),
        )
      let needsAsk = false

      for (const pattern of request.patterns) {
        // 10-28: a deny in the agent, config or session rules holds even after an earlier "Allow always" (an edit
        // approved in build mode no longer lets the plan agent edit)
        const own = evaluate(request.permission, pattern, ruleset)
        const rule = own.action === "deny" ? own : evaluate(request.permission, pattern, ruleset, saved, approved)
        yield* Effect.logInfo("evaluated", { permission: request.permission, pattern, action: rule })
        if (rule.action === "deny") {
          return yield* new PermissionV1.DeniedError({
            ruleset: ruleset.filter((rule) => Wildcard.match(request.permission, rule.permission)),
          })
        }
        if (rule.action === "allow") continue
        // The fence answers a blanket question (manual mode's); one written for certain commands is the user's own.
        if (fenced && rule.pattern === "*") continue
        needsAsk = true
      }

      // 10 Dec: a scheduled run's session (an "outward" deny, see ./guard outward) is refused commands that reach
      // outside the machine in any wrapped form, whatever allows them above.
      if (Guard.outward(request, ruleset)) {
        return yield* new PermissionV1.DeniedError({ ruleset: ruleset.filter((rule) => rule.permission === Guard.OUTWARD_ID) })
      }

      // A run with nobody to ask stays in the fence (see ../tool/fence), whatever allows the command above.
      if (request.permission === "bash" && request.metadata?.outside === true) {
        const stay = ruleset.filter((rule) => rule.permission === Fence.STAY.permission && rule.action === "deny")
        if (stay.length) return yield* new PermissionV1.DeniedError({ ruleset: stay })
      }

      // Read-only shell commands (see ./readonly) run without asking when a "readonly" allow rule is set
      // (the TUI's manual mode). The guard below still has the last word.
      if (needsAsk && (yield* ReadOnly.evaluate(request, ruleset, approved))) needsAsk = false

      // Destructive-action guard (see ./guard): only sessions or configs with a "destructive"
      // rule use it. A flagged call asks even when its tool is allowed, with a one-line reason.
      // Auto-executed config file edits also pass metadata.guard from the edit tools so they
      // always ask unless an explicit destructive rule overrides them.
      const guarded = yield* Guard.evaluate(request, ruleset, approved)
      if (guarded?.action === "deny") {
        return yield* new PermissionV1.DeniedError({ ruleset: ruleset.filter((rule) => rule.permission === Guard.ID) })
      }
      const explicitEditGuard =
        request.permission === "edit" && typeof request.metadata?.guard === "string" && request.metadata.guard
          ? request.metadata.guard
          : undefined
      if (guarded?.action === "ask") needsAsk ||= !allowed
      else if (explicitEditGuard && guarded?.action !== "allow") needsAsk = true

      if (!needsAsk) return
      // A quiet request (the test browser Praex starts itself) runs where it would ask: the denies above are its only
      // check. Nothing is published and nothing waits for an answer.
      if (quiet) return

      const id = request.id ?? PermissionV1.ID.ascending()
      const info: PermissionV1.Request = {
        id,
        sessionID: request.sessionID,
        permission: request.permission,
        patterns: request.patterns,
        // The proposed change rides along so clients can show it before approval, capped in size.
        metadata: {
          ...(request.permission === "edit" ? PermissionDiff.metadata(request.metadata) : request.metadata),
          ...(guarded?.action === "ask" ? { guard: guarded.reason } : {}),
        },
        always: request.always,
        tool: request.tool,
      }
      yield* Effect.logInfo("asking", { id, permission: info.permission, patterns: info.patterns })

      const deferred = yield* Deferred.make<void, PermissionV1.RejectedError | PermissionV1.CorrectedError>()
      pending.set(id, { info, deferred })
      yield* events.publish(Event.Asked, info)
      return yield* Effect.ensuring(
        Deferred.await(deferred),
        Effect.sync(() => {
          pending.delete(id)
        }),
      )
    })

    const reply = Effect.fn("Permission.reply")(function* (input: PermissionV1.ReplyInput) {
      const current = yield* InstanceState.get(state)
      const { approved, pending } = current
      const existing = pending.get(input.requestID)
      if (!existing) return yield* new PermissionV1.NotFoundError({ requestID: input.requestID })

      pending.delete(input.requestID)
      yield* events.publish(Event.Replied, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        reply: input.reply,
      })

      if (input.reply === "reject") {
        yield* Deferred.fail(
          existing.deferred,
          input.message
            ? new PermissionV1.CorrectedError({ feedback: input.message })
            : new PermissionV1.RejectedError(),
        )

        for (const [id, item] of pending.entries()) {
          if (item.info.sessionID !== existing.info.sessionID) continue
          pending.delete(id)
          yield* events.publish(Event.Replied, {
            sessionID: item.info.sessionID,
            requestID: item.info.id,
            reply: "reject",
          })
          yield* Deferred.fail(item.deferred, new PermissionV1.RejectedError())
        }
        return
      }

      yield* Deferred.succeed(existing.deferred, undefined)
      if (input.reply === "once") return

      for (const pattern of existing.info.always) {
        approved.push({
          permission: existing.info.permission,
          pattern,
          action: "allow",
        })
      }
      if (current.projectID !== "global" && !NOT_SAVED.has(existing.info.permission) && existing.info.always.length) {
        yield* store.add({
          projectID: current.projectID as never,
          action: existing.info.permission,
          resources: existing.info.always,
        })
        current.saved = yield* savedRules(current.projectID)
      }

      for (const [id, item] of pending.entries()) {
        if (item.info.sessionID !== existing.info.sessionID) continue
        // 10-24 (audit C06): an "always" for one request never answers a request the guard flagged
        if (item.info.metadata?.guard) continue
        const ok = item.info.patterns.every(
          (pattern) => evaluate(item.info.permission, pattern, approved).action === "allow",
        )
        if (!ok) continue
        pending.delete(id)
        yield* events.publish(Event.Replied, {
          sessionID: item.info.sessionID,
          requestID: item.info.id,
          reply: "always",
        })
        yield* Deferred.succeed(item.deferred, undefined)
      }
    })

    const list = Effect.fn("Permission.list")(function* () {
      const pending = (yield* InstanceState.get(state)).pending
      return Array.from(pending.values(), (item) => item.info)
    })

    const saved = Effect.fn("Permission.saved")(function* () {
      const current = yield* InstanceState.get(state)
      if (current.projectID === "global") return []
      const rows = yield* store.list({ projectID: current.projectID as never })
      return rows
        .filter((row) => !NOT_SAVED.has(row.action))
        .map((row): SavedRule => ({ id: row.id, permission: row.action, pattern: row.resource }))
    })

    const forget = Effect.fn("Permission.forget")(function* (id: string) {
      const current = yield* InstanceState.get(state)
      const rows = yield* store.list({ projectID: current.projectID as never })
      // only this project's rules
      if (!rows.some((row) => row.id === id)) return
      yield* store.remove(id as never)
      current.saved = yield* savedRules(current.projectID)
    })

    return Service.of({ ask, reply, list, saved, forget })
  }),
)

function expand(pattern: string): string {
  if (pattern.startsWith("~/")) return os.homedir() + pattern.slice(1)
  if (pattern === "~") return os.homedir()
  if (pattern.startsWith("$HOME/")) return os.homedir() + pattern.slice(5)
  if (pattern.startsWith("$HOME")) return os.homedir() + pattern.slice(5)
  return pattern
}

export function fromConfig(permission: ConfigPermissionV1.Info) {
  const ruleset: PermissionV1.Rule[] = []
  for (const [key, value] of Object.entries(permission)) {
    if (typeof value === "string") {
      ruleset.push({ permission: key, action: value, pattern: "*" })
      continue
    }
    ruleset.push(
      ...Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern: expand(pattern), action })),
    )
  }
  return ruleset
}

export function merge(...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule[] {
  return rulesets.flat()
}

// 10-28: an agent's rules followed by the session's (the TUI's manual/auto mode). Matching is last-wins, so auto mode's
// blanket allow used to lift an agent's own limits: the plan agent could edit any file. Every permission the agent
// denies gets all of its rules for that permission again after the session's, so the deny holds and so do its
// exceptions (the plan agent may still write its plan file). A deny the agent itself lifts with a later "*" rule (the
// build agent allows question) is not a limit and is left alone; so are the session's asks and allows everywhere else.
//
// 25 Nov: an agent that denies everything and then opens named tools ("*": deny, then bash: allow; Chat, Cowork and
// the explore subagent are written this way) lost every tool as soon as its session carried one rule: only the rules
// whose permission is exactly "*" went back after the session's, so "*": deny came after the agent's own allows and
// won. The desktop app creates every session with the destructive-action guard rule and every subagent session
// carries a deny, so Chat was sent no tools at all (an MCP exception such as "mcp_*": deny, "mcp_docs_*": allow was
// lost the same way). A rule that opens a permission inside a wildcard deny the agent keeps now goes back too, in the
// agent's order, followed by the session's rules narrowed to what it opens: inside the opening a mode's ask, the web
// search switch and auto mode's allow apply as they do for any agent; outside it the agent's deny stays the last word.
//
// 29 Nov (audit 14 P1-CLI-NEW-01): the agent's allow and ask rules of a permission it limits used to go back after
// the session's as they were. A config with a broad allow and a narrow deny on one tool (bash: { "*": "allow",
// "rm -rf *": "deny" }, from the user's own config or a project's praex.json) therefore put "*": allow after manual
// mode's ask, and the tool ran with no prompt in manual mode; a session deny (the web search switch) was lost the same
// way. Every non-deny rule that goes back is now followed by the session's rules cut down to it, the same as a rule
// that opens a wildcard deny: inside it the mode decides (manual asks, auto allows), and only the agent's denies are
// the last word. So the plan agent asks before writing its plan file in manual mode, and still writes it in auto.
export function withSession(agent: PermissionV1.Ruleset, session: PermissionV1.Ruleset = []): PermissionV1.Rule[] {
  if (!session.length) return [...agent]
  const limited = new Set<string>()
  agent.forEach((rule, i) => {
    if (rule.action !== "deny") return
    const lifted = agent
      .slice(i + 1)
      .some((later) => later.permission === rule.permission && later.pattern === "*" && later.action !== "deny")
    if (!lifted) limited.add(rule.permission)
  })
  return [
    ...agent,
    ...session,
    ...agent.flatMap((rule, i): PermissionV1.Rule[] => {
      const opens =
        limited.has(rule.permission) ||
        agent
          .slice(0, i)
          .some(
            (earlier) =>
              earlier.action === "deny" &&
              limited.has(earlier.permission) &&
              Wildcard.match(rule.permission, earlier.permission),
          )
      if (!opens) return []
      if (rule.action === "deny") return [rule]
      // a later "*" deny of the same permission overrides this rule and whatever would follow it, so it stays out
      // (the defaults' "*": allow in front of Chat's "*": deny would only repeat the session's rules)
      const overridden = agent
        .slice(i + 1)
        .some((later) => later.permission === rule.permission && later.pattern === "*" && later.action === "deny")
      if (overridden) return []
      return [rule, ...session.flatMap((own) => within(own, rule))]
    }),
  ]
}

// A session rule cut down to the part of `opening` it covers. The result never reaches past `opening`, so it cannot
// lift a deny the agent keeps around it. When the two do not meet, nothing; when they may meet but the overlap cannot
// be written as one rule (two different wildcards), only a deny goes back, as it is, since a deny can only narrow.
function within(rule: PermissionV1.Rule, opening: PermissionV1.Rule): PermissionV1.Rule[] {
  const wild = (value: string) => /[*?]/.test(value)
  // the overlap of two names or patterns; false when they cannot meet, undefined when it is not one rule
  const narrow = (own: string, open: string): string | false | undefined => {
    if (open === "*") return own
    if (own === open || Wildcard.match(open, own)) return open
    // a plain name inside the opening's wildcard ("mcp_docs_search" inside "mcp_docs_*")
    if (!wild(own)) return Wildcard.match(own, open) ? own : false
    if (!wild(open)) return false
  }
  const permission = narrow(rule.permission, opening.permission)
  const pattern = narrow(rule.pattern, opening.pattern)
  if (permission === false || pattern === false) return []
  if (permission === undefined || pattern === undefined) return rule.action === "deny" ? [rule] : []
  return [{ ...rule, permission, pattern }]
}

// A tool is left out when every call to it is denied: its last "*" rule is a deny and only denies come after it.
// 29 Nov (audit 14 P1-CLI-NEW-01): only the very last rule used to count, so a narrow deny from the config after a
// session's "*" deny (the web search switch next to "web*": { "*evil*": "deny" }) kept a switched-off tool listed.
export function disabled(tools: string[], ruleset: PermissionV1.Ruleset): Set<string> {
  const edits = ["edit", "write", "apply_patch"]
  return new Set(
    tools.filter((tool) => {
      const permission = edits.includes(tool) ? "edit" : tool
      const rules = ruleset.filter((rule) => Wildcard.match(permission, rule.permission))
      const last = rules.findLastIndex((rule) => rule.pattern === "*")
      return last >= 0 && rules.slice(last).every((rule) => rule.action === "deny")
    }),
  )
}

export const defaultLayer = layer.pipe(
  Layer.provide(EventV2Bridge.defaultLayer),
  Layer.provide(PermissionSaved.defaultLayer),
)

const savedNode = LayerNode.make(PermissionSaved.layer, [Database.node])
export const node = LayerNode.make(layer, [EventV2Bridge.node, savedNode])

export * as Permission from "."
