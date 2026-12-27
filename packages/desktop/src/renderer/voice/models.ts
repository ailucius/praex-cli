// The speech models: two to choose from that listen, one that answers. All run on this computer; nothing that is said
// leaves it.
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

const SUPERTONIC =
  "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/"

export type SpeechModel = typeof SPEECH_MODEL
export const SPEECH_MODEL = {
  about:
    "Supertonic 3 by Supertone, OpenRAIL-M license. Its use restrictions apply to you too, for example no imitating " +
    "a person without their consent: huggingface.co/Supertone/supertonic-3",
  files: {
    settings: {
      url: SUPERTONIC + "onnx/tts.json",
      bytes: 8_253,
      sha256: "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09",
    },
    letters: {
      url: SUPERTONIC + "onnx/unicode_indexer.json",
      bytes: 277_676,
      sha256: "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f",
    },
    speaker: {
      url: SUPERTONIC + "voice_styles/F1.json",
      bytes: 292_046,
      sha256: "bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2",
    },
    length: {
      url: SUPERTONIC + "onnx/duration_predictor.onnx",
      bytes: 3_700_147,
      sha256: "c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db",
    },
    text: {
      url: SUPERTONIC + "onnx/text_encoder.onnx",
      bytes: 36_416_150,
      sha256: "c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff",
    },
    sound: {
      url: SUPERTONIC + "onnx/vector_estimator.onnx",
      bytes: 256_534_781,
      sha256: "883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c",
    },
    wave: {
      url: SUPERTONIC + "onnx/vocoder.onnx",
      bytes: 101_424_195,
      sha256: "085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba",
    },
  } satisfies Record<string, VoiceFile>,
}

export const voiceModel = (id: string | null) => VOICE_MODELS.find((model) => model.id === id)

type Download = { files: Record<string, VoiceFile> }

export const downloadBytes = (...models: Download[]) =>
  models.flatMap((model) => Object.values(model.files)).reduce((sum, file) => sum + file.bytes, 0)

export const downloadSize = (...models: Download[]) => `${Math.round(downloadBytes(...models) / 1e6)} MB`
