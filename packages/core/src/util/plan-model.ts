// 23 Dec: Praex keeps the model you used last, so someone who started free and got Pro later stayed on the free
// model without a word. The first time Pro is seen, the free model makes way for the Pro model, once; after that the
// user's own choice stays.
type Ref = { providerID: string; modelID: string }
type Provider = { id: string; models: Record<string, { name?: string }> }

const PRAEX = "praex-cloud"
// Praex names its tiers "Faber III · Pro" (hostedProvider in plugin/praex-cloud.ts)
const planOf = (name = "") => (name.split("·").at(-1) ?? "").trim().toLowerCase()

/** `seen` is the plan this was last done for. Returns undefined when there is nothing to do yet. */
export function planModel(input: {
  plan?: string
  seen?: string
  current?: Ref
  /** the model is set in the config, by a flag or by the agent */
  pinned: boolean
  /** on the start screen: an open session keeps the model it is using */
  home: boolean
  providers: readonly Provider[]
}): { seen: string; model?: Ref; name?: string } | undefined {
  if (!input.plan) return undefined
  if (input.plan !== "pro") return input.seen ? { seen: "" } : undefined
  if (input.seen === "pro" || input.pinned || !input.home || !input.current) return undefined
  const models = input.providers.find((item) => item.id === PRAEX)?.models ?? {}
  const pro = Object.keys(models).find((id) => planOf(models[id]?.name) === "pro")
  if (!pro) return undefined
  if (input.current.providerID !== PRAEX || planOf(models[input.current.modelID]?.name) !== "free")
    return { seen: "pro" }
  return {
    seen: "pro",
    model: { providerID: PRAEX, modelID: pro },
    name: (models[pro]?.name ?? "").split("·")[0].trim(),
  }
}
