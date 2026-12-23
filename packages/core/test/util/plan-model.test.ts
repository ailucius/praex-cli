import { expect, test } from "bun:test"
import { planModel } from "../../src/util/plan-model"

const providers: Parameters<typeof planModel>[0]["providers"] = [
  { id: "anthropic", models: { "claude-x": { name: "Claude X" } } },
  {
    id: "praex-cloud",
    models: {
      "free-id": { name: "Velox IV · Free" },
      "pro-id": { name: "Faber III · Pro" },
      "max-id": { name: "Lucia IV · Max" },
    },
  },
]
const free = { providerID: "praex-cloud", modelID: "free-id" }
const base = { plan: "pro", seen: undefined, current: free, pinned: false, home: true, providers }

// 23 Dec: Praex kept the model used before an upgrade, so new Pro users stayed on the free model without a word.
test("the first time Pro is seen, the free model makes way for the Pro model", () => {
  expect(planModel(base)).toEqual({
    seen: "pro",
    model: { providerID: "praex-cloud", modelID: "pro-id" },
    name: "Faber III",
  })
})

test("it happens once: a later choice of the free model stays", () => {
  expect(planModel({ ...base, seen: "pro" })).toBeUndefined()
})

test("someone already on another model keeps it", () => {
  for (const current of [
    { providerID: "anthropic", modelID: "claude-x" },
    { providerID: "praex-cloud", modelID: "pro-id" },
    { providerID: "praex-cloud", modelID: "max-id" },
  ])
    expect(planModel({ ...base, current })).toEqual({ seen: "pro" })
})

test("a model set in the config, by a flag or by the agent is never replaced", () => {
  expect(planModel({ ...base, pinned: true })).toBeUndefined()
})

test("an open session keeps its model; the switch waits for the start screen", () => {
  expect(planModel({ ...base, home: false })).toBeUndefined()
})

test("other plans change nothing, and leaving Pro lets a new upgrade switch again", () => {
  for (const plan of [undefined, "free", "max"]) expect(planModel({ ...base, plan })).toBeUndefined()
  expect(planModel({ ...base, plan: undefined, seen: "pro" })).toBeUndefined()
  expect(planModel({ ...base, plan: "free", seen: "pro" })).toEqual({ seen: "" })
})

test("it waits while the model list is not there or has no Pro model", () => {
  expect(planModel({ ...base, current: undefined })).toBeUndefined()
  expect(planModel({ ...base, providers: [] })).toBeUndefined()
  expect(
    planModel({ ...base, providers: [{ id: "praex-cloud", models: { "free-id": { name: "Velox IV · Free" } } }] }),
  ).toBeUndefined()
})
