import path from "node:path"
import type { Argv } from "yargs"
import { cmd } from "./cmd"
import { ScheduleError } from "../../schedule/grammar"
import { readRuns, slugName, type RunRecord } from "../../schedule/store"
import { evaluatePulseBudget, summarizeTodayUsage } from "../../pulse/budget"
import {
  generatePulseDockerBundle,
  getPulseDaemonStatus,
  installPulseDaemon,
  runPulseDaemon,
  uninstallPulseDaemon,
} from "../../pulse/daemon"
import {
  approvePendingMemory,
  dreamPendingMemories,
  forgetMemoriesBySource,
  forgetMemory,
  listMemories,
  listPendingMemories,
  rejectPendingMemory,
  setMemoryPinned,
  upsertMemory,
} from "../../pulse/memory"
import { tidyMemories } from "../../pulse/memory-tidy"
import {
  isPulseMiniScope,
  isPulseTriggerType,
  loadApprovals,
  loadPulseConfig,
  PulseError,
  resolveSecret,
  savePulseConfig,
  TRIGGER_ID_RE,
  type PulseConfig,
  type PulseMiniScope,
  type PulseTrigger,
} from "../../pulse/store"
import { checkTriggers, createPatternMatcher, resolveContainedFile } from "../../pulse/triggers"
import { discardWorktreeBranch, getWorktreeDiff, mergeWorktreeBranch } from "../../pulse/worktree"

const pad = (n: number) => String(n).padStart(2, "0")

