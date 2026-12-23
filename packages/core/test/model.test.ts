import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"

const decode = Schema.decodeUnknownSync(ModelV2.Ref)

describe("ModelV2.Ref", () => {
  test("accepts a model selection without a variant", () => {
    expect(decode({ id: "claude-sonnet", providerID: "anthropic" })).toEqual({
      id: ModelV2.ID.make("claude-sonnet"),
      providerID: ProviderV2.ID.make("anthropic"),
    })
  })

  test("preserves an explicit model variant", () => {
    expect(decode({ id: "claude-sonnet", providerID: "anthropic", variant: "high" })).toEqual({
      id: ModelV2.ID.make("claude-sonnet"),
      providerID: ProviderV2.ID.make("anthropic"),
      variant: ModelV2.VariantID.make("high"),
    })
  })
})

describe("ModelV2.Info.empty", () => {
  const provider = ProviderV2.ID.make("anthropic")
  const id = ModelV2.ID.make("claude-sonnet")

  test("is what the checking constructor would build", () => {
    const empty = ModelV2.Info.empty(provider, id)
    const checked = new ModelV2.Info({ ...empty })
    expect(empty).toBeInstanceOf(ModelV2.Info)
    expect(empty).toStrictEqual(checked)
    expect(Object.keys(empty).sort()).toEqual(Object.keys(checked).sort())
    expect(Schema.is(ModelV2.Info)(empty)).toBe(true)
    expect(Schema.encodeSync(ModelV2.Info)(empty)).toEqual(Schema.encodeSync(ModelV2.Info)(checked))
  })

  test("two of them share nothing that can be changed", () => {
    const [a, b] = [ModelV2.Info.empty(provider, id), ModelV2.Info.empty(provider, id)]
    const parts = (value: object): object[] =>
      Object.values(value).flatMap((v) => (v && typeof v === "object" ? [v, ...parts(v)] : []))
    const seen = new Set(parts({ ...a, time: undefined }))
    expect(parts({ ...b, time: undefined }).filter((v) => seen.has(v))).toEqual([])
  })
})
