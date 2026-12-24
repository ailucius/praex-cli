import { createEffect, createMemo, createSignal } from "solid-js"
import { useLocal } from "../context/local"
import { map, pipe, flatMap, entries, filter, sortBy, take } from "remeda"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { createDialogProviderOptions, DialogProvider } from "./dialog-provider"
import { DialogVariant } from "./dialog-variant"
import * as fuzzysort from "fuzzysort"
import { useConnected } from "./use-connected"
import { useSync } from "../context/sync"
import { hideDuplicateModels, isHosted, sortProviders } from "../util/model-picker"

export function DialogModel(props: { providerID?: string }) {
  const local = useLocal()
  const sync = useSync()
  const dialog = useDialog()
  const [query, setQuery] = createSignal("")

  const connected = useConnected()
  const providers = createDialogProviderOptions()

  // Without a provider of one's own the list ends with the popular ones.
  createEffect(() => {
    if (sync.ready && !connected() && sync.data.provider_next.all.length === 0)
      void sync.loadProviders().catch(() => {})
  })

  const showExtra = createMemo(() => connected() && !props.providerID)

  const options = createMemo(() => {
    const needle = query().trim()
    const showSections = showExtra() && needle.length === 0
    const favorites = connected() ? local.model.favorite() : []
    const recents = local.model.recent()
    // The hosted models always sit together in the Praex group at the top, so Favorites and Recent
    // list only models from the user's own providers.
    const own = (items: typeof favorites) => items.filter((item) => !isHosted(item.providerID))

    function toOptions(items: typeof favorites, category: string) {
      if (!showSections) return []
      return items.flatMap((item) => {
        const provider = sync.data.provider.find((provider) => provider.id === item.providerID)
        if (!provider) return []
        const model = provider.models[item.modelID]
        if (!model) return []
        return [
          {
            key: item,
            value: { providerID: provider.id, modelID: model.id },
            title: model.name ?? item.modelID,
            providerName: provider.name,
            description: provider.name,
            category,
            disabled: provider.id === "opencode" && model.id.includes("-nano"),
            footer: model.cost?.input === 0 && provider.id === "opencode" ? "Free" : undefined,
            onSelect: () => {
              onSelect(provider.id, model.id)
            },
          },
        ]
      })
    }

    const favoriteOptions = toOptions(own(favorites), "Favorites")
    const recentOptions = toOptions(
      own(recents).filter(
        (item) => !favorites.some((fav) => fav.providerID === item.providerID && fav.modelID === item.modelID),
      ),
      "Recent",
    )

    // The hosted Praex models (the gateway's lineup) come first, then the user's own providers:
    // the opencode gateway, then the rest by name.
    const providerOptions = pipe(
      sortProviders(sync.data.provider),
      flatMap((provider) =>
        pipe(
          provider.models,
          entries(),
          filter(([_, info]) => info.status !== "deprecated"),
          filter(([_, info]) => (props.providerID ? info.providerID === props.providerID : true)),
          map(([model, info]) => ({
            value: { providerID: provider.id, modelID: model },
            title: info.name ?? model,
            providerName: provider.name,
            releaseDate: info.release_date,
            description: favorites.some((item) => item.providerID === provider.id && item.modelID === model)
              ? "favorite"
              : provider.id === "praex-cloud"
                ? praexBlurb(info.name ?? model)
                : undefined,
            category: connected() ? provider.name : undefined,
            disabled: provider.id === "opencode" && model.includes("-nano"),
            footer: info.cost?.input === 0 && provider.id === "opencode" ? "Free" : undefined,
            onSelect() {
              onSelect(provider.id, model)
            },
          })),
          filter((option) => {
            if (!showSections || isHosted(provider.id)) return true
            if (
              favorites.some(
                (item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID,
              )
            )
              return false
            if (
              recents.some(
                (item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID,
              )
            )
              return false
            return true
          }),
          (options) => sortModelOptions(options, props.providerID !== undefined),
        ),
      ),
    )

    const popularProviders = !connected()
      ? pipe(
          providers(),
          map((option) => ({
            ...option,
            category: "Use your own key",
          })),
          take(6),
        )
      : []

    // The same model is listed once (see hideDuplicateModels): the hosted row wins, then the model in use.
    const current = local.model.current()
    if (needle) {
      // Matches keep their order of relevance, with the hosted ones ahead of the user's own providers.
      const found = fuzzysort
        .go(needle, hideDuplicateModels(providerOptions, current), { keys: ["title", "category"] })
        .map((x) => x.obj)
      return [
        ...sortBy(found, (option) => !isHosted(option.value.providerID)),
        ...fuzzysort.go(needle, popularProviders, { keys: ["title"] }).map((x) => x.obj),
      ]
    }

    return [
      ...hideDuplicateModels(
        [
          ...providerOptions.filter((option) => isHosted(option.value.providerID)),
          ...favoriteOptions,
          ...recentOptions,
          ...providerOptions.filter((option) => !isHosted(option.value.providerID)),
        ],
        current,
      ),
      ...popularProviders,
    ]
  })

  const provider = createMemo(() =>
    props.providerID ? sync.data.provider.find((item) => item.id === props.providerID) : null,
  )

  const title = createMemo(() => {
    const value = provider()
    if (!value) return "Models"
    return value.name
  })

  function onSelect(providerID: string, modelID: string) {
    local.model.set({ providerID, modelID }, { recent: true })
    const list = local.model.variant.list()
    const cur = local.model.variant.selected()
    if (cur === "default" || (cur && list.includes(cur))) {
      dialog.clear()
      return
    }
    if (list.length > 0) {
      dialog.replace(() => <DialogVariant />)
      return
    }
    dialog.clear()
  }

  return (
    <DialogSelect<ReturnType<typeof options>[number]["value"]>
      options={options()}
      emptyText={sync.ready ? undefined : "Loading models..."}
      actions={[
        {
          command: "model.dialog.provider",
          title: connected() ? "Your own key" : "Every provider",
          onTrigger() {
            dialog.replace(() => <DialogProvider />)
          },
        },
        {
          command: "model.dialog.favorite",
          title: "Favorite",
          hidden: !connected(),
          onTrigger: (option) => {
            local.model.toggleFavorite(option.value as { providerID: string; modelID: string })
          },
        },
      ]}
      onFilter={setQuery}
      flat={true}
      skipFilter={true}
      title={title()}
      current={local.model.current()}
    />
  )
}

// One line on what each hosted tier is for, keyed by the tier name so a new generation keeps it.
export function praexBlurb(name: string) {
  if (name.startsWith("Velox")) return "Fast, for everyday work"
  if (name.startsWith("Faber")) return "Balanced, the daily driver"
  if (name.startsWith("Lucia")) return "The largest, for the heavy lifting"
  return undefined
}

// Praex tiers carry their plan in the display name ("Velox II · free"); order them by plan,
// not alphabetically, so the free tier leads. Titles without a plan suffix are unaffected.
function tierRank(title: string) {
  const plan = title.split("·").at(-1)?.trim().toLowerCase()
  if (plan === "free") return 0
  if (plan === "pro") return 1
  if (plan === "max") return 2
  return 3
}

export function sortModelOptions<T extends { footer?: string; releaseDate: string | number; title: string }>(
  options: T[],
  newestFirst: boolean,
) {
  if (newestFirst) return sortBy(options, [(option) => option.releaseDate, "desc"], (option) => option.title)
  return sortBy(
    options,
    (option) => option.footer !== "Free",
    (option) => tierRank(option.title),
    (option) => option.title,
  )
}
