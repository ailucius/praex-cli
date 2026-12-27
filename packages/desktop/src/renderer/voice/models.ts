// The speech models someone can choose from. Both run on this computer; nothing that is said leaves it.
// Files are pinned to one version of the model and checked before use.

export type VoiceFile = { url: string; bytes: number; sha256: string }
export type VoiceModel = {
  id: "english" | "languages"
  kind: "moonshine" | "parakeet"
  label: string
  about: string
  files: Record<string, VoiceFile>
}

const MOONSHINE =
  "https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/b1e9b6aae3c3c7298f10c3798393fdf38e8fbbad/"
const PARAKEET =
  "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/14bad591109f9512ad41f964d38c55b3c5d4a67e/"

export const VOICE_MODELS: readonly VoiceModel[] = [
  {
    id: "english",
    kind: "moonshine",
    label: "English",
    about: "Moonshine base by Useful Sensors, MIT license.",
    files: {
      encoder: {
        url: MOONSHINE + "onnx/encoder_model_quantized.onnx",
        bytes: 20_513_063,
        sha256: "1dd9ab0a7f987113d30affcba5a068d11c8f90fa0223caa3e491ade431ad9751",
      },
      decoder: {
        url: MOONSHINE + "onnx/decoder_model_merged_quantized.onnx",
        bytes: 42_498_870,
        sha256: "cc9f3cd6698a369c6008b41aa60aa3fb3322e7f03c9bdf19d8e6b7200afca4f3",
      },
      words: {
        url: MOONSHINE + "tokenizer.json",
        bytes: 3_761_754,
        sha256: "7b913404bdd039af4756783218af4440bc07fb7d6d8258d677e34f95b3ec416f",
      },
    },
  },
  {
    id: "languages",
    kind: "parakeet",
    label: "25 languages",
    about:
      "Bulgarian, Croatian, Czech, Danish, Dutch, English, Estonian, Finnish, French, German, Greek, Hungarian, Italian, " +
      "Latvian, Lithuanian, Maltese, Polish, Portuguese, Romanian, Russian, Slovak, Slovenian, Spanish, Swedish, Ukrainian. " +
      "Parakeet TDT 0.6B v3 by NVIDIA, CC BY 4.0 license, converted to ONNX.",
    files: {
      sound: {
        url: PARAKEET + "nemo128.onnx",
        bytes: 138_778,
        sha256: "52a876971ab68a567d3654ae5790234601146ca2808381204e00fdc5b99a3c07",
      },
      encoder: {
        url: PARAKEET + "encoder-model.int8.onnx",
        bytes: 636_386_400,
        sha256: "9aae7296cc0207f48dab8f983a8a359ec21cf7bdc224d0e70af1a817681cc441",
      },
      decoder: {
        url: PARAKEET + "decoder_joint-model.int8.onnx",
        bytes: 23_543_873,
        sha256: "4a4a463225c6fb65618ce2d26b4a38e825a372a170b7dcbc1cd23a3e6d6dc5b0",
      },
      words: {
        url: PARAKEET + "vocab.txt",
        bytes: 93_939,
        sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
      },
    },
  },
]

export const voiceModel = (id: string | null) => VOICE_MODELS.find((model) => model.id === id)

export const downloadBytes = (model: VoiceModel) =>
  Object.values(model.files).reduce((sum, file) => sum + file.bytes, 0)

export const downloadSize = (model: VoiceModel) => `${Math.round(downloadBytes(model) / 1e6)} MB`
