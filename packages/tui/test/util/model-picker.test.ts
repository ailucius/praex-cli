import { describe, expect, test } from "bun:test"
import { hideDuplicateModels, isHosted, sortProviders } from "../../src/util/model-picker"

const entry = (providerID: string, providerName: string, modelID: string, title: string) => ({
  value: { providerID, modelID },
  title,
  providerName,
})
const ids = (list: { value: { providerID: string; modelID: string } }[]) =>
  list.map((item) => `${item.value.providerID}/${item.value.modelID}`)

describe("model picker", () => {
  test("Praex hosted models come first, then the user's own providers", () => {
    const sorted = sortProviders([
      { id: "ollama", name: "Ollama (local)" },
      { id: "glm", name: "Praex · tunnel :4001 (Faber dev)" },
      { id: "anthropic", name: "Anthropic" },
      { id: "praex-cloud", name: "Praex" },
      { id: "opencode", name: "OpenCode Zen" },
    ])
    expect(sorted.map((item) => item.id)).toEqual(["praex-cloud", "opencode", "anthropic", "ollama", "glm"])
    expect(isHosted("praex-cloud")).toBe(true)
    // A local provider that points at a Praex model is still the user's own.
    expect(isHosted("glm")).toBe(false)
  })

  test("one model under two ids in a local config shows once (Faber I twice, 2 Dec)", () => {
    const tunnel = "Praex · tunnel :4001 (Faber dev)"
    const list = [
      entry("praex-cloud", "Praex", "velox-iii", "Velox III · Free"),
      entry("glm", tunnel, "faber-i", "Faber I"),
      entry("glm", tunnel, "glm-5.2", "Faber I"),
      entry("lucia", "Praex · tunnel :4000 (Lucia dev)", "lucia-5", "Lucia I"),
    ]
    expect(ids(hideDuplicateModels(list))).toEqual(["praex-cloud/velox-iii", "glm/faber-i", "lucia/lucia-5"])
  })

  test("the same provider and model id shows once", () => {
    const list = [entry("openai", "OpenAI", "gpt-5", "GPT-5"), entry("openai", "OpenAI", "gpt-5", "GPT-5 (recent)")]
    expect(hideDuplicateModels(list)).toEqual([list[0]!])
  })

  test("of a hosted row and a local copy, the hosted one is kept", () => {
    const local = entry("glm", "Praex", "faber-ii", "Faber II")
    const hosted = entry("praex-cloud", "Praex", "faber-ii", "Faber II · Pro")
    expect(hideDuplicateModels([local, hosted])).toEqual([hosted])
    // even when the local copy is the model in use
    expect(hideDuplicateModels([local, hosted], local.value)).toEqual([hosted])
  })

  test("of two local copies, the one in use is kept so its tick shows", () => {
    const first = entry("glm", "Faber dev", "faber-i", "Faber I")
    const second = entry("glm", "Faber dev", "glm-5.2", "Faber I")
    expect(hideDuplicateModels([first, second])).toEqual([first])
    expect(hideDuplicateModels([first, second], second.value)).toEqual([second])
  })

  test("the same model id at two different providers stays twice: they are different endpoints", () => {
    const list = [
      entry("praex-cloud", "Praex", "velox-iii", "Velox III · Free"),
      entry("lucia-lite", "Praex · tunnel :4002 (Velox dev)", "velox-iii", "Velox III"),
      entry("openai", "OpenAI", "gpt-5", "GPT-5"),
      entry("openrouter", "OpenRouter", "gpt-5", "GPT-5"),
    ]
    expect(hideDuplicateModels(list)).toEqual(list)
  })

  test("order is kept and nothing is renamed", () => {
    const list = [
      entry("b", "B", "two", "Two"),
      entry("a", "A", "one", "One"),
      entry("praex-cloud", "Praex", "velox-iii", "Velox III · Free"),
    ]
    expect(hideDuplicateModels(list)).toEqual(list)
  })
})
