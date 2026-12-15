import type { RunRecord } from "../schedule/store"
import type { PulseBudgetPolicy } from "./store"

export type TodayUsageSummary = {
  todayRuns: number
  todayCostUsd: number
  skippedToday: number
  dayStart: number
  dayEnd: number
}

export type PulseBudgetDecision = {
  allowed: boolean
  reason?: string
  todayRuns: number
  todayCostUsd: number
  remainingBudgetUsd: number | null
  remainingRuns: number | null
  isFreeModel: boolean
}

const LOCAL_OR_FREE_MODEL_RE = /^(ollama\/.+|lmstudio\/.+|local\/.+|praex\/velox.*)$/i

function localDayBounds(now: number): { dayStart: number; dayEnd: number } {
  const d = new Date(now)
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const dayEnd = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
  return { dayStart, dayEnd }
}

/**
 * Returns true when the model is local or zero-cost (ollama/*, lmstudio/*, local/*, praex/velox*).
 */
export function isLocalOrFreeModel(model: string | undefined): boolean {
  if (!model) return false
  return LOCAL_OR_FREE_MODEL_RE.test(model.trim())
}

/**
 * Summarizes today's local-day run count and total cost from run history.
 * Skipped runs do not count toward todayRuns.
 */
export function summarizeTodayUsage(runs: readonly RunRecord[], now: number = Date.now()): TodayUsageSummary {
  const { dayStart, dayEnd } = localDayBounds(now)
  let todayRuns = 0
  let skippedToday = 0
  let totalCost = 0

  for (const r of runs) {
    if (!r || typeof r.started !== "number") continue
    if (r.started < dayStart || r.started >= dayEnd) continue
    if (r.result === "skipped") {
      skippedToday++
      continue
    }
    todayRuns++
    if (typeof r.costUsd === "number" && Number.isFinite(r.costUsd) && r.costUsd > 0) {
      totalCost += r.costUsd
    }
  }

  return {
    todayRuns,
    todayCostUsd: Number(totalCost.toFixed(6)),
    skippedToday,
    dayStart,
    dayEnd,
  }
}

/**
 * Evaluates whether a run with the given model is permitted under the Pulse budget policy.
 * - dailyBudgetUsd === 0: allow local/free models only, block paid/unspecified models.
 * - dailyBudgetUsd > 0: block when todayCostUsd >= dailyBudgetUsd.
 * - maxRunsPerDay !== null: block when todayRuns >= maxRunsPerDay.
 */
export function evaluatePulseBudget(
  runs: readonly RunRecord[],
  budget: PulseBudgetPolicy,
  model?: string,
  now: number = Date.now(),
): PulseBudgetDecision {
  const usage = summarizeTodayUsage(runs, now)
  const isFreeModel = isLocalOrFreeModel(model)
  const remainingBudgetUsd =
    budget.dailyBudgetUsd === null
      ? null
      : Math.max(0, Number((budget.dailyBudgetUsd - usage.todayCostUsd).toFixed(6)))
  const remainingRuns =
    budget.maxRunsPerDay === null ? null : Math.max(0, budget.maxRunsPerDay - usage.todayRuns)

  const base = {
    todayRuns: usage.todayRuns,
    todayCostUsd: usage.todayCostUsd,
    remainingBudgetUsd,
    remainingRuns,
    isFreeModel,
  }

  if (budget.maxRunsPerDay !== null && usage.todayRuns >= budget.maxRunsPerDay) {
    return {
      ...base,
      allowed: false,
      reason: `Daily run limit reached (${usage.todayRuns}/${budget.maxRunsPerDay} runs today).`,
    }
  }

  if (budget.dailyBudgetUsd === 0) {
    if (!isFreeModel) {
      return {
        ...base,
        allowed: false,
        reason: `Daily budget is $0.00 (local or free models only). Model "${model ?? "default"}" is blocked.`,
      }
    }
    return { ...base, allowed: true }
  }

  if (budget.dailyBudgetUsd !== null && budget.dailyBudgetUsd > 0 && usage.todayCostUsd >= budget.dailyBudgetUsd) {
    return {
      ...base,
      allowed: false,
      reason: `Daily budget reached ($${usage.todayCostUsd.toFixed(4)} / $${budget.dailyBudgetUsd.toFixed(2)} USD today).`,
    }
  }

  return { ...base, allowed: true }
}
