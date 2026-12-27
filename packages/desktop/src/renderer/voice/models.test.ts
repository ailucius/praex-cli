import { expect, test } from "bun:test"
import { downloadSize, VOICE_MODELS, voiceModel } from "./models"

test("every model file is pinned to a fixed version, a size and a checksum", () => {
  for (const model of VOICE_MODELS) {
    expect(Object.keys(model.files).length).toBeGreaterThan(2)
    for (const file of Object.values(model.files)) {
      expect(file.url).toMatch(/^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\//)
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(file.bytes).toBeGreaterThan(0)
    }
  }
})

test("the download size is said in round megabytes", () => {
  expect(downloadSize(voiceModel("english")!)).toBe("67 MB")
  expect(downloadSize(voiceModel("languages")!)).toBe("660 MB")
})

test("an unknown saved choice counts as no choice", () => {
  expect(voiceModel("something")).toBeUndefined()
  expect(voiceModel(null)).toBeUndefined()
})
