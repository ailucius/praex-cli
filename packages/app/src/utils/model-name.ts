// Praex model names carry their plan after a middle dot ("Velox III · free"); the model list already
// shows the two parts apart (dialog-select-model.tsx). Other providers' names have no plan part.
export function splitModelName(name: string): { name: string; plan?: string } {
  const [head, ...rest] = name.split(" · ")
  const plan = rest.join(" · ").trim()
  return plan ? { name: head.trim(), plan } : { name: name.trim() }
}

/** True when the plan part says the model costs nothing ("free", any case). */
export function isFreePlan(plan: string | undefined) {
  return plan?.trim().toLowerCase() === "free"
}