function stamp(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h${pad(m % 60)}m`
}

async function guard(fn: () => void | Promise<void>) {
  try {
    await fn()
  } catch (err) {
    if (err instanceof PulseError || err instanceof ScheduleError) {
      console.error(err.message)
      process.exit(1)
    }
    throw err
  }
}

export function formatBudgetLine(cfg: PulseConfig, runs: readonly RunRecord[], now = Date.now()): string[] {
  const usage = summarizeTodayUsage(runs, now)
  const dailyCap =
    cfg.budget.dailyBudgetUsd === null
      ? "unlimited"
      : cfg.budget.dailyBudgetUsd === 0
        ? "$0.00 (local/free models only)"
        : `$${cfg.budget.dailyBudgetUsd.toFixed(2)} USD`
  const runsCap = cfg.budget.maxRunsPerDay === null ? "unlimited" : String(cfg.budget.maxRunsPerDay)
  const decision = evaluatePulseBudget(runs, cfg.budget, cfg.budget.defaultWatcherModel, now)
  return [
    `Today: ${usage.todayRuns} runs, $${usage.todayCostUsd.toFixed(4)} USD (skipped: ${usage.skippedToday})`,
    `Daily budget: ${dailyCap}`,
    `Max runs per day: ${runsCap}`,
    `Default watcher model: ${cfg.budget.defaultWatcherModel ?? "not set"}`,
    `Budget status: ${decision.allowed ? "within limit" : (decision.reason ?? "blocked")}`,
  ]
}

export function formatActivityLines(
  runs: readonly RunRecord[],
  approvals = loadApprovals(),
): string[] {
  if (runs.length === 0) return ["No Pulse or scheduled activity yet."]
  return runs.map((r) => {
    const approval = r.branch ? approvals.records[r.branch]?.status ?? "pending" : "none"
    const source = r.source ?? "schedule"
    const cost = `$${(r.costUsd ?? 0).toFixed(4)}`
    return [
      stamp(r.started),
      source,
      r.name,
      r.result,
      duration(r.ended - r.started),
      cost,
      r.branch ?? "no-branch",
      r.branch ? `[${approval}]` : "",
      ...(r.reason ? [r.reason] : []),
    ]
      .filter(Boolean)
      .join("  ")
  })
}

const StatusCommand = cmd({
  command: "status",
  describe: "show Pulse daemon, budget, triggers, bridges, and pending items",
  handler: async () => {
    await guard(() => {
      const cfg = loadPulseConfig()
      const runs = readRuns({ limit: 1000 })
      const daemon = getPulseDaemonStatus()
      const approvals = loadApprovals()
      const pendingApprovals = Object.values(approvals.records).filter((r) => r.status === "pending")
      const memories = listMemories()
      const pendingMemories = listPendingMemories()
      const enabledTriggers = cfg.triggers.filter((t) => t.enabled).length

      console.log(`Daemon: ${daemon.running ? `running (pid ${daemon.status?.pid})` : "stopped"} (service ${daemon.installed ? "installed" : "not installed"})`)
      for (const line of formatBudgetLine(cfg, runs)) console.log(line)
      console.log(`Triggers: ${enabledTriggers} active / ${cfg.triggers.length} configured`)
      console.log(`Remote control: ${cfg.daemon.remoteControl ? "enabled" : "disabled"}`)
      console.log(`Pending branch approvals: ${pendingApprovals.length}`)
      console.log(`Memories: ${memories.length} active, ${pendingMemories.length} pending approval`)
    })
  },
})

const ActivityCommand = cmd({
  command: "activity",
  describe: "show recent scheduled and Pulse run activity",
  builder: (yargs: Argv) =>
    yargs
      .option("limit", { type: "number", default: 20, describe: "maximum number of runs to show" })
      .option("source", {
        type: "string",
        choices: ["schedule", "trigger", "telegram", "slack", "imap", "manual"],
        describe: "filter by run source",
      }),
  handler: async (args) => {
    await guard(() => {
      const limit = Number(args.limit) || 20
      const all = readRuns({ limit: args.source ? 1000 : limit })
      const filtered = args.source
        ? all.filter((r) => (r.source ?? "schedule") === args.source).slice(0, limit)
        : all
      for (const line of formatActivityLines(filtered)) console.log(line)
    })
  },
})

const DiffCommand = cmd({
  command: "diff <branch>",
  describe: "inspect changes on a Pulse or schedule branch",
  builder: (yargs: Argv) =>
    yargs
      .positional("branch", { type: "string", describe: "branch name (praex/pulse/* or praex/schedule/*)", demandOption: true })
      .option("dir", { type: "string", describe: "repository directory (defaults to recorded dir or cwd)" }),
  handler: async (args) => {
    await guard(() => {
      const branch = String(args.branch)
      const approvals = loadApprovals()
      const dir = (args.dir as string | undefined) ?? approvals.records[branch]?.dir ?? process.cwd()
      const res = getWorktreeDiff(dir, branch)
      if (!res.ok) throw new PulseError(res.error ?? "Failed to compute diff.")
      console.log(`Base: ${res.baseBranch}  Branch: ${branch}  Files: ${res.files.length}`)
      if (res.stat) console.log(res.stat)
      if (res.diff) console.log("\n" + res.diff)
    })
  },
})

const ApproveCommand = cmd({
  command: "approve <branch>",
  describe: "merge a Pulse or schedule branch into the current branch",
  builder: (yargs: Argv) =>
    yargs
      .positional("branch", { type: "string", describe: "branch name to approve and merge", demandOption: true })
      .option("dir", { type: "string", describe: "repository directory (defaults to recorded dir or cwd)" })
      .option("into", { type: "string", describe: "target branch to merge into" }),
  handler: async (args) => {
    await guard(() => {
      const branch = String(args.branch)
      const approvals = loadApprovals()
      const dir = (args.dir as string | undefined) ?? approvals.records[branch]?.dir ?? process.cwd()
      const res = mergeWorktreeBranch(dir, branch, { targetBranch: args.into as string | undefined })
      if (!res.ok) throw new PulseError(res.error ?? "Failed to merge branch.")
      console.log(`Merged ${branch} into ${res.mergedInto}${res.commitSha ? ` (${res.commitSha.slice(0, 8)})` : ""}.`)
    })
  },
})

const DiscardCommand = cmd({
  command: "discard <branch>",
  describe: "delete a Pulse or schedule branch without merging",
  builder: (yargs: Argv) =>
    yargs
      .positional("branch", { type: "string", describe: "branch name to discard", demandOption: true })
      .option("dir", { type: "string", describe: "repository directory (defaults to recorded dir or cwd)" }),
  handler: async (args) => {
    await guard(() => {
      const branch = String(args.branch)
      const approvals = loadApprovals()
      const dir = (args.dir as string | undefined) ?? approvals.records[branch]?.dir ?? process.cwd()
      const res = discardWorktreeBranch(dir, branch)
      if (!res.ok) throw new PulseError(res.error ?? "Failed to discard branch.")
      console.log(`Discarded ${branch}.`)
    })
  },
})

const BudgetCommand = cmd({
  command: "budget",
  describe: "view or update Pulse daily spend and run caps",
  builder: (yargs: Argv) =>
    yargs
      .option("daily", {
        type: "string",
        describe: 'daily USD cap (e.g. "0" for local/free only, "2.50", or "unlimited")',
      })
      .option("max-runs", {
        type: "string",
        describe: 'maximum runs per day (integer or "unlimited")',
      })
      .option("watcher-model", {
        type: "string",
        describe: 'default watcher model (e.g. "ollama/velox-iv" or "none" to clear)',
      }),
  handler: async (args) => {
    await guard(() => {
      const cfg = loadPulseConfig()
      let changed = false

      if (args.daily !== undefined) {
        const raw = String(args.daily).trim().toLowerCase()
        if (raw === "unlimited" || raw === "none" || raw === "null") {
          cfg.budget.dailyBudgetUsd = null
        } else {
          const val = Number(raw)
          if (!Number.isFinite(val) || val < 0) {
            throw new PulseError('Invalid --daily value. Use a non-negative number or "unlimited".')
          }
          cfg.budget.dailyBudgetUsd = val
        }
        changed = true
      }

      if (args.maxRuns !== undefined) {
        const raw = String(args.maxRuns).trim().toLowerCase()
        if (raw === "unlimited" || raw === "none" || raw === "null") {
          cfg.budget.maxRunsPerDay = null
        } else {
          const val = Number(raw)
          if (!Number.isInteger(val) || val < 0) {
            throw new PulseError('Invalid --max-runs value. Use a non-negative integer or "unlimited".')
          }
          cfg.budget.maxRunsPerDay = val
        }
        changed = true
      }

      if (args.watcherModel !== undefined) {
        const raw = String(args.watcherModel).trim()
        if (!raw || raw.toLowerCase() === "none" || raw.toLowerCase() === "clear") {
          delete cfg.budget.defaultWatcherModel
        } else {
          cfg.budget.defaultWatcherModel = raw
        }
        changed = true
      }

      if (changed) {
        savePulseConfig(cfg)
        console.log("Updated Pulse budget policy.")
      }

      const runs = readRuns({ limit: 1000 })
      for (const line of formatBudgetLine(cfg, runs)) console.log(line)
    })
  },
})

// Memory subcommands
const MemoryListCommand = cmd({
  command: "list",
  describe: "list saved persistent memories",
  handler: async () => {
    await guard(() => {
      const list = listMemories()
      if (list.length === 0) {
        console.log("No active memories.")
        return
      }
      for (const m of list) {
        const pinTag = m.pinned ? "[pinned] " : ""
        console.log(`${pinTag}${m.slug}  (${m.source})  ${m.title}`)
      }
    })
  },
})

const MemoryEditCommand = cmd({
  command: "edit <slug>",
  describe: "create or update a persistent memory entry",
  builder: (yargs: Argv) =>
    yargs
      .positional("slug", { type: "string", describe: "memory slug", demandOption: true })
      .option("title", { type: "string", describe: "short memory title", demandOption: true })
      .option("content", { type: "string", describe: "memory content", demandOption: true })
      .option("source", { type: "string", default: "manual", describe: "memory source label" })
      .option("pin", { type: "boolean", describe: "pin this memory" }),
  handler: async (args) => {
    await guard(() => {
      const entry = upsertMemory({
        slug: String(args.slug),
        title: String(args.title),
        content: String(args.content),
        source: String(args.source ?? "manual"),
        ...(args.pin !== undefined ? { pinned: Boolean(args.pin) } : {}),
        overwrite: true,
      })
      console.log(`Saved memory "${entry.title}" (${entry.slug}.md).`)
    })
  },
})

const MemoryPinCommand = cmd({
  command: "pin <slug>",
  describe: "pin a memory entry",
  builder: (yargs: Argv) => yargs.positional("slug", { type: "string", describe: "memory slug", demandOption: true }),
  handler: async (args) => {
    await guard(() => {
      const entry = setMemoryPinned(String(args.slug), true)
      console.log(`Pinned memory "${entry.slug}".`)
    })
  },
})

const MemoryUnpinCommand = cmd({
  command: "unpin <slug>",
  describe: "unpin a memory entry",
  builder: (yargs: Argv) => yargs.positional("slug", { type: "string", describe: "memory slug", demandOption: true }),
  handler: async (args) => {
    await guard(() => {
      const entry = setMemoryPinned(String(args.slug), false)
      console.log(`Unpinned memory "${entry.slug}".`)
    })
  },
})

const MemoryForgetCommand = cmd({
  command: "forget <slug>",
  describe: "forget a single memory entry",
  builder: (yargs: Argv) => yargs.positional("slug", { type: "string", describe: "memory slug", demandOption: true }),
  handler: async (args) => {
    await guard(() => {
      const ok = forgetMemory(String(args.slug))
      console.log(ok ? `Forgot memory "${args.slug}".` : `No active memory found for "${args.slug}".`)
    })
  },
})

const MemoryForgetSourceCommand = cmd({
  command: "forget-source <source>",
  describe: "forget all memories created by a given source",
  builder: (yargs: Argv) =>
    yargs
      .positional("source", { type: "string", describe: "source name (e.g. dream, learned)", demandOption: true })
      .option("keep-pinned", { type: "boolean", default: false, describe: "do not forget pinned memories" }),
  handler: async (args) => {
    await guard(() => {
      const removed = forgetMemoriesBySource(String(args.source), { keepPinned: Boolean(args.keepPinned) })
      console.log(
        removed.length > 0
          ? `Forgot ${removed.length} memory entries from source "${args.source}": ${removed.join(", ")}`
          : `No active memories found for source "${args.source}".`,
      )
    })
  },
})

const MemoryPendingCommand = cmd({
  command: "pending",
  describe: "list pending memory proposals awaiting approval",
  handler: async () => {
    await guard(() => {
      const list = listPendingMemories()
      if (list.length === 0) {
        console.log("No pending memory proposals.")
        return
      }
      for (const p of list) {
        console.log(`${p.id}  [${p.source}]  ${p.slug}: ${p.title}`)
        if (p.reason) console.log(`  reason: ${p.reason}`)
      }
    })
  },
})

const MemoryApproveCommand = cmd({
  command: "approve <id>",
  describe: "approve a pending memory proposal into live memory",
  builder: (yargs: Argv) =>
    yargs
      .positional("id", { type: "string", describe: "pending proposal id", demandOption: true })
      .option("overwrite", { type: "boolean", default: false, describe: "replace existing memory with same slug" }),
  handler: async (args) => {
    await guard(() => {
      const entry = approvePendingMemory(String(args.id), { overwrite: Boolean(args.overwrite) })
      console.log(`Approved pending memory into "${entry.slug}.md" (${entry.title}).`)
    })
  },
})

const MemoryRejectCommand = cmd({
  command: "reject <id>",
  describe: "reject and remove a pending memory proposal",
  builder: (yargs: Argv) => yargs.positional("id", { type: "string", describe: "pending proposal id", demandOption: true }),
  handler: async (args) => {
    await guard(() => {
      const ok = rejectPendingMemory(String(args.id))
      console.log(ok ? `Rejected pending memory "${args.id}".` : `Pending memory "${args.id}" not found.`)
    })
  },
})

const MemoryDreamCommand = cmd({
  command: "dream",
  describe: "tidy saved memory, then queue recurring observations from recent runs in pending memory",
  builder: (yargs: Argv) =>
    yargs
      .option("limit", { type: "number", default: 200, describe: "number of recent runs to inspect" })
      .option("min-occurrences", { type: "number", default: 2, describe: "minimum recurring runs required" }),
  handler: async (args) => {
    await guard(() => {
      const tidied = tidyMemories()
      for (const item of tidied.archived) console.log(`Archived ${item.slug}.md, the same as ${item.keeps}.md.`)
      if (tidied.indexed.length) console.log(`Added to the index: ${tidied.indexed.join(", ")}`)
      if (tidied.dropped.length) console.log(`Removed from the index: ${tidied.dropped.join(", ")}`)
      const runs = readRuns({ limit: Number(args.limit) || 200 })
      const queued = dreamPendingMemories(runs, { minOccurrences: Number(args.minOccurrences) || 2 })
      if (queued.length === 0) {
        console.log("No new recurring observations found to propose.")
        return
      }
      console.log(`Queued ${queued.length} pending memory proposal(s):`)
      for (const p of queued) console.log(`  ${p.id}: ${p.title}`)
    })
  },
})

const MemoryCommand = cmd({
  command: "memory",
  describe: "manage persistent memory and pending proposals",
  builder: (yargs: Argv) =>
    yargs
      .command(MemoryListCommand)
      .command(MemoryEditCommand)
      .command(MemoryPinCommand)
      .command(MemoryUnpinCommand)
      .command(MemoryForgetCommand)
      .command(MemoryForgetSourceCommand)
      .command(MemoryPendingCommand)
      .command(MemoryApproveCommand)
      .command(MemoryRejectCommand)
      .command(MemoryDreamCommand)
      .demandCommand(1, "Run praex pulse memory list, edit, pin, unpin, forget, forget-source, pending, approve, reject, or dream."),
  handler: () => {},
})

// Trigger subcommands
const TriggerListCommand = cmd({
  command: "list",
  describe: "list configured event triggers",
  handler: async () => {
    await guard(() => {
      const cfg = loadPulseConfig()
      if (cfg.triggers.length === 0) {
        console.log("No triggers configured.")
        return
      }
      for (const t of cfg.triggers) {
        const state = t.enabled ? "enabled" : "disabled"
        console.log(`${t.id}  [${state}]  ${t.type}  (${t.scope})  ${t.name}`)
        console.log(`  dir: ${t.dir}  cooldown: ${t.cooldownSec}s${t.model ? `  model: ${t.model}` : ""}`)
      }
    })
  },
})

const TriggerAddCommand = cmd({
  command: "add",
  describe: "add an event-driven trigger",
  builder: (yargs: Argv) =>
    yargs
      .option("name", { type: "string", describe: "human-readable trigger name", demandOption: true })
      .option("type", {
        type: "string",
        choices: ["git-branch", "file-pattern", "ci-failure"],
        describe: "trigger kind",
        demandOption: true,
      })
      .option("prompt", { type: "string", describe: "prompt to run when triggered", demandOption: true })
      .option("id", { type: "string", describe: "trigger id (1 to 32 lowercase letters, digits, hyphens)" })
      .option("dir", { type: "string", describe: "workspace repository directory (defaults to cwd)" })
      .option("scope", {
        type: "string",
        choices: ["read-only", "workspace", "full"],
        default: "workspace",
        describe: "permission scope for triggered runs",
      })
      .option("model", { type: "string", describe: "model override for triggered runs" })
      .option("cooldown", { type: "number", default: 300, describe: "minimum seconds between runs" })
      .option("branch", { type: "string", describe: "git branch to watch (for git-branch)" })
      .option("file", { type: "string", describe: "file path inside dir to watch (for file-pattern)" })
      .option("pattern", { type: "string", describe: "substring or /regex/ pattern (for file-pattern)" })
      .option("workflow", { type: "string", describe: "workflow name or file filter (for ci-failure)" }),
  handler: async (args) => {
    await guard(() => {
      const cfg = loadPulseConfig()
      const name = String(args.name).trim()
      const type = String(args.type)
      const scope = String(args.scope ?? "workspace")
      if (!isPulseTriggerType(type)) throw new PulseError(`Invalid trigger type: ${type}`)
      if (!isPulseMiniScope(scope)) throw new PulseError(`Invalid scope: ${scope}`)

      const id = (args.id as string | undefined) ?? slugName(name, cfg.triggers.map((t) => t.id))
      if (!TRIGGER_ID_RE.test(id)) {
        throw new PulseError("Trigger id must use 1 to 32 lowercase letters, digits, and hyphens.")
      }
      if (cfg.triggers.some((t) => t.id === id)) {
        throw new PulseError(`A trigger with id "${id}" already exists.`)
      }

      const dir = path.resolve(String(args.dir ?? process.cwd()))
      const filePath = args.file ? String(args.file) : undefined
      const pattern = args.pattern ? String(args.pattern) : undefined

      if (type === "file-pattern") {
        if (!filePath || !pattern) {
          throw new PulseError("file-pattern triggers require both --file and --pattern.")
        }
        const contained = resolveContainedFile(dir, filePath)
        if (!contained.ok) throw new PulseError(contained.error)
        const matcher = createPatternMatcher(pattern)
        if (!matcher.ok) throw new PulseError(matcher.error)
      }

      const trigger: PulseTrigger = {
        id,
        name,
        enabled: true,
        type,
        dir,
        prompt: String(args.prompt).trim(),
        scope: scope as PulseMiniScope,
        ...(args.model ? { model: String(args.model).trim() } : {}),
        cooldownSec: Math.max(0, Math.floor(Number(args.cooldown) || 300)),
        ...(args.branch ? { branch: String(args.branch).trim() } : {}),
        ...(filePath ? { filePath } : {}),
        ...(pattern ? { pattern } : {}),
        ...(args.workflow ? { workflow: String(args.workflow).trim() } : {}),
        createdAt: Date.now(),
      }
      cfg.triggers.push(trigger)
      savePulseConfig(cfg)
      console.log(`Added trigger "${trigger.id}" (${trigger.type}) watching ${trigger.dir}.`)
    })
  },
})

const TriggerRemoveCommand = cmd({
  command: "remove <id>",
  describe: "remove a configured trigger",
  builder: (yargs: Argv) => yargs.positional("id", { type: "string", describe: "trigger id", demandOption: true }),
  handler: async (args) => {
    await guard(() => {
      const cfg = loadPulseConfig()
      const id = String(args.id)
      const next = cfg.triggers.filter((t) => t.id !== id)
      if (next.length === cfg.triggers.length) throw new PulseError(`No trigger found with id "${id}".`)
      cfg.triggers = next
      savePulseConfig(cfg)
      console.log(`Removed trigger "${id}".`)
    })
  },
})

const TriggerToggleCommand = cmd({
  command: "toggle <id>",
  describe: "enable or disable a trigger",
  builder: (yargs: Argv) =>
    yargs
      .positional("id", { type: "string", describe: "trigger id", demandOption: true })
      .option("enable", { type: "boolean", describe: "explicitly enable" })
      .option("disable", { type: "boolean", describe: "explicitly disable" }),
  handler: async (args) => {
    await guard(() => {
      const cfg = loadPulseConfig()
      const id = String(args.id)
      const trigger = cfg.triggers.find((t) => t.id === id)
      if (!trigger) throw new PulseError(`No trigger found with id "${id}".`)
      if (args.enable) trigger.enabled = true
      else if (args.disable) trigger.enabled = false
      else trigger.enabled = !trigger.enabled
      savePulseConfig(cfg)
      console.log(`Trigger "${id}" is now ${trigger.enabled ? "enabled" : "disabled"}.`)
    })
  },
})

const TriggerCheckCommand = cmd({
  command: "check",
  describe: "evaluate enabled triggers once",
  builder: (yargs: Argv) =>
    yargs
      .option("id", { type: "string", describe: "evaluate only this trigger id" })
      .option("dry-run", { type: "boolean", default: false, describe: "evaluate without executing runs" }),
  handler: async (args) => {
    await guard(async () => {
      const outcomes = await checkTriggers({
        triggerId: args.id as string | undefined,
        dryRun: Boolean(args.dryRun),
      })
      if (outcomes.length === 0) {
        console.log("No matching triggers to check.")
        return
      }
      for (const o of outcomes) {
        if (o.eval.error) {
          console.log(`${o.triggerId}: error (${o.eval.error})`)
        } else if (!o.eval.triggered) {
          console.log(`${o.triggerId}: idle (${o.eval.reason ?? "not triggered"})`)
        } else if (args.dryRun) {
          console.log(`${o.triggerId}: would fire (${o.eval.fingerprint})`)
        } else {
          console.log(`${o.triggerId}: fired -> ${o.run?.result ?? "unknown"}${o.run?.branch ? ` (${o.run.branch})` : ""}`)
        }
      }
    })
  },
})

const TriggerCommand = cmd({
  command: "trigger",
  describe: "manage event-driven Pulse triggers",
  builder: (yargs: Argv) =>
    yargs
      .command(TriggerListCommand)
      .command(TriggerAddCommand)
      .command(TriggerRemoveCommand)
      .command(TriggerToggleCommand)
      .command(TriggerCheckCommand)
      .demandCommand(1, "Run praex pulse trigger list, add, remove, toggle, or check."),
  handler: () => {},
})

// Bridge subcommands
const BridgeStatusCommand = cmd({
  command: "status",
  describe: "show configured remote control bridges and secret readiness",
  handler: async () => {
    await guard(() => {
      const cfg = loadPulseConfig()
      console.log(`Remote control: ${cfg.daemon.remoteControl ? "enabled" : "disabled"}`)

      const tg = cfg.bridges.telegram
      if (tg) {
        const hasSecret = Boolean(resolveSecret(tg.botTokenEnv))
        console.log(
          `Telegram: ${tg.enabled ? "enabled" : "disabled"}  allowlist=${tg.allowedChatIds.length}  token(${tg.botTokenEnv})=${hasSecret ? "set" : "missing"}  scope=${tg.defaultScope}`,
        )
      } else {
        console.log("Telegram: not configured")
      }

      const sl = cfg.bridges.slack
      if (sl) {
        const hasSecret = Boolean(resolveSecret(sl.botTokenEnv))
        console.log(
          `Slack: ${sl.enabled ? "enabled" : "disabled"}  channel=${sl.channelId}  allowlist=${sl.allowedUserIds.length}  token(${sl.botTokenEnv})=${hasSecret ? "set" : "missing"}  scope=${sl.defaultScope}`,
        )
      } else {
        console.log("Slack: not configured")
      }

      const im = cfg.bridges.imap
      if (im) {
        const hasSecret = Boolean(resolveSecret(im.passwordEnv))
        console.log(
          `IMAP: ${im.enabled ? "enabled" : "disabled"}  host=${im.host}:${im.port}  allowlist=${im.allowedSenders.length}  password(${im.passwordEnv})=${hasSecret ? "set" : "missing"}  scope=${im.defaultScope}`,
        )
      } else {
        console.log("IMAP: not configured")
      }
    })
  },
})

const BridgeTelegramCommand = cmd({
  command: "telegram",
  describe: "configure the Telegram remote bridge",
  builder: (yargs: Argv) =>
    yargs
      .option("enable", { type: "boolean", describe: "enable Telegram bridge and remote control" })
      .option("disable", { type: "boolean", describe: "disable Telegram bridge" })
      .option("token-env", { type: "string", describe: "environment variable holding bot token" })
      .option("allow-chat", { type: "string", array: true, describe: "allowlisted Telegram chat IDs" })
      .option("dir", { type: "string", describe: "default repository directory" })
      .option("scope", { type: "string", choices: ["read-only", "workspace", "full"], describe: "default scope" })
      .option("model", { type: "string", describe: "default model" })
      .option("poll", { type: "number", describe: "poll interval in seconds" }),
  handler: async (args) => {
    await guard(() => {
      const cfg = loadPulseConfig()
      const prev = cfg.bridges.telegram ?? {
        enabled: false,
        botTokenEnv: "PRAEX_TELEGRAM_BOT_TOKEN",
        allowedChatIds: [],
        defaultDir: process.cwd(),
        defaultScope: "workspace" as PulseMiniScope,
        pollIntervalSec: 5,
      }
      const next = {
        ...prev,
        ...(args.enable ? { enabled: true } : {}),
        ...(args.disable ? { enabled: false } : {}),
        ...(args.tokenEnv ? { botTokenEnv: String(args.tokenEnv) } : {}),
        ...(args.allowChat ? { allowedChatIds: (args.allowChat as string[]).map(String) } : {}),
        ...(args.dir ? { defaultDir: path.resolve(String(args.dir)) } : {}),
        ...(args.scope ? { defaultScope: String(args.scope) as PulseMiniScope } : {}),
        ...(args.model ? { defaultModel: String(args.model) } : {}),
        ...(args.poll ? { pollIntervalSec: Math.max(1, Math.floor(Number(args.poll))) } : {}),
      }
      cfg.bridges.telegram = next
      if (args.enable) cfg.daemon.remoteControl = true
      savePulseConfig(cfg)
      console.log(
        `Saved Telegram bridge (${next.enabled ? "enabled" : "disabled"}, ${next.allowedChatIds.length} allowed chat ID(s)).`,
      )
      if (next.allowedChatIds.length === 0) {
        console.log("Allowlist is empty, so all incoming Telegram chats are denied by default.")
      }
    })
  },
})

const BridgeSlackCommand = cmd({
  command: "slack",
  describe: "configure the Slack remote bridge",
  builder: (yargs: Argv) =>
    yargs
      .option("enable", { type: "boolean", describe: "enable Slack bridge and remote control" })
      .option("disable", { type: "boolean", describe: "disable Slack bridge" })
      .option("token-env", { type: "string", describe: "environment variable holding Slack bot token" })
      .option("channel", { type: "string", describe: "Slack channel ID to poll" })
      .option("allow-user", { type: "string", array: true, describe: "allowlisted Slack user IDs" })
      .option("dir", { type: "string", describe: "default repository directory" })
      .option("scope", { type: "string", choices: ["read-only", "workspace", "full"], describe: "default scope" })
      .option("model", { type: "string", describe: "default model" })
      .option("poll", { type: "number", describe: "poll interval in seconds" }),
  handler: async (args) => {
    await guard(() => {
      const cfg = loadPulseConfig()
      const prev = cfg.bridges.slack ?? {
        enabled: false,
        botTokenEnv: "PRAEX_SLACK_BOT_TOKEN",
        channelId: "",
        allowedUserIds: [],
        defaultDir: process.cwd(),
        defaultScope: "workspace" as PulseMiniScope,
        pollIntervalSec: 15,
      }
      const next = {
        ...prev,
        ...(args.enable ? { enabled: true } : {}),
        ...(args.disable ? { enabled: false } : {}),
        ...(args.tokenEnv ? { botTokenEnv: String(args.tokenEnv) } : {}),
        ...(args.channel ? { channelId: String(args.channel) } : {}),
        ...(args.allowUser ? { allowedUserIds: (args.allowUser as string[]).map(String) } : {}),
        ...(args.dir ? { defaultDir: path.resolve(String(args.dir)) } : {}),
        ...(args.scope ? { defaultScope: String(args.scope) as PulseMiniScope } : {}),
        ...(args.model ? { defaultModel: String(args.model) } : {}),
        ...(args.poll ? { pollIntervalSec: Math.max(1, Math.floor(Number(args.poll))) } : {}),
      }
      if (!next.channelId) throw new PulseError("Slack bridge requires --channel <channelId>.")
      cfg.bridges.slack = next
      if (args.enable) cfg.daemon.remoteControl = true
      savePulseConfig(cfg)
      console.log(
        `Saved Slack bridge (${next.enabled ? "enabled" : "disabled"}, channel ${next.channelId}, ${next.allowedUserIds.length} allowed user(s)).`,
      )
      if (next.allowedUserIds.length === 0) {
        console.log("Allowlist is empty, so all incoming Slack messages are denied by default.")
      }
    })
  },
})

const BridgeImapCommand = cmd({
  command: "imap",
  describe: "configure the IMAP email bridge",
  builder: (yargs: Argv) =>
    yargs
      .option("enable", { type: "boolean", describe: "enable IMAP bridge and remote control" })
      .option("disable", { type: "boolean", describe: "disable IMAP bridge" })
      .option("host", { type: "string", describe: "IMAP server hostname" })
      .option("port", { type: "number", describe: "IMAP TLS port (default 993)" })
      .option("username", { type: "string", describe: "IMAP login username" })
      .option("password-env", { type: "string", describe: "environment variable holding IMAP password" })
      .option("mailbox", { type: "string", describe: "mailbox name (default INBOX)" })
      .option("prefix", { type: "string", describe: 'required subject prefix (default "[praex]")' })
      .option("allow-sender", { type: "string", array: true, describe: "allowlisted sender email addresses" })
      .option("dir", { type: "string", describe: "default repository directory" })
      .option("scope", { type: "string", choices: ["read-only", "workspace", "full"], describe: "default scope" })
      .option("model", { type: "string", describe: "default model" })
      .option("poll", { type: "number", describe: "poll interval in seconds" }),
  handler: async (args) => {
    await guard(() => {
      const cfg = loadPulseConfig()
      const prev = cfg.bridges.imap ?? {
        enabled: false,
        host: "",
        port: 993,
        username: "",
        passwordEnv: "PRAEX_IMAP_PASSWORD",
        mailbox: "INBOX",
        subjectPrefix: "[praex]",
        allowedSenders: [],
        defaultDir: process.cwd(),
        defaultScope: "workspace" as PulseMiniScope,
        pollIntervalSec: 60,
      }
      const next = {
        ...prev,
        ...(args.enable ? { enabled: true } : {}),
        ...(args.disable ? { enabled: false } : {}),
        ...(args.host ? { host: String(args.host) } : {}),
        ...(args.port ? { port: Math.floor(Number(args.port)) } : {}),
        ...(args.username ? { username: String(args.username) } : {}),
        ...(args.passwordEnv ? { passwordEnv: String(args.passwordEnv) } : {}),
        ...(args.mailbox ? { mailbox: String(args.mailbox) } : {}),
        ...(args.prefix !== undefined ? { subjectPrefix: String(args.prefix) } : {}),
        ...(args.allowSender ? { allowedSenders: (args.allowSender as string[]).map(String) } : {}),
        ...(args.dir ? { defaultDir: path.resolve(String(args.dir)) } : {}),
        ...(args.scope ? { defaultScope: String(args.scope) as PulseMiniScope } : {}),
        ...(args.model ? { defaultModel: String(args.model) } : {}),
        ...(args.poll ? { pollIntervalSec: Math.max(1, Math.floor(Number(args.poll))) } : {}),
      }
      if (!next.host || !next.username) {
        throw new PulseError("IMAP bridge requires --host and --username.")
      }
      cfg.bridges.imap = next
      if (args.enable) cfg.daemon.remoteControl = true
      savePulseConfig(cfg)
      console.log(
        `Saved IMAP bridge (${next.enabled ? "enabled" : "disabled"}, ${next.host}:${next.port}, ${next.allowedSenders.length} allowed sender(s)).`,
      )
      if (next.allowedSenders.length === 0) {
        console.log("Allowlist is empty, so all incoming IMAP senders are denied by default.")
      }
    })
  },
})

const BridgeCommand = cmd({
  command: "bridge",
  describe: "configure fail-closed remote bridges (Telegram, Slack, IMAP)",
  builder: (yargs: Argv) =>
    yargs
      .command(BridgeStatusCommand)
      .command(BridgeTelegramCommand)
      .command(BridgeSlackCommand)
      .command(BridgeImapCommand)
      .demandCommand(1, "Run praex pulse bridge status, telegram, slack, or imap."),
  handler: () => {},
})

// Daemon subcommands
const DaemonRunCommand = cmd({
  command: "run",
  describe: "run the Pulse background daemon loop in the foreground",
  builder: (yargs: Argv) =>
    yargs.option("poll", { type: "number", describe: "heartbeat poll interval in seconds" }),
  handler: async (args) => {
    await guard(async () => {
      await runPulseDaemon({
        pollIntervalSec: args.poll ? Math.max(1, Math.floor(Number(args.poll))) : undefined,
        onError: (err) => {
          console.error(`Pulse daemon tick error: ${err instanceof Error ? err.message : String(err)}`)
        },
      })
    })
  },
})

const DaemonStatusCommand = cmd({
  command: "status",
  describe: "check whether the Pulse daemon is installed and running",
  handler: async () => {
    await guard(() => {
      const info = getPulseDaemonStatus()
      console.log(`Service installed: ${info.installed ? "yes" : "no"}`)
      console.log(`Daemon running: ${info.running ? "yes" : "no"}${info.stale ? " (stale status)" : ""}`)
      if (info.status) {
        console.log(`PID: ${info.status.pid}`)
        console.log(`Started: ${stamp(info.status.startedAt)}`)
        console.log(`Last tick: ${stamp(info.status.lastTickAt)} (every ${info.status.pollIntervalSec}s)`)
        console.log(`Active triggers: ${info.status.activeTriggers}`)
        console.log(`Active bridges: ${info.status.activeBridges.length ? info.status.activeBridges.join(", ") : "none"}`)
        console.log(`Today: ${info.status.todayRuns} runs, $${info.status.todayCostUsd.toFixed(4)} USD`)
      }
    })
  },
})

const DaemonInstallCommand = cmd({
  command: "install",
  describe: "install the Pulse daemon as a user OS service",
  handler: async () => {
    await guard(() => {
      const res = installPulseDaemon()
      console.log(`Installed Pulse daemon service at ${res.servicePath}.`)
      if (res.hint) console.log(res.hint)
    })
  },
})

const DaemonUninstallCommand = cmd({
  command: "uninstall",
  describe: "remove the Pulse daemon OS service",
  handler: async () => {
    await guard(() => {
      uninstallPulseDaemon()
      console.log("Removed Pulse daemon service.")
    })
  },
})

const DaemonDockerCommand = cmd({
  command: "docker [dir]",
  describe: "generate a hardened Docker Compose bundle for self-hosted Pulse",
  builder: (yargs: Argv) =>
    yargs
      .positional("dir", { type: "string", default: "./praex-pulse-docker", describe: "output folder for the bundle" })
      .option("image", { type: "string", describe: "container image override" })
      .option("poll", { type: "number", default: 30, describe: "daemon poll interval in seconds" }),
  handler: async (args) => {
    await guard(() => {
      const outDir = path.resolve(String(args.dir ?? "./praex-pulse-docker"))
      const res = generatePulseDockerBundle(outDir, {
        image: args.image as string | undefined,
        pollIntervalSec: Number(args.poll) || 30,
      })
      console.log(`Generated Pulse Docker bundle in ${res.dir}:`)
      for (const file of res.files) console.log(`  ${file}`)
    })
  },
})

const DaemonCommand = cmd({
  command: "daemon",
  describe: "run or install the Pulse background daemon and Docker bundle",
  builder: (yargs: Argv) =>
    yargs
      .command(DaemonRunCommand)
      .command(DaemonStatusCommand)
      .command(DaemonInstallCommand)
      .command(DaemonUninstallCommand)
      .command(DaemonDockerCommand)
      .demandCommand(1, "Run praex pulse daemon run, status, install, uninstall, or docker."),
  handler: () => {},
})

export const PulseCommand = cmd({
  command: "pulse",
  describe: "review background runs, budgets, memory, triggers, bridges, and daemon",
  builder: (yargs: Argv) =>
    yargs
      .command(StatusCommand)
      .command(ActivityCommand)
      .command(DiffCommand)
      .command(ApproveCommand)
      .command(DiscardCommand)
      .command(MemoryCommand)
      .command(BudgetCommand)
      .command(TriggerCommand)
      .command(BridgeCommand)
      .command(DaemonCommand)
      .demandCommand(1, "Run praex pulse status, activity, diff, approve, discard, memory, budget, trigger, bridge, or daemon."),
  handler: () => {},
})
