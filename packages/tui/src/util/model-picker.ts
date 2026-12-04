import { sortBy } from "remeda"

// How the model picker (/models) is put together. The hosted lineup comes from the gateway's /v1/models
// through the "praex-cloud" provider and is shown first, as it is; everything else is one of the user's
// own providers. Nothing here adds, removes or renames a model: it only decides the order and which rows
// are shown.

export const HOSTED_PROVIDER = "praex-cloud"

export function isHosted(providerID: string) {
  return providerID === HOSTED_PROVIDER
}

/** Praex hosted first, then the user's own providers by name (the opencode gateway ahead of the rest, as before). */
export function sortProviders<T extends { id: string; name: string }>(providers: readonly T[]): T[] {
  return sortBy(
    providers,
    (provider) => !isHosted(provider.id),
    (provider) => provider.id !== "opencode",
    (provider) => provider.name,
  )
}

export type PickerEntry = {
  value: { providerID: string; modelID: string }
  title: string
  providerName: string
}

/**
 * One row per model. Two rows are the same model when they have the same provider (its id or the name
 * shown) and the same model (its id or the name shown): a local config that lists one model under two
 * ids, or a local provider named like the hosted one that lists a hosted model again. Of such rows the
 * hosted one is kept; failing that the model in use, so its tick stays visible; failing that the first.
 * The hidden model still exists and can be chosen with --model or in the config.
 */
export function hideDuplicateModels<T extends PickerEntry>(
  options: readonly T[],
  current?: { providerID: string; modelID: string },
): T[] {
  const keys = (option: T) =>
    [`i:${option.value.providerID}`, `n:${option.providerName}`].flatMap((provider) => [
      `${provider}\0i:${option.value.modelID}`,
      `${provider}\0n:${option.title}`,
    ])
  const rank = (option: T) => {
    if (isHosted(option.value.providerID)) return 0
    if (current && option.value.providerID === current.providerID && option.value.modelID === current.modelID) return 1
    return 2
  }
  const seen = new Set<string>()
  const kept = new Set<T>()
  for (const option of sortBy(options, rank)) {
    const own = keys(option)
    if (own.some((key) => seen.has(key))) continue
    for (const key of own) seen.add(key)
    kept.add(option)
  }
  return options.filter((option) => kept.has(option))
}
